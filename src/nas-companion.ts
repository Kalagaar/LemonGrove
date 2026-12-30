// Standalone inventory process. Only Node and the release package.json are required.
import { createHash } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import https from 'node:https';
import { isIP } from 'node:net';

export type NasPool = { poolId: string; total: null; free: null };
export type NasRepository = { repoId: string; revision: string | null };
export type NasRoot = {
  rootId: string; poolId: string; datasetId: string; protocols: ('NFS'|'SMB')[];
  total: number | null; free: number | null; // mounted filesystem only, bytes
  repositories: NasRepository[]; skippedLinks: number;
  partial: boolean; error: 'unavailable' | 'unsafe' | 'incomplete' | 'limit' | null;
};
export type NasReport = {
  applianceId: string; protocol: 1; version: string; at: number; // Unix milliseconds at scan start
  partial: boolean; pools: NasPool[]; roots: NasRoot[];
};

export type Mount = Pick<NasRoot, 'rootId'|'poolId'|'datasetId'|'protocols'> & { path:string; source?:string; dataset?:string };
export type Portal = { bind:string; port:number; origin:string; ca:string; cert:string; key:string; state:string; initial:string[] };
export type TrueNas = { endpoint:string; secret:string; interface?:string };
export type Config = { portal?:Portal; truenas?:TrueNas; applianceId:string; bind:string; port:number; ca:string; cert:string; key:string; roots:Mount[] };
function packageVersion():string {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  if (typeof version !== 'string' || !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version)) throw Error('Invalid NAS version');
  return version;
}
export const maxRepositories = 1000;

export function nasRepoId(repo: string) {
  return createHash('sha256').update(repo, 'utf8').digest('hex');
}

export function exact(value: unknown, fields: string): asserts value is Record<string, unknown> {
  const keys = fields.split(' ');
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length ||
      !keys.every(key => Object.hasOwn(value, key))) throw Error('Invalid NAS fields');
}

export function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value);
}

export function mountLabels(value: Record<string, unknown>, datasets: Map<string,string>) {
  const { rootId, poolId, datasetId, protocols } = value;
  if (!identifier(rootId) || !identifier(poolId) || !identifier(datasetId) ||
      !Array.isArray(protocols) || !protocols.length || protocols.length > 2 ||
      !protocols.every(p => p === 'NFS' || p === 'SMB') || new Set(protocols).size !== protocols.length ||
      (datasets.has(datasetId) && datasets.get(datasetId) !== poolId)) throw Error('Invalid NAS labels');
  datasets.set(datasetId, poolId);
  return { rootId, poolId, datasetId, protocols:[...protocols] };
}

function file(value: unknown, dir: string) {
  if (typeof value !== 'string' || !value.startsWith(dir) || !identifier(value.slice(dir.length))) throw Error('Invalid NAS file');
  return value;
}

export function safeSource(value:unknown):value is string {
  return typeof value === 'string' && value.startsWith('/mnt/') && value.length <= 512 &&
    value.slice(5).split('/').every(part => /^[a-zA-Z0-9_][a-zA-Z0-9_. -]{0,127}$/.test(part) && !part.endsWith(' '));
}

function parsePortal(value:unknown, config:Config):Portal {
  exact(value,'bind port origin ca cert key state' + (value && Object.hasOwn(value,'initial') ? ' initial' : ''));
  const { bind,port,origin,ca,cert,key,state,initial = config.roots.map(r => r.rootId) } = value;
  if (typeof bind !== 'string' || !isIP(bind) || typeof port !== 'number' || !Number.isInteger(port) ||
      port < 1024 || port > 65535 || port === config.port || ca === config.ca || state !== '/state' ||
      typeof origin !== 'string' || !origin.startsWith('https://') || new URL(origin).origin !== origin ||
      !Array.isArray(initial) || !initial.length || initial.length > config.roots.length ||
      new Set(initial).size !== initial.length || !initial.every(id => config.roots.some(r => r.rootId === id))) {
    throw Error('Invalid portal configuration');
  }
  return { bind,port,origin,ca:file(ca,'/tls/'),cert:file(cert,'/tls/'),key:file(key,'/tls/'),state,initial };
}

export function parseNasConfig(raw: unknown): Config {
  const optional = ['bind','port','portal','truenas'].filter(k => raw && Object.hasOwn(raw,k));
  exact(raw, ['applianceId ca cert key roots', ...optional].join(' '));
  const { applianceId, bind = '0.0.0.0', port = 9444, ca, cert, key, roots } = raw;
  if (!identifier(applianceId) || typeof bind !== 'string' || !isIP(bind) ||
      typeof port !== 'number' || !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !Array.isArray(roots) || !roots.length || roots.length > 16) throw Error('Invalid NAS configuration');
  const datasets = new Map<string,string>(), seen = new Set<string>();
  const sources = new Set<string>(), pools = new Map<string,string>(), names = new Map<string,string>();
  function mapLabel(labels:Map<string,string>, id:string, value:string) {
    if (labels.has(id) ? labels.get(id) !== value : [...labels.values()].includes(value)) throw Error('Inconsistent NAS mapping');
    labels.set(id,value);
  }
  const config:Config = { applianceId, bind, port, ca:file(ca,'/tls/'), cert:file(cert,'/tls/'), key:file(key,'/tls/'),
    roots:roots.map((entry: unknown) => {
      const mapped = entry && Object.hasOwn(entry,'source');
      exact(entry,'rootId poolId datasetId protocols path' + (mapped ? ' source dataset' : ''));
      const labels = mountLabels(entry,datasets);
      if (seen.has(labels.rootId) || entry.path !== '/inventory/' + labels.rootId) throw Error('Invalid NAS mount');
      seen.add(labels.rootId);
      const mount:Mount = { ...labels, path:entry.path as string };
      if (mapped) {
        const { source,dataset } = entry;
        if (!safeSource(source) || sources.has(source) || typeof dataset !== 'string' || !safeSource('/mnt/' + dataset) ||
            !(source === '/mnt/' + dataset || source.startsWith('/mnt/' + dataset + '/'))) throw Error('Invalid NAS source');
        sources.add(source);
        mapLabel(pools,labels.poolId,dataset.split('/')[0]!);
        mapLabel(names,labels.datasetId,dataset);
        Object.assign(mount,{ source,dataset });
      }
      return mount;
    }) };
  if ('portal' in raw) config.portal = parsePortal(raw.portal,config);
  if ('truenas' in raw) {
    exact(raw.truenas,'endpoint secret' + (raw.truenas && Object.hasOwn(raw.truenas,'interface') ? ' interface' : ''));
    const { endpoint,secret } = raw.truenas;
    if (typeof endpoint !== 'string' || !endpoint.startsWith('wss://') ||
        new URL(endpoint).origin + '/api/current' !== endpoint) throw Error('Invalid TrueNAS endpoint');
    config.truenas = { endpoint,secret:file(secret,'/secrets/') };
    if ('interface' in raw.truenas) {
      if (!identifier(raw.truenas.interface)) throw Error('Invalid network interface');
      config.truenas.interface = raw.truenas.interface;
    }
  }
  return config;
}

// Keep the parent descriptor open until its child is pinned. Each untrusted component
// is a single basename opened with O_NOFOLLOW. Only kernel-owned procfs links are used.
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fdPath = (handle: FileHandle) => '/proc/self/fd/' + handle.fd;
class Unsafe extends Error {}
async function directory<T>(path:string, mount:string, use:(handle:FileHandle) => Promise<T>) {
  const handle = await fs.open(path,flags);
  try {
    const info = await fs.readFile('/proc/self/fdinfo/' + handle.fd,'utf8');
    if (/^mnt_id:\s*(\d+)$/m.exec(info)?.[1] !== mount) throw new Unsafe();
    return await use(handle);
  } finally { await handle.close(); }
}

async function mounts() {
  const input = await fs.open('/proc/self/mountinfo','r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await input.read(buffer,offset,buffer.length-offset,null);
      if (!bytesRead) return buffer.toString('utf8',0,offset).split('\n').map(line => line.split(' ',6));
      offset += bytesRead;
    }
    throw new Unsafe();
  } finally { await input.close(); }
}

type Budget = { remaining:number; deadline:number };
function incomplete(root:NasRoot, error:'limit'|'incomplete' = 'incomplete') {
  root.partial = true;
  if (root.error !== 'limit') root.error = error;
}
function link(root:NasRoot) {
  root.skippedLinks++;
  incomplete(root);
}

async function snapshot(repo:FileHandle, mount:string, root:NasRoot, budget:Budget) {
  try {
    const path = fdPath(repo) + '/snapshots';
    if ((await fs.lstat(path)).isSymbolicLink()) { link(root); return null; }
    return await directory(path,mount,async handle => {
      let count = 0, revision:string|null = null;
      for await (const entry of await fs.opendir(fdPath(handle))) {
        if (++count > 64 || performance.now() >= budget.deadline) {
          incomplete(root,'limit');
          return null;
        }
        if (entry.isSymbolicLink()) link(root);
        else if (entry.isDirectory() && /^[a-f0-9]{40}$/.test(entry.name)) revision = entry.name;
        else incomplete(root);
      }
      return count === 1 ? revision : null;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') incomplete(root);
    return null;
  }
}

async function scan(spec:Mount, table:string[][], budget:Budget, identities?:Map<string,string>):Promise<NasRoot> {
  const { path, source:_, dataset:__, ...labels } = spec;
  const root:NasRoot = { ...labels, total:null, free:null, repositories:[], skippedLinks:0, partial:false, error:null };
  if (performance.now() >= budget.deadline) {
    incomplete(root,'limit');
    return root;
  }
  const matches = table.filter(row => row[4] === path);
  const mount = matches[0]?.[0];
  try {
    if (!mount || matches.length !== 1 || !matches[0]?.[5]?.split(',').includes('ro')) throw new Unsafe();
    const base = await fs.open('/inventory',flags);
    try {
      await directory(fdPath(base) + '/' + root.rootId,mount,async handle => {
        if (identities) {
          const info = await handle.stat({ bigint:true });
          identities.set(root.rootId,[mount,info.dev,info.ino].join(':'));
        }
        try {
          const s = await fs.statfs(fdPath(handle),{ bigint:true });
          const total = s.blocks*s.bsize, free = s.bavail*s.bsize;
          if (free < 0n || total <= 0n || free > total || total > BigInt(Number.MAX_SAFE_INTEGER)) incomplete(root);
          else { root.total = Number(total); root.free = Number(free); }
        } catch { incomplete(root); }
        let count = 0;
        for await (const entry of await fs.opendir(fdPath(handle))) {
          if (++count > 2048 || performance.now() >= budget.deadline) {
            incomplete(root,'limit');
            break;
          }
          if (entry.isSymbolicLink()) { link(root); continue; }
          if (!entry.name.startsWith('models--')) continue;
          if (!entry.isDirectory() || !/^models--[a-zA-Z0-9_][a-zA-Z0-9._-]{0,200}$/.test(entry.name)) {
            incomplete(root);
            continue;
          }
          if (!budget.remaining) { incomplete(root,'limit'); break; }
          try {
            const revision = await directory(fdPath(handle) + '/' + entry.name,mount,
              repo => snapshot(repo,mount,root,budget));
            root.repositories.push({ repoId:nasRepoId(entry.name), revision });
            budget.remaining--;
          } catch { incomplete(root); }
        }
      });
    } finally { await base.close(); }
  } catch (error) {
    root.partial = true;
    root.error = error instanceof Unsafe || ['ELOOP','ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')
      ? 'unsafe' : 'unavailable';
    root.total = root.free = null;
    root.repositories = [];
  }
  return root;
}

export async function nasInventory(config:Config, identities?:Map<string,string>):Promise<NasReport> {
  const at = Date.now(), budget = { remaining:maxRepositories, deadline:performance.now()+5000 };
  const table = await mounts().catch(() => []);
  const roots:NasRoot[] = [];
  for (const spec of config.roots) roots.push(await scan(spec,table,budget,identities));
  const pools = [...new Set(roots.map(r => r.poolId))].map(poolId => ({ poolId,total:null,free:null }));
  return { applianceId:config.applianceId, protocol:1, version:packageVersion(), at, partial:roots.some(r => r.partial), pools, roots };
}

export function nasServer(config:Config, tls:{ ca:Buffer; cert:Buffer; key:Buffer },
  companion?:{ selected:()=>Config; status:()=>Promise<unknown> }) {
  let active:Promise<NasReport>|undefined, scope = '';
  const server = https.createServer({ ca:tls.ca, cert:tls.cert, key:tls.key, requestCert:true, rejectUnauthorized:true,
    minVersion:'TLSv1.2', handshakeTimeout:5000, headersTimeout:5000, requestTimeout:10000 }, async (req,res) => {
    res.setHeader('Cache-Control','no-store');
    res.setHeader('Connection','close');
    if (req.method !== 'GET' || (req.url !== '/v1/inventory' && !(companion && req.url === '/v1/status')) || req.headers['transfer-encoding'] ||
        (req.headers['content-length'] ?? '0') !== '0') {
      res.writeHead(404).end();
      return;
    }
    try {
      let body:string;
      if (req.url === '/v1/status') body = JSON.stringify(await companion!.status());
      else {
        const selected = companion?.selected() ?? config;
        const key = selected.roots.map(r => r.rootId).join(',');
        if (active && scope !== key) { res.writeHead(503).end(); return; }
        scope = key;
        active ??= nasInventory(selected).finally(() => { active = undefined; });
        body = JSON.stringify(await active);
      }
      res.writeHead(200,{ 'Content-Type':'application/json' }).end(body);
    } catch { res.writeHead(503).end(); }
  });
  server.on('checkContinue',(_req,res) => res.writeHead(417,{ Connection:'close' }).end());
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(12000);
  return server;
}

async function main() {
  const [, , mode, path] = process.argv;
  if (process.platform !== 'linux' || !['x64','arm64'].includes(process.arch) || process.getuid?.() === 0 ||
      process.argv.length !== 4 || (mode !== 'inventory' && mode !== 'serve')) throw Error();
  const config = parseNasConfig(JSON.parse(readFileSync(file(path,'/config/'),'utf8')));
  const extension = config.portal || config.truenas
    ? await (await import('./companion-portal.ts')).companion(config) : undefined;
  if (mode === 'inventory') {
    console.log(JSON.stringify(await nasInventory(extension?.selected() ?? config)));
    return;
  }
  const server = nasServer(config,{ ca:readFileSync(config.ca), cert:readFileSync(config.cert), key:readFileSync(config.key) },extension);
  if (config.portal && extension) {
    const portal = extension.server();
    portal.on('error', () => { console.error('Portal unavailable'); process.exit(1); });
    portal.listen(config.portal.port,config.portal.bind);
  }
  server.on('error', () => { console.error('NAS listener unavailable'); process.exit(1); });
  server.listen(config.port, config.bind);
}

if (import.meta.main) main().catch(() => { console.error('NAS startup failed'); process.exitCode = 1; });
