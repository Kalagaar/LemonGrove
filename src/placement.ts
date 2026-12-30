import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, readlink, rename, statfs, symlink, unlink, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';

export interface Route {
  node: string; url: string; model: string; volume: string; sha256: string;
  shared: string; local: string; link: string;
}
export type Location = 'shared' | 'local';

// Paths come exclusively from a trusted deployment manifest, never the API or SQLite.
export function parseRoutes(input: unknown): Route[] {
  if (!Array.isArray(input) || input.length > 200) throw Error('Invalid placement manifest');
  const privatePaths = new Set<string>(), shared = new Map<string, string>(), ids = new Set<string>();
  for (const r of input as Route[]) {
    const id = JSON.stringify([r?.node, r?.model]);
    if (!r || ![r.node, r.url, r.model, r.volume, r.sha256].every(v => typeof v === 'string' && v.trim()) ||
        r.volume === r.node || !/^[a-f0-9]{64}$/.test(r.sha256) || ids.has(id) ||
        ![r.shared, r.local, r.link].every(v => typeof v === 'string' && isAbsolute(v) &&
          normalize(v) === v && !v.includes('\0') && v.endsWith('.gguf')) ||
        dirname(r.shared) === dirname(r.local) || new Set([r.shared, r.local, r.link]).size !== 3 ||
        [r.shared, r.local, r.link].some(p => privatePaths.has(p)) || shared.has(r.link) || shared.has(r.local) ||
        (shared.has(r.shared) && shared.get(r.shared) !== r.sha256 + r.volume)) throw Error('Invalid or overlapping placement routes');
    ids.add(id);
    privatePaths.add(r.link);
    privatePaths.add(r.local);
    shared.set(r.shared, r.sha256 + r.volume);
  }
  return input as Route[];
}

async function size(path: string) {
  const stat = await lstat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  if (!stat) return null;
  if (!stat.isFile() || !stat.size) throw Error('Expected a regular file');
  return stat.size;
}

export async function inspectRoute(r: Route) {
  for (const file of [r.local, r.link, r.shared]) {
    if (await realpath(dirname(file)) !== dirname(file)) throw Error('Expected canonical directories');
  }
  // An empty mount point can otherwise redirect a large copy to the system disk.
  for (const [file, expected] of [[r.shared, r.volume], [r.local, r.node]] as const) {
    const marker = join(dirname(file), '.lemon-grove-volume');
    const bytes = await size(marker);
    if (!bytes || bytes > 256) throw Error('Missing volume marker');
    const handle = await open(marker, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if ((await handle.readFile('utf8')).trim() !== expected) throw Error('Wrong mount');
    } finally { await handle.close(); }
  }
  const path = await readlink(r.link);
  const current = path === r.local ? 'local' : path === r.shared ? 'shared' : null;
  if (!current) throw Error('Unexpected route');
  const target: Location = current === 'local' ? 'shared' : 'local';
  const bytes = await size(path), existing = await size(r[target]);
  if (!bytes) throw Error('Source missing');
  const disk = await statfs(dirname(r[target]));
  const free = disk.bavail * disk.bsize;
  return { current: current as Location, target, bytes, free, existing, fits: existing === null ? free >= bytes : existing === bytes };
}

async function digest(path: string, copy?: string, progress?: (bytes: number) => void) {
  const hash = createHash('sha256');
  const src = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const dest = copy ? await open(copy, 'wx', 0o600) : null;
    if (dest) progress?.(0);
    try {
      let total = 0;
      for await (const chunk of src.createReadStream({ autoClose: false })) {
        hash.update(chunk);
        if (dest) await dest.writeFile(chunk);
        total += chunk.length;
        progress?.(total);
      }
      await dest?.sync();
      return hash.digest('hex');
    } finally { await dest?.close(); }
  } finally { await src.close(); }
}

/** Publish a complete copy without replacement. Only the operator-owned symlink is switched. */
export async function relocate(r: Route, target: Location, recheck: () => Promise<void>, progress?: (bytes: number) => void) {
  const before = await inspectRoute(r);
  if (!before.fits || target !== before.target) throw Error('Review storage again');
  const final = r[target], tmp = final + '.' + randomUUID() + '.partial';
  const next = r.link + '.' + randomUUID() + '.next';
  let staged = false;
  try {
    if (before.existing === null) {
      const hash = await digest(r[before.current], tmp, n => { staged = true; progress?.(n); });
      if (hash !== r.sha256 || await digest(tmp) !== r.sha256) throw Error('Copy verification failed');
      await link(tmp, final);
    } else if (await digest(final) !== r.sha256) throw Error('Destination verification failed');
    await symlink(final, next);
    try {
      await recheck();
      const latest = await inspectRoute(r);
      if (latest.current !== before.current || latest.existing !== before.bytes) throw Error('Route changed');
      await rename(next, r.link);
    } catch (e) { await unlink(next).catch(() => {}); throw e; }
  } finally { if (staged) await unlink(tmp).catch(() => {}); }
}
