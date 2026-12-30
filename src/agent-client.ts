import { readFileSync } from 'node:fs';
import { request } from 'node:https';
import type { inventory, counters, cachePlan, measureReads } from './agent-storage.ts';

const repo = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
type Input = Record<string, unknown>;
export function repositories(m: Input) {
  const values: unknown[] = [];
  if (m.checkpoints !== undefined) {
    if (!m.checkpoints || typeof m.checkpoints !== 'object' || Array.isArray(m.checkpoints)) return [];
    values.push(...Object.values(m.checkpoints));
    if (!values.length) return [];
  }
  if (m.checkpoint !== undefined) values.push(m.checkpoint);
  const names: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string' || !/^[^:]+(?::[A-Za-z0-9_.+-]+)?$/.test(value)) return [];
    const name = value.split(':')[0]!;
    if (!repo.test(name)) return [];
    names.push(name);
  }
  return [...new Set(names)];
}

type Result<T extends (...args: never[]) => Promise<unknown>> = Awaited<ReturnType<T>>;
type Responses = {
  inventory: Result<typeof inventory> & { models: { model: string; repo: string; location: string; sha256: string }[];
    moves: boolean; reads: boolean };
  sample: { location: string; sha256: string; counters: Result<typeof counters> };
  plan: Result<typeof cachePlan>;
  read: Result<typeof measureReads>;
  prepare: { id: string };
  progress: { status: string; bytes: number };
  commit: { status: string };
};
export type Call = <K extends keyof Responses>(action: K, input?: Input) => Promise<Responses[K]>;
export interface Binding { node: string; url: string; repositories: string[]; call?: Call }

function transport(node: string, remote: Record<string,string>): Call {
  const url = new URL(remote.endpoint!);
  if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash || url.username || url.password) {
    throw Error('Expected HTTPS storage origin');
  }
  const credentials = { ca: readFileSync(remote.ca!), key: readFileSync(remote.key!), cert: readFileSync(remote.cert!) };
  return (action, input = {}) => new Promise((resolve,reject) => {
    const req = request(new URL('/v1/storage',url), { ...credentials, method: 'POST', agent: false,
      signal: AbortSignal.timeout(action === 'read' ? 60000 : 20000), rejectUnauthorized: true,
      headers: { 'content-type': 'application/json' } }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error',reject);
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 512000) res.destroy(Error('Response too large'));
      });
      res.on('end',() => {
        if (res.statusCode !== 200) return reject(Error('Agent refused'));
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.on('error',reject);
    req.end(JSON.stringify({ ...input, action, node }));
  });
}

export function bindings(raw: unknown): Binding[] {
  if (!Array.isArray(raw)) throw Error('Expected storage bindings');
  const seen = new Set<string>();
  return raw.map(b => {
    if (!b || typeof b.node !== 'string' || seen.has(b.node) || typeof b.url !== 'string' ||
        !Array.isArray(b.repositories) || !b.repositories.every((x: unknown) => typeof x === 'string' && repo.test(x))) {
      throw Error('Invalid storage binding');
    }
    seen.add(b.node);
    return { node: b.node, url: b.url, repositories: b.repositories,
      call: b.agent === undefined ? undefined : transport(b.node,b.agent) };
  });
}

// Agent responses are external input, including on an authenticated connection.
function requireValue(ok: unknown): asserts ok {
  if (!ok) throw Error('Invalid storage response');
}
const count = (x: number) => Number.isSafeInteger(x) && x >= 0;
const hex = (x: string) => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const location = (x: string) => x === 'local' || x === 'shared';
const repoId = (x: string) => typeof x === 'string' && /^models--[a-zA-Z0-9_][a-zA-Z0-9._-]{0,200}$/.test(x);

export async function inspectAgent(call: Call, node: string) {
  return parseInventory(await call('inventory'), node);
}

/** Shared projection only. Enrollment validates the raw grants before normalization. */
export function parseInventory(r: Responses['inventory'], node: string) {
  const { at, volume, kind, truncated, memory } = r;
  requireValue(r.node === node && count(at) && typeof volume === 'string' && /^[\w.-]{1,64}$/.test(volume) &&
    ['direct','view','unknown'].includes(kind) && typeof truncated === 'boolean' &&
    Array.isArray(r.models) && r.models.length <= 100 && Array.isArray(r.entries) && r.entries.length <= 1000);
  const scope = memory.scope === 'host' || memory.scope === 'container' ? memory.scope : 'unknown';
  const platform = ['linux','win32','darwin'].includes(r.platform) ? r.platform : 'unknown';
  const capacity = (v: typeof r.local) => v && count(v.free) && count(v.total) && v.total >= v.free ?
    { free: v.free, total: v.total } : null;
  const entries = r.entries.map(({ repo, location: place, linked }) => {
    requireValue(repoId(repo) && (location(place) || place === 'unknown' || place === 'broken') && typeof linked === 'boolean');
    return { repo, location: place, linked };
  });
  const seen = new Set<string>();
  const models = r.models.map(({ model, repo, location: place, sha256 }) => {
    requireValue(typeof model === 'string' && model.length && model.length <= 200 && !seen.has(model) &&
      repoId(repo) && hex(sha256) && (location(place) || place === 'unknown'));
    seen.add(model);
    return { model, repo, location: place, sha256 };
  });
  const local = capacity(r.local), shared = capacity(r.shared);
  const known = !!shared && (kind === 'direct' ? r.local === null : kind === 'view' && !!local);
  return { node, at, volume, kind: known ? kind : 'unknown', truncated, platform, entries, models, local, shared,
    memory: { scope, total: count(memory.total) ? memory.total : null, free: count(memory.free) ? memory.free : null,
      available: memory.available !== null && count(memory.available) ? memory.available : null },
    reads: known && r.reads === true, moves: known && kind === 'view' && r.moves === true };
}

export async function reviewedPlan(call: Call, model: string) {
  const { location: current, sha256, revision, free, repositoryBytes, needed, fits, reuse, bytes } = await call('plan',{ model });
  requireValue(location(current) && hex(sha256) && hex(revision) && count(repositoryBytes) && count(bytes) &&
    bytes > 0 && repositoryBytes >= bytes && count(needed) && typeof reuse === 'boolean' &&
    needed === (current === 'local' || reuse ? 0 : repositoryBytes) && (free === null || count(free)));
  return { location: current, sha256, revision, free, repositoryBytes, needed, reuse, bytes,
    fits: fits === true && free !== null && free >= needed };
}

export async function readResult(call: Call, model: string) {
  const { location: place, sequentialBytes, mbps, randomReads, block, p95ms } = await call('read',{ model });
  requireValue(location(place) && count(sequentialBytes) && sequentialBytes > 0 && sequentialBytes <= 64*1024*1024 &&
    Number.isFinite(mbps) && mbps > 0 && randomReads === 128 && count(block) && block > 0 && block <= 65536 &&
    Number.isFinite(p95ms) && p95ms >= 0);
  return { location: place, sequentialBytes, mbps, randomReads, block, p95ms };
}
