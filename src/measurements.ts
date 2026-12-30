import { createHash } from 'node:crypto';
import type { NodeCollector } from './collector.ts';
import type { Store } from './store.ts';

type Input = Record<string,unknown>;
export type Audit = ReturnType<Store['modelOperations']>;
const valid = (x: unknown, min = 0): x is number => typeof x === 'number' && Number.isFinite(x) && x >= min;

export function runtimeFingerprint(n: NodeCollector, url: unknown, model: string, digest: string | null, mapped: boolean) {
  const m = n.state.models.find(r => r.name === model);
  // A new launcher port does not change the workload. Keep compatibility with existing samples.
  const args = m?.launch?.map((arg,i,list) => list[i-1] === '--port' ? '<port>' : arg.replace(/^--port=\d+$/, '--port=<port>')) ?? [];
  return createHash('sha256').update(JSON.stringify([url, digest, mapped, n.state.version,
    m?.recipe, m?.engine?.backend, m?.engine?.version, m?.contextTokens, m?.device, args])).digest('hex');
}

function median(values: number[]) {
  const sorted = values.toSorted((a,b) => a-b);
  return (sorted[Math.floor(sorted.length/2)]! + sorted[Math.floor((sorted.length-1)/2)]!) / 2;
}

type Sample = { duration: number; ttft: number };
function cohort(rows: Input[], copySeconds: number | null, runtime?: string) {
  const counts = new Map<string,number>();
  const exclude = (reason: string) => counts.set(reason,(counts.get(reason) ?? 0)+1);
  const buckets: Record<'local'|'shared',Sample[]> = { local: [], shared: [] };
  let first: { profile: string; fingerprint: string; tokens: number } | null = null;
  for (const r of rows) {
    if (r.location !== 'local' && r.location !== 'shared') { exclude('Unknown location'); continue; }
    if (typeof r.profile !== 'string' || !r.profile.trim() || r.profile.length > 64 ||
        typeof r.fingerprint !== 'string' || !r.fingerprint) { exclude('Missing profile or runtime'); continue; }
    if (!valid(r.tokens,16) || !Number.isSafeInteger(r.tokens)) { exclude('Short or invalid output'); continue; }
    if (!valid(r.duration) || !r.duration || !valid(r.ttft)) { exclude('Invalid timing'); continue; }
    if ((runtime && r.fingerprint !== runtime) || (first && r.fingerprint !== first.fingerprint)) {
      exclude('Different runtime or context'); continue;
    }
    first ??= { profile: r.profile, fingerprint: r.fingerprint, tokens: r.tokens };
    if (r.profile !== first.profile) { exclude('Different profile'); continue; }
    if (r.tokens !== first.tokens) { exclude('Different output length'); continue; }
    const group = buckets[r.location];
    if (group.length >= 15) { exclude('Older than latest 15'); continue; }
    group.push({ duration: r.duration, ttft: r.ttft });
  }
  const local = buckets.local.length, shared = buckets.shared.length;
  const stats = (samples: Sample[], tokens: number) => {
    const duration = median(samples.map(s => s.duration));
    return { duration, count: samples.length, ttft: median(samples.map(s => s.ttft)), rate: tokens * 1000 / duration };
  };
  function compare(anchor: NonNullable<typeof first>) {
    const a = stats(buckets.local,anchor.tokens), b = stats(buckets.shared,anchor.tokens);
    const delta = b.duration - a.duration;
    return { local: a, shared: b, fastest: delta === 0 ? 'tie' : delta > 0 ? 'local' : 'shared',
      payback: valid(copySeconds) && delta > 0 ? Math.ceil(copySeconds * 1000 / delta) : null,
      balanced: a.duration * 1.1 < b.duration ? 'local' : 'shared', profile: anchor.profile, tokens: anchor.tokens };
  }
  return { profile: first?.profile ?? null, tokens: first?.tokens ?? null, local, shared,
    result: first && local >= 3 && shared >= 3 ? compare(first) : null, included: local+shared,
    excluded: [...counts].map(([reason,count]) => ({ reason,count })) };
}

export function comparePlacement(samples: Input[], copySeconds: number | null) {
  return cohort(samples,copySeconds).result;
}

/** Never combine physical read throughput with chat timings. Ignore replaced endpoints entirely. */
export function history(model: string, audit: Audit, endpoint: string, digest: string | null | undefined, runtime?: string) {
  const rows = audit.filter(a => a.model === model && a.data.endpoint === endpoint);
  const samples = rows.filter(a => a.action === 'benchmark');
  const matched = samples.filter(a => digest !== undefined && a.data.digest === digest);
  const copy = rows.find(a => (a.action === 'switch' || a.action === 'move') && a.data.status === 'switched' &&
    a.data.target === 'local' && a.data.copied === true && digest && a.data.sha256 === digest);
  const seconds = copy?.data.seconds;
  const group = cohort(matched.map(a => a.data),valid(seconds) ? seconds : null,runtime);
  if (matched.length !== samples.length) group.excluded.push({
    reason: 'Different or unavailable checkpoint', count: samples.length-matched.length,
  });
  const reads = rows.flatMap(({ action,t,data }) => {
    if (action !== 'read' || data.status !== 'measured' || !valid(data.mbps) || !data.mbps || !valid(data.p95ms) ||
        (data.location !== 'local' && data.location !== 'shared')) return [];
    return [{ at: t, location: data.location, mbps: data.mbps, p95ms: data.p95ms }];
  });
  return { model, ...group, reads, coldLoadMs: null };
}
