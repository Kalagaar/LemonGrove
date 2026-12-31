import type { Fleet, NodeCollector } from './collector.ts';
import { inspectAgent, type Binding } from './agent-client.ts';
import { timely } from './intelligence.ts';
import { Refused } from './settings.ts';

const key = 'storageRegistry';
const modes = ['direct', 'filtered', 'mixed', 'local', 'block'];
const protocols = ['NFS', 'SMB', 'Local', 'iSCSI', 'FC'];
const idPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/;
type Row = { pool: string; root: string; node: string; endpoint: string; mode: string; protocol: string; path: string };
type Registry = { revision: number; rows: Row[] };
type Input = Record<string, unknown>;

// Labels for operators only. Never resolve a declared path or forward it to a node.
function validPath(path: string, protocol: string) {
  if (!path || path.length > 240 || path !== path.trim() || /[\x00-\x1f\x7f@?#*<>|"=]/.test(path)) return false;
  const unc = path.startsWith('\\\\');
  const drive = /^[a-z]:\\/i.test(path);
  const unix = /^\/[^/]/.test(path);
  if (!(unc || drive || unix) || (unc && protocol !== 'SMB')) return false;
  const parts = path.slice(unc ? 2 : drive ? 3 : 1).split(unix ? '/' : '\\');
  return (!unc || parts.length >= 2) && parts.every(p => p && p !== '.' && p !== '..' &&
    !/[\\/:]/.test(p) && (unix || !/[. ]$/.test(p)));
}

// Only file shares can be compared with a Companion or remapped to its primary root.
export function isShare(row: Row) {
  return row.protocol === 'NFS' || row.protocol === 'SMB';
}

function mapping(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Refused('Invalid mapping');
  const r = value as Row;
  const fields = ['pool','root','node','endpoint','mode','protocol','path'] as const;
  if (Object.keys(value).length !== fields.length || fields.some(k => typeof r[k] !== 'string') ||
      !idPattern.test(r.pool) || !idPattern.test(r.root) || !/^[a-z0-9-]+$/.test(r.node) ||
      !/^[a-f0-9]{64}$/.test(r.endpoint) || !modes.includes(r.mode) || !protocols.includes(r.protocol) ||
      (r.mode === 'local') !== (r.protocol === 'Local') ||
      (r.mode === 'block') !== (r.protocol === 'iSCSI' || r.protocol === 'FC')) throw new Refused('Check the IDs, access mode and protocol');
  if (!validPath(r.path,r.protocol)) throw new Refused('Use an absolute directory without credentials, dot segments or trailing separators');
  return r;
}

export function readRegistry(fleet: Fleet): Registry {
  return fleet.store.setting<Registry>(key) ?? { revision: 0, rows: [] };
}

export function saveRegistry(fleet: Fleet, input: Input, who: string) {
  const prior = readRegistry(fleet);
  if (input.revision !== prior.revision) throw new Refused('Storage changed. Refresh before editing');
  if (!Array.isArray(input.rows) || input.rows.length > 100 || Buffer.byteLength(JSON.stringify(input.rows)) > 60000) {
    throw new Refused('Storage registry too large');
  }
  const rows = input.rows.map(mapping);
  const roots = new Set<string>(), paths = new Set<string>();
  const owners = new Map<string,string>();
  for (const row of rows) {
    const n = fleet.nodes.find(n => n.state.id === row.node && n.endpointId === row.endpoint);
    // Keep disconnected mappings visible until explicitly removed, without inheriting them on a new endpoint.
    if (!n && !prior.rows.some(old => JSON.stringify(old) === JSON.stringify(row))) {
      throw new Refused('Server changed. Refresh the storage registry');
    }
    const root = JSON.stringify([row.node,row.pool,row.root]);
    const path = JSON.stringify([row.node,row.path.startsWith('/') ? row.path : row.path.toLowerCase()]);
    if (roots.has(root) || paths.has(path)) throw new Refused('This server already maps the root or directory');
    roots.add(root);
    paths.add(path);
    const owner = row.mode === 'local' ? row.node : row.mode === 'block' ? 'block:' : 'shared:';
    if (owners.has(row.pool) && owners.get(row.pool) !== owner) throw new Refused('Use a distinct ID for each local disk, block volume or shared pool');
    owners.set(row.pool,owner);
  }
  if (JSON.stringify(rows) === JSON.stringify(prior.rows)) return prior;
  const next = { revision: prior.revision + 1, rows };
  fleet.store.saveSettings({ [key]: next }, Date.now(),
    [`Storage registry revision ${next.revision} · ${prior.rows.length} → ${rows.length} mappings`], who);
  return next;
}

async function observe(n: NodeCollector, bindings: Binding[]) {
  const node = n.state.id;
  const call = bindings.find(b => b.node === node && n.matches(b.url))?.call;
  const report = call ? await inspectAgent(call,node).catch(() => null) : null;
  const status = !call ? 'unbound' : !report ? 'offline' : !n.fresh || !timely(report) ? 'stale' :
    report.kind === 'unknown' || report.truncated ? 'incomplete' : 'ready';
  return { node, name: n.state.name, endpoint: n.endpointId, declared: n.modelVolume, status,
    pool: report?.volume ?? null, kind: report?.kind ?? null, at: report?.at ?? null,
    local: status === 'ready' && report?.kind === 'view' ? report.local : null,
    shared: status === 'ready' ? report?.shared : null };
}

export async function storageOverview(fleet: Fleet, bindings: Binding[] = []) {
  const nodes = [...fleet.nodes];
  const servers = await Promise.all(nodes.map(n => observe(n,bindings)));
  if (nodes.length !== fleet.nodes.length || nodes.some((n,i) => n !== fleet.nodes[i] || n.retired ||
      n.endpointId !== servers[i]?.endpoint)) throw new Refused('Fleet changed. Refresh storage');
  const registry = readRegistry(fleet);
  const ids = new Set(registry.rows.map(r => r.pool));
  for (const s of servers) {
    if (s.pool) ids.add(s.pool);
    if (s.declared) ids.add(s.declared);
  }
  const pools = Array.from(ids, id => {
    const reports = servers.filter(s => s.pool === id && s.shared);
    const totals = new Set(reports.map(s => s.shared!.total));
    const conflict = totals.size > 1 || (reports.length > 0 && registry.rows.some(r => r.pool === id && !isShare(r)));
    return { id, conflict, total: conflict ? null : reports[0]?.shared?.total ?? null,
      free: conflict || !reports.length ? null : Math.min(...reports.map(s => s.shared!.free)) };
  });
  // Protocol 1 identifies an inventory volume, never a mount, local device or LUN.
  // Keep the evidence parallel to rows so it cannot round-trip as a declaration.
  const evidence=registry.rows.map(row=>{
    const report=servers.find(s=>s.node===row.node && s.endpoint===row.endpoint);
    const matching=isShare(row) && report?.status==='ready' && report.pool===row.pool;
    const state=!report?'detached':!matching?'declared':
      pools.some(p=>p.id===row.pool && p.conflict)?'conflict':'pool-reported';
    return {state,protocol:row.protocol,verified:false,at:matching?report.at:null};
  });
  return { ...registry, servers, pools, evidence };
}

export function profiles(fleet: Fleet) {
  return fleet.nodes.map(n => ({
    id: n.state.id, name: n.state.name, group: n.state.group, production: !!n.state.production,
    fresh: n.fresh, seen: n.state.lastSeen,
    models: n.fresh ? n.state.models.filter(m => m.type === 'llm' && m.recipe === 'llamacpp').map(m => ({
      name: m.name, backend: m.engine?.backend ?? null, context: m.launchOptions?.context ?? null,
      parallel: m.launchOptions?.parallel ?? null, busy: m.busy,
    })) : [],
  }));
}
