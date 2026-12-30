import { exact, identifier } from './nas-companion.ts';
import type { NasStatus } from './companion-status.ts';

function valid(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid NAS status');
}
function printable(v:unknown, limit=64) {
  return typeof v === 'string' && v.trim().length && v.length <= limit && !/[\u0000-\u001f\u007f-\u009f]/.test(v);
}
function range(v:unknown, max=Number.MAX_SAFE_INTEGER, min=0) {
  return v === null || (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max);
}
function stamp(v:unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= 8640000000000000;
}
function bytes(v:unknown): v is number|null {
  return v === null || (Number.isSafeInteger(v) && range(v));
}

// Status has its own contract so older inventories remain strict and unchanged.
export function parseStatus(value:unknown, id:string): NasStatus {
  exact(value,'protocol applianceId at name hostname version uptime cores primary metrics pools datasets');
  const { at,name,hostname,version,cores,uptime,primary,metrics,pools,datasets } = value;
  valid(value.protocol === 1 && value.applianceId === id && identifier(id) && identifier(primary));
  valid(stamp(at) && printable(name) && (hostname === null || printable(hostname,253)));
  valid((version === null || printable(version)) && range(uptime) &&
    (cores === null || (Number.isInteger(cores) && range(cores,65536,1))));
  if (metrics !== null) {
    exact(metrics,'at cpu ramTotal ramAvailable arc hit temperature read write readOps writeOps rx tx');
    valid(stamp(metrics.at) && metrics.at <= at+30000 && range(metrics.cpu,100) && range(metrics.hit,100));
    valid(bytes(metrics.ramTotal) && bytes(metrics.ramAvailable) && bytes(metrics.arc));
    valid(metrics.ramTotal === null || (metrics.ramTotal > 0 &&
      (metrics.ramAvailable ?? 0) <= metrics.ramTotal && (metrics.arc ?? 0) <= metrics.ramTotal));
    valid(range(metrics.temperature,250,-100));
    for (const k of ['read','write','readOps','writeOps','rx','tx']) valid(range(metrics[k]));
  }
  valid(Array.isArray(pools) && pools.length <= 16 && Array.isArray(datasets) && datasets.length <= 16);
  const seen = new Set<string>();
  for (const p of pools as unknown[]) {
    exact(p,'poolId health total free');
    valid(identifier(p.poolId) && !seen.has(p.poolId));
    valid(typeof p.health === 'string' && ['online','degraded','faulted','unknown'].includes(p.health));
    valid(bytes(p.total) && bytes(p.free) && (p.total === null || (p.total > 0 && (p.free ?? 0) <= p.total)));
    seen.add(p.poolId);
  }
  const labels = new Set<string>();
  for (const d of datasets as unknown[]) {
    exact(d,'datasetId poolId used available quota');
    valid(identifier(d.datasetId) && !labels.has(d.datasetId) && identifier(d.poolId) && seen.has(d.poolId));
    valid(bytes(d.used) && bytes(d.available) && bytes(d.quota));
    labels.add(d.datasetId);
  }
  return value as unknown as NasStatus;
}
