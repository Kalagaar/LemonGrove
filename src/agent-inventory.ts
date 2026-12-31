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

export const metrics = ['cpu','ramUsed','ramTotal','gpu','gpuUsed','gpuTotal','npu',
  'diskUsed','diskTotal','read','write','rx','tx'] as const;
export type Metrics = Record<typeof metrics[number],number|null>;
export const emptyMetrics = () => Object.fromEntries(metrics.map(k=>[k,null])) as Metrics;
export const validAgentId = (id:unknown): id is string =>
  typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

function counter(value?:string) {
  const n=Number(value);
  return value && /^\d+$/.test(value.trim()) && Number.isSafeInteger(n) ? n : null;
}
function delta(a?:number|null,b?:number|null) {
  return a!=null && b!=null && a>=b ? a-b : null;
}
function usage(used:number|null,total:number|null) {
  return used!==null && total && used<=total ? 100*used/total : null;
}
type Counters = {time:number; busy?:number|null; total?:number|null; quota?:number;
  read?:number|null; write?:number|null; rx?:number|null; tx?:number|null};

// A separate mode in the same single-file archive. No request can choose a sensor or filesystem.
type FilesystemStats = (path:string)=>Promise<{blocks:number;bfree:number;bsize:number}>;
async function filesystemUsage(path:string) {
  if (await realpath(path)!==path || !(await stat(path)).isDirectory()) throw Error();
  return statfs(path);
}
export function telemetryHandler(raw:Request, read=proc, clock=()=>performance.now(),
    filesystemStats:FilesystemStats=filesystemUsage) {
  const {machine,agentId,scope,device,interface:nic,diskPath,gpu,npu}=raw;
  const allowed=['protocol','machine','agentId','scope','device','interface','diskPath','gpu','npu',
    'ca','cert','key','bind','port'];
  if (Object.keys(raw).some(k=>!allowed.includes(k)) || raw.protocol!==2 || !validId(machine) ||
      !validAgentId(agentId) || typeof scope!=='string' || !['host','vm','container','unknown'].includes(scope) ||
      [device,nic].some(x=>x!==undefined && !validId(x)) ||
      (gpu!==undefined && (typeof gpu!=='string'|| !/^card\d{1,4}$/.test(gpu))) ||
      (npu!==undefined && (typeof npu!=='string'|| !/^accel\d{1,4}$/.test(npu))) ||
      (diskPath!==undefined && (typeof diskPath!=='string'|| !isAbsolute(diskPath)||resolve(diskPath)!==diskPath))) throw Error();
  let last:Counters|undefined, busy=false;
  async function collect() {
    const m=emptyMetrics(), now:Counters={time:clock()};
    const seconds=last ? (now.time-last.time)/1000 : 0;
    const prev=seconds>=1 && seconds<=90 ? last : undefined;
    const value=async(path:string)=>counter(await read(path));
    if (scope==='host'||scope==='vm') {
      const fields=(await read('/proc/stat')).match(/^cpu\s+([^\n]+)/)?.[1]?.trim().split(/\s+/).slice(0,8).map(counter);
      if (fields?.length===8 && fields.every(v=>v!==null)) {
        now.total=fields.reduce((a,b)=>a+b,0);
        now.busy=now.total-fields[3]!-fields[4]!;
        m.cpu=usage(delta(now.busy,prev?.busy),delta(now.total,prev?.total));
      }
      const mem=await read('/proc/meminfo');
      const total=counter(mem.match(/^MemTotal:\s+(\d+) kB/m)?.[1]);
      const free=counter(mem.match(/^MemAvailable:\s+(\d+) kB/m)?.[1]);
      if (total) {
        m.ramTotal=total*1024;
        if (free!==null && free<=total) m.ramUsed=(total-free)*1024;
      }
      if (gpu) {
        const base='/sys/class/drm/'+gpu+'/device/';
        m.gpu=await value(base+'gpu_busy_percent');
        m.gpuTotal=await value(base+'mem_info_vram_total') || null;
        const used=await value(base+'mem_info_vram_used');
        if (used!==null && m.gpuTotal && used<=m.gpuTotal) m.gpuUsed=used;
      }
      if (npu) m.npu=await value('/sys/class/accel/'+npu+'/device/npu_busy_percent');
      if (device) {
        const stat=(await read('/sys/class/block/'+device+'/stat')).trim().split(/\s+/);
        now.read=counter(stat[2]);
        now.write=counter(stat[6]);
      }
    } else if (scope==='container') {
      const base='/sys/fs/cgroup/';
      m.ramTotal=await value(base+'memory.max') || null;
      const used=await value(base+'memory.current');
      if (used!==null && m.ramTotal && used<=m.ramTotal) m.ramUsed=used;
      const [limit,period]=(await read(base+'cpu.max')).trim().split(/\s+/).map(counter);
      if (limit && period) {
        now.quota=limit/period;
        now.busy=counter((await read(base+'cpu.stat')).match(/^usage_usec (\d+)/m)?.[1]);
        if (prev?.quota===now.quota) m.cpu=usage(delta(now.busy,prev.busy),seconds*1e6*now.quota);
      }
    }
    if (scope!=='unknown' && nic) {
      const base='/sys/class/net/'+nic+'/statistics/';
      now.rx=await value(base+'rx_bytes');
      now.tx=await value(base+'tx_bytes');
    }
    if (scope!=='unknown' && typeof diskPath==='string') {
      try {
        const fs=await filesystemStats(diskPath);
        if (fs.blocks>0 && fs.bsize>0 && fs.bfree>=0 && fs.bfree<=fs.blocks) {
          m.diskTotal=fs.blocks*fs.bsize;
          m.diskUsed=(fs.blocks-fs.bfree)*fs.bsize;
        }
      } catch { /* Missing mount or unsupported filesystem. */ }
    }
    for (const k of ['read','write','rx','tx'] as const) {
      const d=delta(now[k],prev?.[k]);
      if (d!==null) m[k]=Math.round(d*(k==='rx'||k==='tx'?1:512)/seconds);
    }
    for (const k of metrics) {
      const v=m[k];
      if (v!==null && (!Number.isFinite(v)||v<0||v>(['cpu','gpu','npu'].includes(k)?100:Number.MAX_SAFE_INTEGER))) m[k]=null;
    }
    if (!last || seconds>=1 || seconds<0) last=now;
    return m;
  }
  return async (input:Request) => {
    if (busy || input.machine!==machine || input.action!=='telemetry' || Object.keys(input).length!==2) throw Error();
    busy=true;
    try {
      const at=Date.now();
      return {machine,agentId,scope,protocol:2 as const,version:agentVersion(),inventoryOnly:true,
        models:[],reads:false,moves:false,at,metrics:await collect()};
    } finally { busy=false; }
  };
}

// The standalone distribution contains this module only. No operational RPC is linked.
if (import.meta.main) {
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64' || !process.versions.node.startsWith('24.')) {
      throw Error();
    }
    const raw = JSON.parse(readFileSync(process.argv[3]!, 'utf8'));
    const handle = raw.protocol === 2 ? telemetryHandler(raw) : inventoryHandler(raw);
    if (process.argv[2] === 'inventory') {
      console.log(JSON.stringify(await handle(raw.protocol === 2 ? { machine: raw.machine, action: 'telemetry' } : { node: raw.node, action: 'inventory' })));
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
