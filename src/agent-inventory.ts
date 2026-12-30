import { readFileSync } from 'node:fs';
import filesystem, { lstat, readFile, readdir, realpath, stat, statfs } from 'node:fs/promises';
import { createServer } from 'node:https';
import { freemem, totalmem } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export interface Roots {
  node: string; view: string; shared: string; volume: string;
  scope: 'host' | 'container' | 'unknown';
}

export function validateRoots(c: Roots) {
  if (!c || ![c.view, c.shared].every(x => typeof x === 'string' && isAbsolute(x) && resolve(x) === x) ||
      ![c.node, c.volume].every(validId) || c.node === c.volume ||
      !['host','container','unknown'].includes(c.scope)) throw Error('Invalid storage configuration');
}

export function validId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(value);
}

export const repoName = /^models--[a-zA-Z0-9_][a-zA-Z0-9._-]{0,200}$/;
export const inside = (root: string, file: string) => {
  const part = relative(root, file);
  return !!part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
};
export const exists = async (path: string) => lstat(path).catch((e: NodeJS.ErrnoException) => {
  if (e.code !== 'ENOENT') throw e;
  return null;
});

export async function volume(path: string) {
  try {
    const fs = await statfs(path);
    return { free: fs.bavail * fs.bsize, total: fs.blocks * fs.bsize, type: fs.type };
  } catch { return null; }
}

export const proc = async (path: string) => process.platform === 'linux' ? readFile(path, 'utf8').catch(() => '') : '';
async function memory(scope: Roots['scope']) {
  const mem = await proc('/proc/meminfo');
  const available = mem.match(/^MemAvailable:\s+(\d+)/m)?.[1];
  return { scope, total: totalmem(), free: freemem(), available: available ? Number(available)*1024 : null };
}

export async function rootKind(c: Roots) {
  const view = await realpath(c.view), shared = await realpath(c.shared);
  if (view !== c.view || shared !== c.shared) return 'unknown';
  if (!relative(view,shared)) return 'direct';
  if (inside(view,shared) || inside(shared,view) || view.startsWith('\\\\')) return 'unknown';
  const fs = await filesystem.statfs(view);
  // Known network filesystems cannot serve as the local staging volume.
  if ([0x6969,0xff534d42,0xfe534d42,0x517b].includes(fs.type >>> 0)) return 'unknown';
  return 'view';
}

export async function inventory(c: Roots) {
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

// Capture the installed version once. Replacing files must not relabel a running process.
const installedVersion: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export function agentVersion(): string {
  if (typeof installedVersion !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(installedVersion)) {
    throw Error('Invalid agent version');
  }
  return installedVersion;
}

export async function identityInventory(config: Roots, machine: string) {
  return { ...await inventory(config), machine, protocol: 1, version: agentVersion(),
    inventoryOnly: true, models: [], moves: false, reads: false };
}

type Request = Record<string, unknown>;
export function serve(raw: { ca: string; cert: string; key: string; port?: number; bind?: string },
    handle: (input: Request) => Promise<Request>) {
  const server = createServer({ ca: readFileSync(raw.ca), cert: readFileSync(raw.cert), key: readFileSync(raw.key),
    requestCert: true, rejectUnauthorized: true, requestTimeout: 10000 }, async (req,res) => {
    res.setHeader('content-type','application/json');
    try {
      if (req.method !== 'POST' || req.url !== '/v1/storage') throw Error();
      let body = '';
      req.setEncoding('utf8');
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096) throw Error();
      }
      res.end(JSON.stringify(await handle(JSON.parse(body))));
    } catch { res.writeHead(409).end('{}'); }
  });
  server.listen(raw.port ?? 9443,raw.bind ?? '127.0.0.1');
}

export function inventoryHandler(raw: Roots & Request) {
  validateRoots(raw);
  const allowed = ['node','machine','scope','view','shared','volume','models','reads','moves','ca','cert','key','bind','port'];
  if (Object.keys(raw).some(k => !allowed.includes(k)) || !validId(raw.machine) ||
      !Array.isArray(raw.models) || raw.models.length ||
      [raw.reads,raw.moves].some(v => v !== undefined && v !== false)) throw Error();
  const machine = raw.machine;
  return async (input: Request) => {
    if (input.node !== raw.node || input.action !== 'inventory') throw Error();
    return identityInventory(raw,machine);
  };
}

// The standalone distribution contains this module only. No operational RPC is linked.
if (import.meta.main) {
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64' || !process.versions.node.startsWith('24.')) {
      throw Error();
    }
    const raw = JSON.parse(readFileSync(process.argv[3]!, 'utf8'));
    const handle = inventoryHandler(raw);
    if (process.argv[2] === 'inventory') {
      console.log(JSON.stringify(await handle({ node: raw.node, action: 'inventory' })));
    } else if (process.argv[2] === 'serve') {
      if (![raw.ca, raw.cert, raw.key].every(v => typeof v === 'string' && v.trim()) ||
          (raw.port !== undefined && (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535)) ||
          (raw.bind !== undefined && (typeof raw.bind !== 'string' || !raw.bind.trim()))) throw Error();
      serve(raw, handle);
    } else throw Error();
  } catch {
    console.error('Inventory agent unavailable. Check Linux x64, Node 24, command, read-only configuration and TLS files.');
    process.exitCode = 1;
  }
}
