import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import filesystem, { link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rm, stat, statfs } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface CacheModel { model: string; repo: string; file: string; sha256: string }
export interface AgentConfig {
  node: string; view: string; shared: string; volume: string;
  scope: 'host' | 'container' | 'unknown'; models: CacheModel[];
}
const repoName = /^models--[a-zA-Z0-9_][a-zA-Z0-9._-]{0,200}$/;
const inside = (root: string, file: string) => {
  const part = relative(root, file);
  return !!part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
};
const exists = async (path: string) => lstat(path).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== 'ENOENT') throw e;
  return null;
});

// Apply the same portable subset even when the source runs on POSIX.
function portable(name: string) {
  return /^[A-Za-z0-9._ -]+$/.test(name) && !/[. ]$/.test(name) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9]) *(?:\.|$)/i.test(name) &&
    !/\.(?:incomplete|lock|part|tmp)$/i.test(name);
}

export function parseAgent(raw: unknown): AgentConfig {
  const c = raw as AgentConfig;
  if (!c || ![c.view, c.shared].every(x => typeof x === 'string' && isAbsolute(x) && resolve(x) === x) ||
      ![c.node, c.volume].every(x => typeof x === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(x)) ||
      c.node === c.volume || !['host', 'container', 'unknown'].includes(c.scope) ||
      !Array.isArray(c.models) || c.models.length > 100) throw Error('Invalid storage configuration');
  const seen = new Set<string>(), repos = new Set<string>();
  for (const m of c.models) {
    if (!m || typeof m.model !== 'string' || !m.model.trim() || m.model.length > 200 ||
        typeof m.repo !== 'string' || !repoName.test(m.repo) || !portable(m.repo) ||
        typeof m.file !== 'string' || !m.file.split('/').every(portable) || !/^snapshots\/[a-f0-9]{40}\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.gguf$/.test(m.file) ||
        typeof m.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(m.sha256) ||
        seen.has(m.model) || repos.has(m.repo.toLowerCase())) throw Error('Invalid or overlapping repository mapping');
    seen.add(m.model);
    repos.add(m.repo.toLowerCase());
  }
  return { node: c.node, volume: c.volume, view: c.view, shared: c.shared, scope: c.scope, models: c.models };
}

async function volume(path: string) {
  try {
    const fs = await statfs(path);
    return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize, type: fs.type };
  } catch { return null; }
}

const proc = async (path: string) => process.platform === 'linux' ? readFile(path, 'utf8').catch(() => '') : '';
export async function counters(scope: AgentConfig['scope']) {
  if (scope === 'unknown') return { rx: null, disk: null, faults: null };
  const [net, vm, io] = await Promise.all([proc('/proc/net/dev'), scope === 'host' ? proc('/proc/vmstat') : '', scope === 'host' ? proc('/proc/diskstats') : '']);
  const rx = [...net.matchAll(/^\s*(?!lo:)[^\s:]+:\s*(\d+)/gm)].map(x => Number(x[1]));
  const faults = vm.match(/^pgmajfault\s+(\d+)/m)?.[1];
  // Count whole physical drives only, excluding partitions, dm and loop devices.
  const sectors = [...io.matchAll(/^\s*\d+\s+\d+\s+(?:[sv]d[a-z]+|nvme\d+n\d+)\s+\d+\s+\d+\s+(\d+)/gm)].map(x => Number(x[1]));
  return { rx: rx.length ? rx.reduce((a,b) => a+b) : null, faults: faults ? Number(faults) : null,
    disk: sectors.length ? sectors.reduce((a,b) => a+b) * 512 : null };
}
type Counters = Awaited<ReturnType<typeof counters>>;
export function countersDelta(first: Counters, last: Counters) {
  function difference(key: keyof Counters) {
    const a = first[key], b = last[key];
    return typeof a === 'number' && typeof b === 'number' && Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 0 && b >= a ? b-a : null;
  }
  return { rx: difference('rx'), faults: difference('faults'), disk: difference('disk') };
}

async function memory(scope: AgentConfig['scope']) {
  const mem = await proc('/proc/meminfo');
  const available = mem.match(/^MemAvailable:\s+(\d+)/m)?.[1];
  return { scope, total: totalmem(), free: freemem(), available: available ? Number(available)*1024 : null };
}

async function rootKind(c: AgentConfig) {
  const view = await realpath(c.view), shared = await realpath(c.shared);
  if (view !== c.view || shared !== c.shared) return 'unknown';
  if (!relative(view,shared)) return 'direct';
  if (inside(view,shared) || inside(shared,view) || view.startsWith('\\\\')) return 'unknown';
  const fs = await filesystem.statfs(view);
  // Known network filesystems cannot serve as the local staging volume.
  if ([0x6969,0xff534d42,0xfe534d42,0x517b].includes(fs.type >>> 0)) return 'unknown';
  return 'view';
}

export async function inventory(c: AgentConfig) {
  const shared = await realpath(c.shared).catch(() => null);
  const local = await realpath(c.view);
  const kind = await rootKind(c).catch(() => 'unknown' as const);
  const entries = [];
  let truncated = false;
  for (const repo of (await readdir(c.view)).sort()) {
    if (!repoName.test(repo)) continue;
    if (entries.length >= 1000) { truncated = true; break; }
    const path = join(c.view, repo);
    const target = await realpath(path).catch(() => null);
    const directory = target && (inside(local,target) || shared && inside(shared,target)) ?
      await stat(target).then(s => s.isDirectory()).catch(() => false) : false;
    const location = !target ? 'broken' : !directory ? 'unknown' :
      shared && target === join(shared,repo) ? 'shared' : kind === 'view' && target === join(local,repo) ? 'local' : 'unknown';
    entries.push({ repo, location, linked: (await exists(path))?.isSymbolicLink() ?? false });
  }
  return { kind, at: Date.now(), node: c.node, platform: process.platform, volume: c.volume,
    memory: await memory(c.scope), local: kind === 'view' ? await volume(local) : null,
    shared: shared ? await volume(shared) : null, entries, truncated };
}

async function marker(root: string, expected: string) {
  const name = join(root, '.lemon-grove-volume');
  const s = await lstat(name);
  if (!s.isFile() || s.size > 256 || (await readFile(name, 'utf8')).trim() !== expected) throw Error('Wrong mount');
}

function paths(c: AgentConfig, m: CacheModel) {
  const base = join(c.view, '.grove-' + m.repo);
  return { src: join(c.shared,m.repo), live: join(c.view,m.repo), base, parked: join(base,'local'), original: join(base,'link') };
}

async function mainFile(root: string, m: CacheModel) {
  const file = await realpath(join(root,m.file));
  if (!inside(root,file)) throw Error('Checkpoint outside repository');
  const s = await lstat(file);
  if (!s.isFile() || !s.size) throw Error('Missing checkpoint');
  return { file, bytes: s.size };
}

export async function inspectCache(c: AgentConfig, m: CacheModel) {
  const { src, live, original, parked, base } = paths(c,m);
  if (await rootKind(c) !== 'view' || await realpath(src) !== src ||
      !(await lstat(src)).isDirectory()) throw Error('Expected separate canonical roots');
  const recovery = await exists(base);
  if (recovery && (!recovery.isDirectory() || await realpath(base) !== base)) throw Error('Invalid recovery directory');
  await marker(c.shared,c.volume);
  await marker(c.view,c.node);
  const local = (await lstat(live)).isDirectory();
  if (local && await realpath(live) !== live) throw Error('Unexpected alias');
  const linkPath = local ? original : live;
  if (!(await lstat(linkPath)).isSymbolicLink() || await realpath(linkPath) !== src ||
      !isAbsolute(await readlink(linkPath)) || (local ? await exists(parked) : await exists(original))) throw Error('Unmanaged route');
  const checkpoint = await mainFile(local ? live : src,m);
  const reuse = !!await exists(parked);
  return { location: local ? 'local' as const : 'shared' as const, bytes: checkpoint.bytes,
    free: (await volume(c.view))?.free ?? null, reuse };
}

export async function observe(c: AgentConfig, m: CacheModel) {
  if (await rootKind(c) === 'unknown') throw Error('Unknown storage');
  const root = await realpath(paths(c,m).live);
  const shared = await realpath(c.shared).catch(() => null);
  const view = await realpath(c.view);
  const location = shared && root === join(shared,m.repo) ? 'shared' :
    root === join(view,m.repo) && c.shared !== c.view ? 'local' : null;
  if (!location) throw Error('Unknown route');
  return { location, ...await mainFile(root,m) };
}

export async function measureReads(c: AgentConfig, m: CacheModel) {
  const before = await observe(c,m);
  const { file, bytes } = before;
  const h = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(1024*1024);
    const limit = Math.min(bytes, 64*buffer.length);
    let pos = 0;
    const start = performance.now();
    while (pos < limit) {
      const { bytesRead } = await h.read(buffer,0,Math.min(limit-pos,buffer.length),pos);
      if (!bytesRead) throw Error('Short read');
      pos += bytesRead;
    }
    const elapsed = performance.now()-start;
    const size = Math.min(65536,bytes), times = [];
    let seed = 937;
    for (let i=0; i<128; i++) {
      seed = (1664525*seed+1013904223) >>> 0;
      const offset = Math.floor(seed/2**32*Math.floor(bytes/size))*size;
      const now = performance.now();
      if ((await h.read(buffer,0,size,offset)).bytesRead !== size) throw Error('Short read');
      times.push(performance.now()-now);
    }
    if ((await observe(c,m)).file !== before.file) throw Error('Route changed');
    return { location: before.location, sequentialBytes: pos, mbps: pos/Math.max(elapsed,.001)/1000,
      randomReads: times.length, block: size, p95ms: times.sort((a,b) => a-b)[Math.ceil(.95*times.length)-1]! };
  } finally { await h.close(); }
}

function identity(s: BigIntStats) {
  return [s.dev,s.ino,s.size,s.ctimeNs,s.mtimeNs,s.nlink,s.mode].join(':');
}
type Entry = { name: string; source: string; size: number; stamp: string; linkStamp: string };
export class UncertainSwitch extends Error {}
async function files(root: string) {
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw Error('Expected repository directory');
  const result: Entry[] = [];
  let count = 0;
  async function visit(dir: string, depth: number) {
    if (depth > 12) throw Error('Repository too deep');
    if (await realpath(dir) !== dir) throw Error('Unexpected directory alias');
    const seen = new Set<string>();
    for (const name of (await readdir(dir)).sort()) {
      if (++count > 20000 || !portable(name) || seen.has(name.toLowerCase())) throw Error('Unsafe or busy repository');
      seen.add(name.toLowerCase());
      const path = join(dir,name);
      const entry = await lstat(path,{ bigint: true });
      if (entry.isDirectory()) { await visit(path,depth+1); continue; }
      if (!entry.isFile() && !entry.isSymbolicLink()) throw Error('Unexpected file type');
      const source = await realpath(path);
      if (!inside(root,source)) throw Error('External cache link');
      const s = await lstat(source,{ bigint: true });
      if (!s.isFile() || !s.ino || (entry.isFile() && path !== source)) throw Error('Expected file');
      result.push({ name: relative(root,path), source, size: Number(s.size), stamp: identity(s), linkStamp: identity(entry) });
    }
  }
  await visit(root,0);
  return result;
}

async function digest(entry: Entry, dest?: string, progress?: (size: number) => void) {
  const path = entry.source;
  if (await realpath(path) !== path) throw Error('Changed path');
  const src = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const verify = async () => {
      if (identity(await src.stat({ bigint: true })) !== entry.stamp ||
          identity(await lstat(path,{ bigint: true })) !== entry.stamp || await realpath(path) !== path) {
        throw Error('File changed during verification');
      }
    };
    await verify();
    const out = dest ? await open(dest,'wx',0o600) : null;
    try {
      const hash = createHash('sha256');
      for await (const chunk of src.createReadStream({ autoClose: false })) {
        hash.update(chunk);
        if (out) await out.writeFile(chunk);
        progress?.(chunk.length);
      }
      await out?.sync();
      await verify();
      return hash.digest('hex');
    } finally { await out?.close(); }
  } finally { await src.close(); }
}

export async function cachePlan(c: AgentConfig, m: CacheModel) {
  const info = await inspectCache(c,m);
  const { src, live, original } = paths(c,m);
  const route = identity(await lstat(info.location === 'local' ? original : live,{ bigint: true }));
  const entries = await files(src);
  if (!entries.some(e => e.name === m.file.split('/').join(sep))) throw Error('Unknown main file');
  const bytes = [...new Map(entries.map(e => [e.source,e.size])).values()].reduce((a,b) => a+b,0);
  const needed = info.location === 'local' || info.reuse ? 0 : bytes;
  return { ...info, sha256: m.sha256, repositoryBytes: bytes, needed, fits: info.free !== null && info.free >= needed,
    revision: createHash('sha256').update(JSON.stringify([m,entries,route,info.location,info.reuse])).digest('hex') };
}

/** The shared tree is immutable. Switch only an existing, authorized repository in the filtered view. */
export async function changeCache(c: AgentConfig, m: CacheModel, target: 'local'|'shared',
    recheck: () => Promise<void>, progress?: (size: number) => void, expected?: string) {
  const plan = await cachePlan(c,m);
  if (plan.location === target || !plan.fits || expected && expected !== plan.revision) throw Error('Review placement again');
  const { src, live, original, parked, base } = paths(c,m);
  if (!await exists(base)) await mkdir(base,{ mode: 0o700 });
  let renaming = false;
  const fresh = target === 'local' && !plan.reuse;
  const local = fresh ? await mkdtemp(join(c.view,'.grove-stage-')) : target === 'local' ? parked : live;
  const root = await lstat(local,{ bigint: true });
  const sameRoot = async (path: string) => {
    const s = await lstat(path,{ bigint: true });
    return s.dev === root.dev && s.ino === root.ino && s.isDirectory() && await realpath(path) === path;
  };
  try {
    const entries = await files(src);
    const copied = new Map<string,{ file: string; hash: string }>();
    const own = fresh ? null : await files(local);
    if (own) {
      if (own.length !== entries.length || own.some((e,i) => e.name !== entries[i]?.name || e.source !== join(local,e.name))) {
        throw Error('Local repository changed');
      }
    }
    for (const entry of entries) {
      const out = join(local,entry.name);
      const previous = copied.get(entry.source);
      if (fresh) {
        if (!await sameRoot(local)) throw Error('Invalid stage');
        let parent = local;
        for (const component of entry.name.split(sep).slice(0,-1)) {
          parent = join(parent,component);
          if (!await exists(parent)) await mkdir(parent,{ mode: 0o700 });
          if (await realpath(parent) !== parent || !(await lstat(parent)).isDirectory()) throw Error('Invalid stage');
        }
        if (previous) {
          if (await realpath(previous.file) !== previous.file) throw Error('Unexpected alias');
          await link(previous.file,out);
        }
      }
      const hash = previous?.hash ?? await digest(entry, fresh ? out : undefined, progress);
      if (entry.name === m.file.split('/').join(sep) && hash !== m.sha256) throw Error('Checkpoint digest mismatch');
      copied.set(entry.source,{ file: out, hash });
    }
    if ((await cachePlan(c,m)).revision !== plan.revision) throw Error('Shared repository changed');
    // Finish creating hard links first. Creating an alias changes inode ctime.
    const snapshot = own ?? await files(local);
    if (snapshot.length !== entries.length) throw Error('Unexpected local files');
    const verified = new Map<string,string>();
    for (const [i,file] of snapshot.entries()) {
      const expected = entries[i]!;
      if (file.name !== expected.name || file.source !== join(local,file.name)) throw Error('Unexpected local alias');
      // Reuse a digest only for aliases that still identify the same inode.
      const hash = verified.get(file.stamp) ?? await digest(file);
      if (hash !== copied.get(expected.source)?.hash) throw Error('Verification failed');
      verified.set(file.stamp,hash);
    }
    const checkLocal = async (path: string) => {
      if (!await sameRoot(path)) throw Error('Repository replaced');
      const now = await files(path);
      if (now.length !== snapshot.length || now.some((f,i) => f.name !== snapshot[i]!.name ||
          f.source !== join(path,f.name) || f.stamp !== snapshot[i]!.stamp || f.linkStamp !== f.stamp)) {
        throw Error('Local repository changed');
      }
    };
    await checkLocal(local);
    await recheck();
    if ((await cachePlan(c,m)).revision !== plan.revision) throw Error('Route changed');
    await checkLocal(local);
    const keep = target === 'local' ? original : parked;
    const activate = target === 'local' ? local : original;
    if (await exists(keep) || await realpath(base) !== base || (await inspectCache(c,m)).location !== plan.location) {
      throw Error('Recovery path or route changed');
    }
    renaming = true;
    await filesystem.rename(live,keep);
    try {
      if (await exists(live)) throw Error('Concurrent writer');
      await filesystem.rename(activate,live);
    } catch (e) {
      if (!await exists(live)) await filesystem.rename(keep,live);
      throw e;
    }
    await checkLocal(target === 'local' ? live : parked);
    if ((await inspectCache(c,m)).location !== target || JSON.stringify(await files(src)) !== JSON.stringify(entries)) {
      throw Error('Route changed after switch');
    }
  } catch (error) {
    if (renaming) throw new UncertainSwitch('Inspect live and recovery entries');
    if (fresh && await sameRoot(local)) await rm(local,{ recursive: true, force: true });
    throw error;
  }
  return plan;
}
