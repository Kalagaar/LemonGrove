import { compatibility } from './hardware.ts';
import type { Fleet, NodeCollector } from './collector.ts';
import { inspectAgent, type Binding } from './agent-client.ts';
import type { Route, inspectRoute } from './placement.ts';
import type { Checkpoint } from './checkpoints.ts';
import { history, runtimeFingerprint, type Audit } from './measurements.ts';

type Report = Awaited<ReturnType<typeof inspectAgent>> | null;
type Detail = Awaited<ReturnType<typeof inspectRoute>> | null;
type Location = 'local' | 'shared' | 'unknown';
type Context = {
  fleet: Fleet; selected: NodeCollector; url: unknown; bindings?: Binding[]; report: Report;
  routes: Route[]; storage: { model: string; detail: Detail }[]; audit: Audit;
  pending: () => boolean; writing: () => boolean; watching: () => boolean;
};
const bytes = (x: number | null | undefined) => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0 ? x : null;
export function timely(report: NonNullable<Report>, now = Date.now()) {
  return now-report.at <= 5*60_000 && report.at-now <= 30_000;
}

function readiness(n: NodeCollector, configured: boolean, report: Report, now: number) {
  const { id, name, lastSeen, production, machine, specs } = n.state;
  const fresh = n.fresh && !n.retired;
  const agent = !configured ? 'missing' : !report ? 'offline' :
    timely(report,now) ? 'ready' : 'stale';
  const kind = report?.kind ?? 'unknown';
  const diagnostics: string[] = [];
  if (!fresh) diagnostics.push('Server data is stale');
  if (agent === 'missing') diagnostics.push('No storage agent configured');
  if (agent === 'offline') diagnostics.push('Agent unreachable or invalid response');
  if (agent === 'stale') diagnostics.push('Agent timestamp is stale or ahead of the console');
  if (report?.truncated) diagnostics.push('Repository inventory truncated');
  if (report && kind === 'unknown') diagnostics.push('Storage roots could not be verified');
  if (kind === 'direct') diagnostics.push('Direct shared root has no local switch destination');
  if (production) diagnostics.push('Production workload protected');
  if (!n.modelPlacement) diagnostics.push('Placement permission disabled');
  if (!n.modelDownloads) diagnostics.push('Downloads disabled');
  const scope = report?.memory.scope ?? 'unknown';
  if (scope !== 'host') diagnostics.push('Host memory unavailable');
  if (scope === 'container') diagnostics.push('Container network counters may exclude shared storage');
  if (specs?.sharedMemory) diagnostics.push('Integrated graphics share system memory');
  if (report?.entries.some(e => e.location === 'broken')) diagnostics.push('Broken repository links');
  const available = fresh && agent === 'ready' && !production;
  return { id, name, fresh, lastSeen, production, machine, agent, kind, scope, at: report?.at ?? null,
    platform: report?.platform ?? null, memory: report?.memory ?? { total: null, free: null, available: null },
    serverRamGb: n.state.ramTotal, serverUsedGb: n.state.meters.ram, sharedMemory: specs?.sharedMemory ?? null,
    volume: report?.volume ?? n.modelVolume, localFree: report?.local?.free ?? null, sharedFree: report?.shared?.free ?? null,
    reads: available && report?.reads === true && !report.truncated && n.state.commands === true,
    moves: available && report?.moves === true && n.modelPlacement && !report.truncated,
    downloads: n.modelDownloads, diagnostics };
}

type NodeInfo = ReturnType<typeof readiness>;
type Volume = { id: string; kind: 'local'|'shared'|'reported'; nodes: string[]; free: number | null;
  total: number | null; stale: boolean; conflict: boolean };
function volumes(peers: { node: NodeCollector; report: Report; info: NodeInfo }[]) {
  const groups = new Map<string,Volume>();
  const verified = new Set(peers.flatMap(p => p.report ? [p.report.volume] : []));
  const collisions = new Set<string>();
  function add(id: string, kind: Volume['kind'], node: string, stale: boolean, free: number | null, total: number | null) {
    const row = groups.get(id) ?? { id, kind, nodes: [] as string[], free: null, total: null, conflict: false, stale: true };
    if (!row.nodes.includes(node)) row.nodes.push(node);
    if (kind === 'shared') row.kind = kind;
    if (!stale) {
      row.stale = false;
      if (free !== null && total !== null && free > total) row.conflict = true;
      if (row.total !== null && total !== null && row.total !== total) row.conflict = true;
      if (free !== null) row.free = Math.min(row.free ?? free,free);
      if (total !== null) row.total = Math.min(row.total ?? total,total);
    }
    groups.set(id,row);
  }
  for (const { node, report, info } of peers) {
    if (report) {
      const stale = info.agent !== 'ready' || !info.fresh;
      add(report.volume,'shared',info.id,stale,report.shared?.free ?? null,report.shared?.total ?? null);
      if (report.kind === 'view' && report.local) {
        add('local:' + info.id,'local',info.id,stale,report.local.free,report.local.total);
      }
    } else {
      const specs = node.state.specs;
      const id = node.modelVolume;
      const collision = id && verified.has(id);
      if (collision) collisions.add(id);
      add(id ? (collision ? 'declared:' + id : id) : 'reported:' + info.id,'reported',info.id,!info.fresh,
        bytes(specs?.diskFree),bytes(specs?.diskTotal));
    }
  }
  for (const id of collisions) {
    groups.get(id)!.conflict = true;
    groups.get('declared:' + id)!.conflict = true;
  }
  return [...groups.values()];
}

function fallback(n: NodeCollector): Checkpoint[] {
  return n.catalog.map(m => ({ model: m.name, type: m.type, recipe: m.recipe, sizeGb: m.sizeGb, repo: null,
    revision: null, state: 'unknown', files: [], aliases: [], routeMatches: false }));
}

function describe(m: Checkpoint, report: Report, route: Route | undefined, detail: Detail) {
  const mapping = report?.models.find(x => x.model === m.model);
  const entry = m.repo ? report?.entries.find(x => x.repo === m.repo) : undefined;
  const conflict = !!mapping && (!entry || m.repo !== mapping.repo ||
    !!entry && entry.location !== mapping.location || report?.kind === 'direct' && mapping.location === 'local');
  let location: Location = 'unknown', locationSource = 'unknown';
  if (route && m.routeMatches && detail) {
    location = detail.current;
    locationSource = 'route';
  } else if (!route && !conflict && report?.kind !== 'unknown') {
    const candidate = mapping ? mapping.location : entry?.location;
    if (candidate === 'local' || candidate === 'shared') {
      location = candidate;
      locationSource = mapping ? 'agent' : 'repository';
    }
  }
  return { location, locationSource, mapped: !!route || !!mapping, conflict, repo: m.repo ?? mapping?.repo ?? null };
}

export async function intelligence(ctx: Context) {
  const { selected: n, fleet, routes, url, audit, report } = ctx;
  const peers = fleet.nodes.slice();
  const endpoint = n.endpointId;
  const [runtime, inventory, jobs, reports] = await Promise.all([
    n.fresh ? n.backendCatalog().catch(() => null) : null,
    n.fresh ? n.checkpointInventory(routes).catch(() => null) : null,
    n.fresh ? n.downloads().catch(() => null) : null,
    Promise.all(peers.map(async node => {
      const call = ctx.bindings?.find(b => b.node === node.state.id && node.matches(b.url))?.call;
      return { node, configured: !!call, report: node === n ? report :
        call ? await inspectAgent(call,node.state.id).catch(() => null) : null };
    })),
  ]);
  if (n.retired || !n.matches(url) || !fleet.nodes.includes(n)) throw Error('Fleet changed');
  const at = Date.now(), node = n.state.id;
  const details = reports.filter(p => !p.node.retired && fleet.nodes.includes(p.node))
    .map(p => ({ ...p, info: readiness(p.node,p.configured,p.report,at) }));
  const nodes = details.map(p => p.info);
  const selected = nodes.find(p => p.id === node)!;
  const volumesList = volumes(details);
  const conflict = volumesList.some(v => v.nodes.includes(node) && v.conflict);
  const stale = !selected.fresh || selected.agent === 'stale' || !inventory;
  const pending = ctx.pending();
  const catalog = inventory ?? fallback(n);
  const current = audit.filter(a => a.data.endpoint === endpoint && ['benchmark','read'].includes(a.action));
  const names = new Set([...catalog.map(m => m.model), ...current.map(a => a.model)]);
  const benchmarks = [...names].map(model => {
    const route = routes.find(r => r.model === model);
    const mapping = !route && report?.models.find(m => m.model === model);
    const digest = route?.sha256 ?? (mapping ? mapping.sha256 : selected.agent === 'offline' ? undefined : null);
    const runtime = n.state.models.some(m => m.name === model) && digest !== undefined ?
      runtimeFingerprint(n,url,model,digest,!!mapping) : undefined;
    return history(model,audit,endpoint,digest,runtime);
  });
  const pressure = [n.state.meters.cpu,n.state.meters.gpu,n.state.meters.npu].some(x => x !== null && x >= 85);
  const workload = !selected.fresh ? 'unknown' : pressure || n.state.models.some(m => m.busy || m.running || m.waiting) ||
    fleet.busy.has(node) || n.state.command ? 'busy' : n.state.models.length ? 'loaded' : 'idle';
  const byModel = new Map(benchmarks.map(b => [b.model,b]));
  const ids = new Set<string>(), duplicates = new Set<string>(), repoUses = new Map<string,number>();
  for (const m of catalog) {
    if (ids.has(m.model)) duplicates.add(m.model);
    ids.add(m.model);
    if (m.repo) repoUses.set(m.repo,(repoUses.get(m.repo) ?? 0)+1);
  }
  const seen = new Set<string>(), repeated = new Set<string>();
  for (const row of catalog) {
    if (seen.has(row.model)) repeated.add(row.model);
    seen.add(row.model);
  }
  const models = catalog.map(row => {
    const { routeMatches, ...m } = row;
    const route = routes.find(r => r.model === m.model);
    const detail = ctx.storage.find(r => r.model === m.model)?.detail ?? null;
    const placement = describe(row,report,route,detail);
    const { location, mapped } = placement;
    const loaded = n.state.models.some(x => x.name === m.model);
    const required = n.state.requiredModels.includes(m.model);
    const target = location === 'local' ? 'shared' : location === 'shared' ? 'local' : null;
    const free = detail?.free ?? (target === 'local' ? selected.localFree : target === 'shared' ? selected.sharedFree : null);
    const needed = detail ? (detail.existing === null ? detail.bytes : 0) : target === 'shared' && mapped ? 0 : null;
    const fits = detail?.fits ?? (needed !== null && free !== null ? free >= needed : null);
    const reasons: string[] = [], missing: string[] = [];
    const hardware = compatibility(m, !stale && !repeated.has(m.model) ? runtime?.items ?? null : null);
    if (hardware.state !== 'ready') (hardware.state === 'unknown' ? missing : reasons).push(hardware.reason);
    if (pending) reasons.push('Unresolved storage switch');
    if (ctx.writing() || ctx.watching() || jobs?.some(j => j.running !== false)) reasons.push('Storage operation in progress');
    if (!jobs) missing.push('Download status unavailable');
    if (stale) missing.push('Refresh stale inventory');
    if (n.state.production) reasons.push('Production workload protected');
    if (n.maintenance(at).until) reasons.push('Server in maintenance');
    if (!n.modelPlacement) reasons.push('Placement permission disabled');
    if (workload === 'busy' || loaded || (!route && workload === 'loaded')) reasons.push('Unload affected models and wait for idle');
    if (required || (!route && n.state.requiredModels.length)) reasons.push('Required models protected');
    if (n.synthetic && (!route || n.synthetic.model === m.model)) reasons.push('Synthetic check configured');
    if (m.state === 'unknown') missing.push('Checkpoint metadata unavailable');
    else if (m.state !== 'single') reasons.push('Only a single present GGUF checkpoint is supported');
    if (duplicates.has(m.model)) reasons.push('Duplicate catalog ID');
    if (m.aliases.length || (placement.repo && (repoUses.get(placement.repo) ?? 0) > 1)) {
      reasons.push('Review all aliases and files sharing this repository');
    }
    if (!mapped) reasons.push('No managed placement mapping');
    if (placement.conflict || conflict) reasons.push('Conflicting storage evidence');
    if (route) {
      if (!routeMatches || !detail) reasons.push('Managed route could not be verified');
    } else {
      if (routes.length) reasons.push('Server already uses managed routes');
      if (selected.kind === 'direct') reasons.push('Direct shared root has no local switch destination');
      if (!report || selected.agent !== 'ready' || report.truncated) missing.push('Fresh complete agent inventory required');
      else if (!report.moves) reasons.push('Agent placement disabled');
    }
    if (!target) missing.push('Storage location unknown');
    if (free === null) missing.push('Destination capacity unknown');
    if (fits === false) reasons.push('Insufficient capacity or incompatible destination');
    if (fits === null && target === 'local' && free !== null && m.sizeGb && free < m.sizeGb * 1e9) {
      reasons.push('Reported model size exceeds free space. Check for an existing copy');
    }
    const eligible = !reasons.length && !missing.length;
    const evidence = byModel.get(m.model)?.result;
    const result = eligible ? evidence : null;
    const status = reasons.length ? 'blocked' : missing.length ? 'insufficient' : result ? 'measured' :
      location === 'shared' ? 'estimated' : 'insufficient';
    if (!evidence) missing.push('Need three comparable inference samples per location');
    if (needed === null && target) missing.push('Review the repository plan for exact copy size and reuse');
    return { ...m, ...placement, hardware, loaded, required, advisor: { status, eligible, reasons: [...reasons,...missing],
      workload, target, free, needed, fits, performance: result?.fastest ?? null, balanced: result?.balanced ?? null,
      storageSaving: eligible && location === 'shared' ? 'shared' : null, payback: result?.payback ?? null } };
  });
  return { at, node, stale, pending, checkable: n.state.models.filter(m => n.canCheck(m.name)).map(m => m.name), inventoryError: inventory ? null : 'Checkpoint inventory unavailable',
    nodes, volumes: volumesList, models, benchmarks };
}
