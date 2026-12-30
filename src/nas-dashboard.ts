import { createHash, randomUUID } from 'node:crypto';
import type { Fleet } from './collector.ts';
import { type Binding, inspectAgent } from './agent-client.ts';
import { timely } from './intelligence.ts';
import { nasFresh, type NasProvider, type NasRoot } from './nas-client.ts';
import type { NasStatus } from './companion-status.ts';
import { readRegistry, saveRegistry } from './planning.ts';
import { Refused } from './settings.ts';

const minute = 60_000, day = minute*1440;
type Sample = NonNullable<NasStatus['metrics']>;
type Recordings = { samples: Sample[]; alerts:string[]; events:{at:number;alerts:string[]}[] };
type Policy = { threshold:number; enabled:boolean; revision:number };
type Input = Record<string,unknown>;
type Guard = () => boolean;
const allowed = (ok:unknown):void => { if (!ok) throw new Refused('NAS evidence or access changed. Check again'); };
const current = (t:number, now:number) => t >= now-2*minute && t <= now+30000;
function issues(s:NasStatus|null, policy:Policy, now:number) {
  if (!policy.enabled) return [];
  if (!s) return ['Host status unavailable'];
  const alerts:string[] = [];
  if (!current(s.at,now)) return ['Host status expired'];
  if (!s.metrics || !current(s.metrics.at,now)) alerts.push('Host metrics unavailable or delayed');
  for (const pool of s.pools) {
    if (pool.health === 'degraded' || pool.health === 'faulted') alerts.push(pool.poolId+' · '+pool.health);
    if (pool.total && pool.free !== null && pool.free/pool.total*100 < policy.threshold) {
      alerts.push(pool.poolId+' · free space below '+policy.threshold+'%');
    }
  }
  return alerts;
}

// Keep one observed sample per five-minute bucket. A failed poll never invents a zero.
function update(previous:Recordings, status:NasStatus|null, policy:Policy, now:number):Recordings {
  const alerts = issues(status,policy,now);
  const events = JSON.stringify(previous.alerts) === JSON.stringify(alerts) ? previous.events :
    [{at:now, alerts}, ...previous.events].slice(0,50);
  const samples = previous.samples.filter(m => m.at >= now-day && m.at <= now+30000);
  const m = status?.metrics, last = samples.at(-1);
  if (m && current(status.at,now) && current(m.at,now) && (!last || m.at > last.at)) {
    if (last && Math.floor(last.at/300000) === Math.floor(m.at/300000)) samples.pop();
    samples.push(m);
  }
  return { samples:samples.slice(-289), alerts, events };
}

type Approval = {
  session:string; id:string; from:string; to:string; reverse:boolean; revision:number;
  expires:number; digest:string;
};
function digest(data:unknown) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}
function evidence(r:NasRoot) {
  return [r.rootId,r.poolId,r.datasetId,[...r.protocols].sort(),
    r.repositories.map(x=>x.repoId+':'+x.revision).sort()];
}

export class NasDashboard {
  private fleet:Fleet;
  private providers:NasProvider[];
  private bindings:Binding[];
  private latest = new Map<string,{ at:number; status:NasStatus|null }>();
  private pending = new Map<string,Approval>();
  private reverse?:Approval;
  private polling?:Promise<void>;
  private closed = false;
  private reviewing = false;

  constructor(fleet:Fleet, providers:NasProvider[], bindings:Binding[] = []) {
    this.fleet=fleet;
    this.providers=providers;
    this.bindings=bindings;
  }

  private policy(id:string):Policy {
    return this.fleet.store.setting<Policy>('nasPolicy.'+id) ?? { threshold:15, enabled:true, revision:0 };
  }
  private read(id:string):Recordings {
    return this.fleet.store.setting<Recordings>('nasSamples.'+id) ?? {samples:[],alerts:[],events:[]};
  }
  private async collect() {
    await Promise.all(this.providers.map(async p => {
      if (!p.status) return;
      const status = await p.status().catch(()=>null);
      if (this.closed || this.fleet.stopping) return;
      const at = Date.now(), id=p.applianceId;
      this.latest.set(id,{at,status});
      const previous=this.read(id), next=update(previous,status,this.policy(id),at);
      if (JSON.stringify(previous)!==JSON.stringify(next)) this.fleet.store.saveSettings({['nasSamples.'+id]:next},at,[]);
    }));
  }
  poll() {
    return this.polling ??= this.collect().finally(()=>{ this.polling=undefined; });
  }
  start() {
    if (!this.providers.some(p=>p.status)) return ()=>{};
    const run=()=>void this.poll().catch(()=>console.warn('NAS reporting sample could not be stored'));
    run();
    const timer=setInterval(run,minute).unref();
    return ()=>{ this.closed=true; clearInterval(timer); };
  }

  private view(p:NasProvider|undefined,session:string) {
    const now=Date.now(), configured=this.providers.map(p=>p.applianceId);
    if (!p) return { configured, device:null };
    const id=p.applianceId, latest=this.latest.get(id);
    const status=latest?.status && current(latest.status.at,now) ? latest.status : null;
    const history=this.read(id), policy=this.policy(id);
    const registry=readRegistry(this.fleet);
    const undo=this.reverse;
    return { configured, device:{
      id, now, portal:p.portal, enabled:!!p.status, at:latest?.at ?? null, status,
      metricsLive:!!status?.metrics && current(status.metrics.at,now),
      samples:history.samples.filter(m=>m.at>=now-day && m.at<=now+30000),
      events:history.events, policy, alerts:p.status ? issues(status,policy,now) : [],
      revision:registry.revision,
      mappings:registry.rows.filter(r=>r.mode!=='local').map(({pool,root,node,mode,protocol})=>({pool,root,node,mode,protocol})),
      undo:undo?.session===session && undo.id===id && undo.revision===registry.revision && undo.expires>now
        ? {from:undo.from,to:undo.to} : null
    }};
  }

  async request(input:Input, session:string, who:string, authorized:Guard) {
    allowed(authorized() && !this.closed);
    const {action,id}=input, fields=Object.keys(input).length;
    const p=id===undefined ? this.providers[0] : this.providers.find(x=>x.applianceId===id);
    if (action==='show' && fields===(id===undefined?1:2) && (p||id===undefined)) return this.view(p,session);
    if (!p?.status || id!==p.applianceId) throw new Refused('Select a reporting NAS');
    if (action==='policy' && fields===5 && typeof input.enabled==='boolean' && typeof input.threshold==='number'
        && Number.isInteger(input.threshold) && input.threshold>=1 && input.threshold<=99) {
      const prior=this.policy(id);
      allowed(prior.revision===input.revision);
      const policy={threshold:input.threshold, enabled:input.enabled, revision:prior.revision+1};
      const now=Date.now(), next=update(this.read(id),this.latest.get(id)?.status ?? null,policy,now);
      this.fleet.store.saveSettings({['nasPolicy.'+id]:policy,['nasSamples.'+id]:next},now,
        ['NAS alerts · '+id+' · '+(policy.enabled?policy.threshold+'%':'off')],who);
      return this.view(p,session);
    }
    if (this.reviewing) throw new Refused('A NAS mapping review is in progress');
    const revision=readRegistry(this.fleet).revision;
    const commit=action==='apply' && fields===3 && typeof input.token==='string';
    const prior=commit ? this.pending.get(String(input.token)) : action==='undo' && fields===3 ? this.reverse : undefined;
    if (prior) {
      allowed(prior.session===session && prior.id===id && prior.revision===revision && prior.expires>Date.now());
      if (commit) this.pending.delete(String(input.token));
    } else if (action!=='preview' || fields!==4 || typeof input.from!=='string') {
      throw new Refused('Invalid or expired mapping review');
    }
    allowed(commit || input.revision===revision);
    this.reviewing=true;
    try {
      const from=prior?.from ?? String(input.from);
      const status=await p.status().catch(()=>null);
      if (!status || !authorized()) throw new Refused('Check the NAS connection and access');
      const to=prior?.to ?? status.primary;
      const reverse=prior?.reverse ?? false;
      allowed(from!==to && status.primary===(reverse?from:to));
      const reports=await Promise.all(this.providers.map(x=>x.fetch().catch(()=>null)));
      const report=reports.find(r=>r?.applianceId===id);
      const old=report?.roots.find(r=>r.rootId===from), next=report?.roots.find(r=>r.rootId===to);
      if (!old || !next || old.poolId!==next.poolId) throw new Refused('Both roots must be on the same pool. Review Storage manually');
      const pool=next.poolId;
      for (const root of [from,to]) allowed(reports.flatMap(r=>r?.roots??[]).filter(r=>r.poolId===pool && r.rootId===root).length===1);
      const registry=readRegistry(this.fleet);
      const rows=registry.rows.filter(r=>r.pool===pool && r.root===from && r.mode!=='local');
      allowed(!this.closed && authorized() && registry.revision===revision && rows.length>0);
      const nodes=rows.map(r=>this.fleet.nodes.find(n=>n.state.id===r.node && n.endpointId===r.endpoint));
      const agents=await Promise.all(rows.map(async (r,i)=>{
        const n=nodes[i];
        const call=n && this.bindings.find(b=>b.node===r.node && n.matches(b.url))?.call;
        if (!n?.fresh || !call || !next.protocols.some(v=>v===r.protocol) || !old.protocols.some(v=>v===r.protocol)
          || registry.rows.filter(m=>m.node===r.node && m.mode!=='local').length!==1) return null;
        return inspectAgent(call,r.node).catch(()=>null);
      }));
      const at=Date.now();
      allowed(!this.closed && authorized() && readRegistry(this.fleet).revision===revision && current(status.at,at) && reports.every(r=>r && !r.partial && nasFresh(r,at)));
      allowed(agents.every((a,i)=>a && a.volume===pool && a.kind!=='unknown' && !a.truncated && timely(a,at)
        && (a.kind==='direct')===(rows[i]!.mode==='direct') && nodes[i]?.fresh && !nodes[i]?.retired && this.fleet.nodes.includes(nodes[i]!)));
      const hash=digest([id,revision,rows,evidence(old),evidence(next)]);
      if (!commit) {
        const token=randomUUID();
        for (const [k,v] of this.pending) if (at>=v.expires || v.session===session) this.pending.delete(k);
        if (this.pending.size>=64) throw new Refused('Too many pending reviews');
        this.pending.set(token,{session,id,from,to,reverse,revision,expires:at+minute,digest:hash});
        return {token,revision,from,to,pool,dataset:next.datasetId,previous:old.repositories.length,
          count:next.repositories.length,nodes:rows.map(r=>({node:r.node,mode:r.mode,protocol:r.protocol,path:r.path}))};
      }
      allowed(prior?.digest===hash && prior.expires>at);
      const result=saveRegistry(this.fleet,{revision,rows:registry.rows.map(r=>rows.includes(r)?{...r,root:to}:r)},who);
      this.reverse=reverse ? undefined : {session,id,from:to,to:from,reverse:true,revision:result.revision,expires:at+10*minute,digest:''};
      return this.view(p,session);
    } finally { this.reviewing=false; }
  }
}
