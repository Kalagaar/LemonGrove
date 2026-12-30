import { readFileSync } from 'node:fs';
import { inspectAgent, type Binding } from './agent-client.ts';
import { nasFresh, nasProviders, nasRepoId, type NasProvider, type NasReport, type NasRoot } from './nas-client.ts';
import { timely } from './intelligence.ts';
import { readRegistry } from './planning.ts';
import { Refused } from './settings.ts';
import type { Fleet } from './collector.ts';

export function configuredNas() {
  const file = process.env.LEMON_GROVE_NAS;
  if (!file) return [];
  try { return nasProviders(JSON.parse(readFileSync(file, 'utf8'))); }
  catch { throw Error('Check LEMON_GROVE_NAS and its TLS files'); }
}

type Agent = Awaited<ReturnType<typeof inspectAgent>>;
type Mapping = ReturnType<typeof readRegistry>['rows'][number];
type Source = { applianceId: string; report: NasReport | null };
type History = { at: number; revision: number; who: string; sources: {
  applianceId: string; status: string; at: number | null; roots: number | null; observations: number | null;
}[] };
const historyKey = 'nasInventoryHistory';

// Only the directory basename is comparable across the two protocols.
// An omitted entry in a filtered view is never proof of a broken link.
export function compareRoot(root: NasRoot, agent: Agent, mode: string) {
  const repos = new Map(root.repositories.map(r => [r.repoId,r]));
  const entries = new Map(agent.entries.map(e => [nasRepoId(e.repo),e]));
  if (entries.size !== agent.entries.length) return null;
  const ids = new Set([...entries.keys(), ...repos.keys()]);
  const rows = Array.from(ids, id => {
    const e = entries.get(id), remote = repos.get(id);
    const result = e?.location === 'broken' ? 'Broken link' :
      e?.location === 'unknown' ? 'Unknown location' :
      e?.location === 'local' ? (remote ? 'Local and NAS' : 'Local copy') :
      !remote ? (root.partial ? 'NAS unknown' : 'Unseen on NAS') :
      e ? 'Shared name' : agent.truncated ? 'Node unknown' :
      mode === 'direct' ? 'Unseen on node' : 'Check view filters';
    return { id, name: e?.repo ?? null, revision: remote?.revision ?? null, result };
  });
  return { count: rows.length, items: rows.slice(0,100) };
}

function reconcile(row: Mapping, sources: Source[], agent: Agent | undefined, now: number) {
  const base = { node: row.node, pool: row.pool, root: row.root, mode: row.mode, protocol: row.protocol };
  const skip = (status:string) => ({ ...base, status, comparison: null });
  if (sources.some(s => !s.report || !nasFresh(s.report, now))) return skip('Incomplete appliance coverage');
  const matches = sources.flatMap(s => s.report!.roots.filter(r =>
    r.poolId === row.pool && r.rootId === row.root).map(root => ({ root, applianceId:s.applianceId })));
  if (matches.length !== 1) return skip(matches.length ? 'Ambiguous root' : 'No matching root');
  const { root, applianceId } = matches[0]!;
  if (!root.protocols.some(p => p === row.protocol)) return skip('Protocol mismatch');
  if (root.error === 'unsafe' || root.error === 'unavailable') return skip('Root unavailable');
  if (!agent || !timely(agent,now) || agent.kind === 'unknown') return skip('No fresh node evidence');
  if (agent.volume !== row.pool || (agent.kind === 'direct') !== (row.mode === 'direct')) return skip('Check volume or mode');
  const comparison = compareRoot(root,agent,row.mode);
  if (!comparison) return skip('Ambiguous node inventory');
  return { ...base, applianceId, at:agent.at, status:root.partial || agent.truncated ? 'Partial' : 'Compared', comparison };
}

export class NasInventory {
  private fleet: Fleet;
  private providers: NasProvider[];
  private bindings: Binding[];
  private busy = false;

  constructor(fleet: Fleet, providers: NasProvider[], bindings: Binding[] = []) {
    this.fleet = fleet;
    this.providers = providers;
    this.bindings = bindings;
  }

  async request(input: Record<string,unknown>, who: string, authorized: () => boolean) {
    const { fleet, providers } = this;
    const configured = providers.map(p => p.applianceId);
    const history = fleet.store.setting<History[]>(historyKey) ?? [];
    if (!authorized() || Object.keys(input).length !== 1) throw new Refused('Invalid NAS request');
    if (input.action === 'list') return { configured, history };
    if (input.action !== 'refresh' || !configured.length || this.busy) throw new Refused('NAS refresh unavailable');
    this.busy = true;
    try {
      const { revision, rows } = readRegistry(fleet);
      const mapped = rows.filter(r => r.mode !== 'local');
      const nodes = [...fleet.nodes];
      const sources = await Promise.all(providers.map(async p => ({
        applianceId:p.applianceId, report:await p.fetch().catch(() => null)
      })));
      const check = () => {
        if (!authorized() || readRegistry(fleet).revision !== revision || nodes.length !== fleet.nodes.length ||
            nodes.some((n,i) => n.retired || n !== fleet.nodes[i])) throw new Refused('Access or fleet changed. Refresh storage');
      };
      check();
      const agents = new Map<string,Agent>();
      // Each agent describes one cache. Never assign its entries to multiple mapped roots.
      if (sources.every(s => s.report && nasFresh(s.report))) {
        await Promise.all(nodes.map(async n => {
          const id = n.state.id;
          const rows = mapped.filter(r => r.node === id);
          if (rows.length !== 1 || rows[0]!.endpoint !== n.endpointId || !n.fresh) return;
          const call = this.bindings.find(b => b.node === id && n.matches(b.url))?.call;
          const agent = call && await inspectAgent(call,id).catch(() => null);
          if (agent && n.fresh && rows[0]!.endpoint === n.endpointId) agents.set(id,agent);
        }));
      }
      check();
      const at = Date.now();
      const observations = sources.map(({applianceId,report}) => ({
        applianceId, at:report?.at ?? null,
        status:!report ? 'Offline' : !nasFresh(report,at) ? 'Stale' : report.partial ? 'Partial' : 'Ready',
        roots:report?.roots.length ?? null,
        observations:report?.roots.reduce((n,r) => n+r.repositories.length,0) ?? null
      }));
      const shares = sources.flatMap(({applianceId,report}) => {
        if (!report || !nasFresh(report,at)) return [];
        return report.roots.map(({repositories,...root}) => ({
          ...root, applianceId, count:repositories.length, at:report.at, repositories
        }));
      });
      const comparisons = mapped.map(row => reconcile(row,sources,agents.get(row.node),at));
      const next = [{ at, revision, who, sources:observations }, ...history].slice(0,20);
      fleet.store.saveSettings({ [historyKey]: next },at,['NAS inventory · registry revision '+revision],who);
      return { configured, history:next, snapshot:{ at, revision, sources:observations, shares, comparisons } };
    } finally { this.busy = false; }
  }
}
