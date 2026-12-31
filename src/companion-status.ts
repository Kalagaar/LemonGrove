export interface NasStatus {
  protocol:1; applianceId:string; at:number; name:string; hostname:string|null; version:string|null;
  uptime:number|null; cores:number|null; primary:string;
  metrics:null|{ at:number; cpu:number|null; ramTotal:number|null; ramAvailable:number|null; arc:number|null;
    hit:number|null; temperature:number|null; read:number|null; write:number|null; readOps:number|null;
    writeOps:number|null; rx:number|null; tx:number|null };
  pools:{poolId:string; health:'online'|'degraded'|'faulted'|'unknown'; total:number|null; free:number|null}[];
  datasets:{datasetId:string;poolId:string;used:number|null;available:number|null;quota:number|null}[];
}

import { safeSource, type Config, type TrueNas } from './nas-companion.ts';
import { readFileSync } from 'node:fs';

type Row = Record<string,unknown>;
type Metrics = NonNullable<NasStatus['metrics']>;
type Protocol = 'NFS'|'SMB';
export type Observation = {
  at:number; permissions:Record<string,boolean>; shares:Map<string,{ protocols:Protocol[]; locked:boolean }>;
  system:Row; pools:Row[]; datasets:Row[]; metrics:Metrics|null;
};
export function emptyObservation():Observation {
  return { at:Date.now(),permissions:{},shares:new Map(),system:{},pools:[],datasets:[],metrics:null };
}

function row(v:unknown):Row {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Row : {};
}
function number(v:unknown, max = Number.MAX_SAFE_INTEGER) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? v : null;
}
function bytes(v:unknown) {
  const value = row(v).parsed ?? row(v).rawvalue ?? v;
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(n) ? number(n) : null;
}

function telemetry(fields:Row, label?:string):Metrics|null {
  const cpu = row(fields.cpu), all = row(cpu.cpu), memory = row(fields.memory);
  const disks = row(fields.disks), zfs = row(fields.zfs);
  // Adding bridges, VLANs and ports double-counts traffic.
  const interfaces = row(fields.interfaces), keys = Object.keys(interfaces);
  const selected = label ?? (keys.length === 1 ? keys[0] : undefined);
  const network = selected && Object.hasOwn(interfaces,selected) ? row(interfaces[selected]) : {};
  const values = {
    cpu:number(all.usage ?? cpu.usage,100),ramTotal:bytes(memory.physical_memory_total ?? memory.total),
    ramAvailable:bytes(memory.physical_memory_available ?? memory.available),arc:bytes(memory.arc_size ?? zfs.arc_size),
    hit:number(zfs.demand_data_hit_percentage,100),temperature:number(all.temp ?? all.temperature,150),
    read:number(disks.read_bytes),write:number(disks.write_bytes),readOps:number(disks.read_ops),
    writeOps:number(disks.write_ops),rx:number(network.received_bytes_rate),tx:number(network.sent_bytes_rate)
  };
  if (values.ramAvailable !== null && values.ramTotal !== null && values.ramAvailable > values.ramTotal) values.ramAvailable = null;
  return Object.values(values).some(v => v !== null) ? { at:Date.now(),...values } : null;
}

export function asStatus(config:Config, name:string, primary:string, obs:Observation):NasStatus {
  const { hostname,version,uptime_seconds,cores } = obs.system;
  const pools = new Map<string,NasStatus['pools'][number]>(), datasets = new Map<string,NasStatus['datasets'][number]>();
  for (const { poolId,datasetId,dataset } of config.roots) {
    const pool = dataset ? obs.pools.find(p => p.name === dataset.split('/')[0]) : undefined;
    const data = dataset ? obs.datasets.find(d => d.id === dataset) : undefined;
    const health = pool?.status === 'ONLINE' ? 'online' : pool?.status === 'DEGRADED' ? 'degraded'
      : pool?.status === 'FAULTED' ? 'faulted' : 'unknown';
    const total = bytes(pool?.size), free = bytes(pool?.free);
    if (!pools.has(poolId) || pool) pools.set(poolId,{ poolId,health,total,free:free !== null && total !== null && free > total ? null : free });
    if (!datasets.has(datasetId) || data) datasets.set(datasetId,{ datasetId,poolId,
      used:bytes(data?.used),available:bytes(data?.available),quota:bytes(data?.quota) || null });
  }
  return { protocol:1,applianceId:config.applianceId,at:obs.at,name,primary,
    hostname:typeof hostname === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(hostname) ? hostname : null,
    version:typeof version === 'string' && /^[ -~]{1,64}$/.test(version) ? version : null,
    uptime:number(uptime_seconds),cores:bytes(cores) || null,metrics:obs.metrics,pools:[...pools.values()],datasets:[...datasets.values()] };
}

// One bounded JSON-RPC session per sample. No generic RPC bridge or caller-provided methods.
export function observe(api:TrueNas, secret:string, roots:Config['roots'] = []):Promise<Observation> {
  const out = emptyObservation();
  return new Promise(resolve => {
    const socket = new WebSocket(api.endpoint);
    const pending = new Map<number,(value:unknown)=>void>();
    let serial = 0, closed = false, messages = 0, size = 0, subscribed = false, ready = false;
    const timeout = setTimeout(finish,6000);
    function finish() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      for (const done of pending.values()) done(undefined);
      pending.clear();
      socket.close();
      resolve(out);
    }
    function call(method:string, params:unknown[]) {
      return new Promise<unknown>(done => {
        if (closed) { done(undefined); return; }
        const id = ++serial;
        pending.set(id,done);
        socket.send(JSON.stringify({ jsonrpc:'2.0',id,method,params }));
      });
    }
    socket.onerror = socket.onclose = finish;
    socket.onmessage = event => {
      if (closed) return;
      try {
        if (typeof event.data !== 'string' || ++messages > 32 || (size += event.data.length) > 2097152) return finish();
        const msg = JSON.parse(event.data);
        if (msg.jsonrpc !== '2.0') return;
        if (msg.method === 'collection_update' && msg.params?.collection === 'reporting.realtime' && subscribed) {
          out.metrics = telemetry(row(msg.params.fields),api.interface);
          if (ready) finish();
        } else if (pending.has(msg.id)) {
          pending.get(msg.id)!(msg.error ? undefined : msg.result);
          pending.delete(msg.id);
        }
      } catch { finish(); }
    };
    socket.onopen = () => { void (async () => {
      const auth = await call('auth.login_with_api_key',[secret]);
      if (closed) return;
      out.permissions.login = auth === true;
      if (!out.permissions.login) return finish();
      // A non-recursive, unfiltered query returns only pool roots. Include parents for lock checks.
      const datasets = new Set(roots.flatMap(r => r.dataset ? [r.dataset] : []));
      for (const id of [...datasets]) {
        let parent = id;
        while (parent.includes('/')) {
          parent = parent.slice(0,parent.lastIndexOf('/'));
          datasets.add(parent);
        }
      }
      const queries = [
        ['nfs','sharing.nfs.query',['path','locked','enabled']],
        ['smb','sharing.smb.query',['path','locked','enabled']],
        ['pools','pool.query',['name','status','size','free']],
        ['datasets','pool.dataset.query',['id','locked','used','available','quota']]
      ] as const;
      await Promise.all([
        call('system.info',[]).then(async value => {
          if (closed) return;
          const info = row(value);
          const [network,release] = await Promise.all([
            info.hostname ? undefined : call('network.configuration.config',[]),
            info.version ? undefined : call('system.version',[])
          ]);
          if (closed) return;
          const hostname = info.hostname ?? row(network).hostname, version = info.version ?? release;
          out.permissions.identity = typeof hostname === 'string' && typeof version === 'string';
          out.system = { hostname,version,uptime_seconds:info.uptime_seconds,cores:info.cores };
        }),
        ...queries.map(async ([key,method,select]) => {
          if (key === 'datasets' && !datasets.size) return;
          const filters = key === 'datasets' ? [['id','in',[...datasets].slice(0,256)]] : [];
          const options = key === 'datasets' ? { extra:{ flat:true,retrieve_children:false } } : {};
          const result = await call(method,[filters,{ limit:257,select,...options }]);
          if (closed) return;
          out.permissions[key] = Array.isArray(result) && result.length <= 256;
          if (!Array.isArray(result)) return;
          const items = result.slice(0,256).map(row);
          if (key === 'datasets') {
            out.datasets = items.filter(d => typeof d.id === 'string' && datasets.has(d.id));
            out.permissions.datasets &&= new Set(out.datasets.map(d => d.id)).size === datasets.size;
            return;
          }
          if (key === 'pools') { out.pools = items; return; }
          for (const item of items) {
            if (!safeSource(item.path) || item.enabled === false) continue;
            const share = out.shares.get(item.path) ?? { protocols:[] as Protocol[],locked:false };
            const protocol = key === 'nfs' ? 'NFS' : 'SMB';
            if (!share.protocols.includes(protocol)) share.protocols.push(protocol);
            share.locked ||= item.locked === true;
            out.shares.set(item.path,share);
          }
        }),
        (async () => {
          subscribed = true;
          const result = await call('core.subscribe',['reporting.realtime']);
          if (!closed) out.permissions.reporting = typeof result === 'string' || typeof result === 'number';
        })()
      ]);
      ready = true;
      if (!out.permissions.reporting || out.metrics) finish();
    })().catch(finish); };
  });
}

export function sampler(api?:TrueNas, roots:Config['roots'] = []) {
  if (!api) return async () => emptyObservation();
  const raw = readFileSync(api.secret,'utf8').trim();
  if (!raw || raw.length > 4096 || /\s/.test(raw) || process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error('Invalid API configuration');
  let active:Promise<Observation>|undefined, last:Observation|undefined;
  return async (force = false) => {
    if (!force && last && Date.now()-last.at >= 0 && Date.now()-last.at < 15000) return last;
    if (force && active) await active;
    active ??= observe(api,raw,roots).catch(emptyObservation).finally(() => { active = undefined; });
    return last = await active;
  };
}
