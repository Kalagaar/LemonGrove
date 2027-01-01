import { diagnostics } from './agent-diagnostics.ts';
import { randomUUID } from 'node:crypto';
import type { Fleet, NodeCollector } from './collector.ts';
import { inspectAgent, type Binding } from './agent-client.ts';
import { confirmDigest, readReport, type ServiceReport } from './service-report.ts';
import type { AgentPackage } from './agent-package.ts';
import { AgentLog, matchesFingerprint, approve, change, checkProof, evidenceMatches, matchDigest, metadata, type Proof, type Pair } from './agent-lifecycle.ts';
import { forget, history, intervalMs, lastObservation, latest, record } from './machine-telemetry.ts';
import { standaloneNode, type Candidate } from './enrollment.ts';
import { timely } from './intelligence.ts';
import { Refused } from './settings.ts';

type Input = Record<string, unknown>;
type Link = { node: string; endpoint: string };
type Machine = {
  id: string; name: string; kind: string; os: string; parent: string;
  links: Link[]; pair?: Pair; service?: ServiceReport;
};
type Registry = { revision: number; rows: Machine[] };
type Review = { pairing:boolean; id: string; machine: string; revision: number; node: string; proof: Proof; until: number };
const key = 'machineRegistry';

function text(value: unknown, pattern: RegExp, field: string) {
  if (typeof value !== 'string' || value !== value.trim() || !pattern.test(value)) throw new Refused('Check ' + field);
  return value;
}
function requireRow(rows: Machine[], id: unknown) {
  const row = rows.find(m => m.id === id);
  if (!row) throw new Refused('Select a registered machine');
  return row;
}
function machineScope(row:Machine) {
  return row.kind==='bare-metal'?'host':row.kind==='vm'?'vm':'container';
}
function current(n: NodeCollector, link: Link) {
  return !n.retired && n.state.id === link.node && n.endpointId === link.endpoint;
}
function validate(fleet: Fleet, rows: Machine[], input: Input): Machine {
  const id = text(input.id,/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/,'the machine ID');
  const name = text(input.name,/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,63}$/u,'the machine name');
  const os = text(input.os,/^(Linux|Windows|Other)$/,'the operating system');
  const kind = text(input.kind,/^(bare-metal|lxc|container|vm)$/,'the machine type');
  const parent = input.parent ?? '';
  if (typeof parent !== 'string') throw new Refused('Check the parent host');
  if (parent && (parent === id || kind === 'bare-metal' || requireRow(rows,parent).kind !== 'bare-metal')) {
    throw new Refused('Select a different physical host');
  }
  if (kind === 'lxc' && os !== 'Linux') throw new Refused('LXC requires Linux');
  if (rows.some(m => m.id !== id && m.name.toLowerCase() === name.toLowerCase())) throw new Refused('Duplicate machine name');
  if (kind !== 'bare-metal' && rows.some(m => m.parent === id)) throw new Refused('Detach this host’s guests first');
  if (!Array.isArray(input.links) || input.links.length > 100) throw new Refused('Invalid instance list');
  const used = new Set(rows.filter(r => r.id !== id).flatMap(r => r.links.map(l => l.node)));
  const endpoints = new Set(rows.filter(r => r.id !== id).flatMap(r => r.links.map(l => l.endpoint)));
  const links = input.links.map((item: Link) => {
    if (!item || !fleet.nodes.some(n => current(n,item))) throw new Refused('Instance changed. Refresh machines');
    if (used.has(item.node) || endpoints.has(item.endpoint)) throw new Refused('Instance or endpoint already linked');
    used.add(item.node);
    endpoints.add(item.endpoint);
    return { node: item.node, endpoint: item.endpoint };
  });
  return { id,name,os,kind,parent,links };
}

// This registry grants no model operations. Static bindings stay entirely outside the pairing lifecycle.
export class Machines {
  #fleet: Fleet;
  #log: AgentLog;
  #packages: AgentPackage[];
  #windows: AgentPackage[];
  #static: Binding[];
  #candidates: Candidate[];
  #reviews = new Map<string, Review>();
  #busy = new Set<string>();
  // A diagnostic is never stored as telemetry. Remember only the last comparable
  // check per configured candidate to distinguish a retry from the first reading.
  #baselines=new WeakMap<Candidate,{fingerprint:string;scope:string;at:number}>();

  constructor(fleet: Fleet, bindings: Binding[] = [], candidates: Candidate[] = [], packages: AgentPackage[] = []) {
    this.#fleet = fleet;
    this.#log = new AgentLog(fleet.store);
    this.#packages = packages.filter(p=>p.target==='linux-x64');
    this.#windows = packages.filter(p=>p.target==='win32-x64' && p.protocol===2 && p.detached);
    this.#static = bindings;
    this.#candidates = candidates;
  }

  #read(): Registry { return this.#fleet.store.setting<Registry>(key) ?? {revision:0, rows:[]}; }

  // Admin-only display hints. Do not copy registry identities into the public fleet stream.
  linkedTypes() {
    const nodes = new Map(this.#fleet.nodes.map(n => [n.state.id,n]));
    const types: Record<string,string> = Object.create(null);
    for (const row of this.#read().rows) for (const link of row.links) {
      const node = nodes.get(link.node);
      if (node && current(node,link)) types[link.node] = row.kind;
    }
    return types;
  }

  #standalone(row: Machine,rows:Machine[]) {
    const pair=row.pair, candidate=this.#candidates.find(c=>c.node===standaloneNode && c.machine===row.id);
    const agentId=candidate?.agentId??null;
    const duplicate=!!agentId && rows.some(r=>r.id!==row.id && r.pair?.agentId===agentId);
    let reason:string|null=null;
    try {
      this.#target(row,standaloneNode);
      if (duplicate) reason='Agent identity already paired';
      else if (pair?.suspended) reason='Agent suspended';
      else if (pair && this.#log.blocked(pair.fingerprint)) reason='Certificate revocation recorded';
    } catch (e) { reason=e instanceof Refused?e.message:'Agent unavailable'; }
    const sample=pair?.node===standaloneNode?latest(this.#fleet.store,row.id):null;
    return {configured:!!candidate,agentId,duplicate,eligible:!reason,reason,latest:sample,
      ...(row.os==='Windows'?{networkConfigured:sample?.networkConfigured??null}:{})};
  }

  start() {
    let running=false, stopped=false;
    const tick=()=>{
      if (!running && !stopped && !this.#fleet.stopping) {
        running=true;
        this.#fleet.track(this.poll(()=>!stopped).finally(()=>{running=false;}));
      }
    };
    const timer=setInterval(tick,intervalMs);
    tick();
    return ()=>{stopped=true; clearInterval(timer);};
  }

  async poll(active=()=>true) {
    const {revision,rows}=this.#read();
    const queue=rows.filter(row=>row.pair?.node===standaloneNode && this.#standalone(row,rows).eligible);
    const authorized=()=>active() && !this.#fleet.stopping;
    const worker=async()=>{
      while (queue.length && authorized()) {
        const {id}=queue.shift()!;
        try {
          await this.#request({action:'inspect',node:standaloneNode,id,revision},'','system',authorized,true);
        } catch (e) {
          if (!(e instanceof Refused)) console.error('Machine telemetry check failed');
        }
      }
    };
    await Promise.all(Array.from({length:Math.min(queue.length,8)},worker));
  }

  #snapshot() {
    const {revision,rows} = this.#read();
    const instances = this.#fleet.nodes.map(n => {
      const node = n.state.id;
      const binding = this.#static.find(b => b.node === node || n.matches(b.url));
      const candidate = this.#candidates.find(c => c.node === node && n.matches(c.url));
      return { node, endpoint:n.endpointId, name:n.state.name, kind:n.state.machine, online:n.fresh,
        production:!!n.state.production, reserved:!!binding,
        legacy:!!binding?.call && binding.node===node && n.matches(binding.url), candidate:binding ? null : candidate?.machine ?? null };
    });
    const changes = this.#fleet.store.changes(200).filter(c => c.what.startsWith('Machine registry ')).slice(0,30);
    const status=Object.fromEntries(rows.filter(r=>r.pair).map(r=>{
      let target: Candidate|undefined;
      try {target=this.#target(r,r.pair!.node).candidate;} catch { /* detached or protected */ }
      return [r.id,this.#log.status(r.id,r.pair!,target)];
    }));
    const standalone=Object.fromEntries(rows.map(row=>[row.id,this.#standalone(row,rows)]));
    return {revision,rows,instances,changes,status,standalone,packages:this.#packages.map(metadata),windowsPackages:this.#windows.map(metadata)};
  }

  #save(state: Registry, what: string, who: string, extra:Record<string,unknown>={}) {
    if (state.rows.length > 100 || Buffer.byteLength(JSON.stringify(state.rows)) > 120000) throw new Refused('Machine registry full');
    state.revision++;
    this.#fleet.store.saveSettings({[key]:state,...extra},Date.now(),[`Machine registry ${state.revision} · ${what}`],who);
    this.#reviews.clear();
    return this.#snapshot();
  }

  #protect(row: Machine) {
    for (const link of row.links) {
      const n=this.#fleet.nodes.find(n=>current(n,link));
      if (this.#static.some(b=>b.node===link.node || n?.matches(b.url)))
        throw new Refused('Existing bindings are managed outside this registry');
      if (n?.state.production) throw new Refused('Production instance protected');
    }
  }

  #packageTarget(row:Machine,node:unknown) {
    this.#protect(row);
    if (row.os==='Windows' && ['vm','bare-metal'].includes(row.kind) && node===standaloneNode && (!row.pair || row.pair.node===node)) return;
    if (row.os!=='Linux' || (row.pair && row.pair.node!==node)) throw new Refused('Select a Linux agent');
    if (node===standaloneNode) return;
    const link=row.links.find(l=>l.node===node);
    const n=link && this.#fleet.nodes.find(n=>current(n,link));
    if (!n)
      throw new Refused('Select an eligible instance');
  }

  #target(row: Machine, node: unknown) {
    if (node===standaloneNode) {
      this.#protect(row);
      if (row.os==='Windows') {
        if (!['vm','bare-metal'].includes(row.kind)) throw new Refused('Select a Windows host or VM');
      } else if (row.os!=='Linux') throw new Refused('Machine agent requires Linux or Windows');
      if (row.pair && row.pair.node!==node) throw new Refused('Existing instance agent paired');
      const candidate=this.#candidates.find(c=>c.node===node && c.machine===row.id);
      if (!candidate?.agentId) throw new Refused('Configure the machine agent and restart the console');
      if (row.pair && candidate.agentId!==row.pair.agentId) throw new Refused('Configured agent identity changed');
      return {candidate,n:undefined};
    }
    if (row.os==='Windows' && (!row.pair || row.pair.node!==node))
      throw new Refused('Use the standalone Windows machine agent');
    const link = row.links.find(l => l.node === node);
    const n = link && this.#fleet.nodes.find(n => current(n,link));
    if (!n) throw new Refused('Refresh the linked instance');
    this.#protect(row);
    const candidate = this.#candidates.find(c => c.node === node && n.matches(c.url) && c.machine === row.id);
    if (!candidate) throw new Refused('No matching enrollment configuration. Check machine ID and server address');
    return {candidate,n};
  }

  async #exclusive<T>(node: string, run: () => Promise<T>) {
    if (this.#busy.has(node)) throw new Refused('A check is already running');
    this.#busy.add(node);
    try { return await run(); }
    finally { this.#busy.delete(node); }
  }

  async #legacy(input: Input) {
    const n = this.#fleet.nodes.find(n => n.state.id === input.node && n.endpointId === input.endpoint);
    const call = n && this.#static.find(b => b.node === input.node && n.matches(b.url))?.call;
    if (!n || !call) throw new Refused('No matching static agent');
    return this.#exclusive(n.state.id, async () => {
      const report = await inspectAgent(call,n.state.id).catch(() => null);
      if (!this.#fleet.nodes.includes(n) || n.retired || input.endpoint !== n.endpointId) throw new Refused('Instance changed');
      if (!report) throw new Refused('Inventory unavailable');
      if (!timely(report) || report.truncated || report.kind === 'unknown') throw new Refused('Stale or incomplete inventory');
      return {at:report.at, scope:report.memory.scope, volume:report.volume, count:report.entries.length};
    });
  }

  async request(input: Input, session: string, who: string, authorized = () => true) {
    return this.#request(input,session,who,authorized,false);
  }

  async #request(input:Input,session:string,who:string,authorized:()=>boolean,poll:boolean) {
    if (!authorized()) throw new Refused('Administrator session ended');
    if (input.action === 'list') return this.#snapshot();
    if (input.action === 'legacy') {
      const inventory=await this.#legacy(input);
      if (!authorized()) throw new Refused('Administrator session ended');
      return inventory;
    }
    const state = this.#read();
    if (input.revision !== state.revision) throw new Refused('Machine registry changed. Refresh machines');
    if (input.action === 'add' || input.action === 'edit') {
      const record = validate(this.#fleet,state.rows,input);
      const existing = state.rows.find(m => m.id === record.id);
      if (input.action === 'edit') {
        if (!existing || (existing.pair && (existing.pair.node!==standaloneNode ||
            existing.kind!==record.kind || existing.os!==record.os))) throw new Refused('Select an unpaired machine to edit');
        if (existing.pair) { this.#protect(existing); this.#protect(record); }
        Object.assign(existing,record);
      } else {
        if (existing) throw new Refused('Machine ID already registered');
        state.rows.push(record);
      }
      return this.#save(state,`${input.action} ${record.id}`,who);
    }
    const row = requireRow(state.rows,input.id);
    const action=input.action, pair=row.pair, log=this.#log;
    const store=this.#fleet.store;
    const windows=row.os==='Windows';
    const catalog=windows?this.#windows:this.#packages;
    if (action==='diagnose') {
      if (Object.keys(input).some(k=>!['action','id','revision'].includes(k))) throw new Refused('Invalid diagnostic request');
      const status=this.#standalone(row,state.rows);
      if (status.reason) return diagnostics(status.reason,status.duplicate,windows);
      const {candidate}=this.#target(row,standaloneNode);
      return this.#exclusive(standaloneNode+':'+row.id,async()=>{
        const result=await candidate.verify().catch(()=>({ok:false as const,reason:'Agent unavailable'}));
        if (!authorized() || this.#fleet.stopping || this.#read().revision!==state.revision ||
            this.#standalone(row,state.rows).reason) throw new Refused('Machine or session changed. Check again');
        const previous=this.#baselines.get(candidate);
        const baseline=result.ok && previous?.fingerprint===result.fingerprint && previous.scope===result.scope?
          previous.at:undefined;
        const report=diagnostics(null,false,windows,result,{
          baseline,
          pair,agentId:candidate.agentId!,scope:machineScope(row),last:lastObservation(store,row.id),
          blocked:result.ok && !!log.blocked(result.fingerprint),
          reused:result.ok && state.rows.some(r=>r!==row && r.pair?.fingerprint===result.fingerprint),
        });
        if (result.ok && result.scope!=='unknown' && !report.checks.some(c=>c.state==='fail') &&
            (baseline===undefined || result.at-baseline>=1000)) {
          this.#baselines.set(candidate,{fingerprint:result.fingerprint,scope:result.scope,at:result.at});
        }
        return report;
      });
    }
    if (action==='telemetry') return pair?.node===standaloneNode ? history(store,row.id) : {intervalMs,samples:[]};
    if (action==='history') return {events:log.entries(row.id)};
    if (action==='remove') {
      if (pair || state.rows.some(m => m.parent === row.id)) throw new Refused('Detach agent or guests first');
      state.rows = state.rows.filter(m => m !== row);
      return this.#save(state,'remove '+row.id,who);
    }
    const reason=input.reason===undefined?'':text(input.reason,/^[^\x00-\x1f\x7f]{0,160}$/u,'the reason');
    const before=pair?.version??'';
    const save=(label:string,result:string,version:string,values:Record<string,unknown>={})=>
      this.#save(state,label+' '+row.id,who,{...log.event(row.id,who,label,result,before,version,reason),...values});
    if (action==='serviceReport') {
      if (!pair?.agentId || pair.node!==standaloneNode || row.os!=='Linux') throw new Refused('Select a paired Linux machine');
      this.#protect(row);
      row.service=readReport(input.report,row.id,pair.agentId,row.service);
      return save('local service report',row.service.phase,pair.version);
    }
    if (action==='unpair' && pair) {
      delete row.service;
      delete row.pair;
      return save('forget pairing','removed','',{['agentCheck:'+row.id]:null,...(pair.node===standaloneNode?forget(row.id):{})});
    }
    if (action==='package') {
      this.#packageTarget(row,input.node);
      if (windows?input.target!=='win32-x64':input.target!==undefined && input.target!=='linux-x64')
        throw new Refused('Check the package platform');
      const pkg=catalog.find(p=>p.version===input.version);
      if (!pkg || input.digest!==pkg.sha256 || (pkg!==catalog[0] &&
          (!pair || ![pair.previous,pair.version].includes(pkg.version)))) throw new Refused('Check the selected package');
      if (pair) matchDigest(pair,pkg);
      log.write(log.event(row.id,who,'package','served',before,pkg.version));
      return pkg;
    }
    if (pair && pair.node===input.node) {
      if (action==='suspend' && !pair.suspended) {
        pair.suspended=true;
        return save('suspend','paused',before,{...log.observe(row.id),...record(store,row.id,pair,undefined,'Agent suspended')});
      }
      if (action==='revoke'||action==='revoked') {
        const previous=log.blocked(pair.fingerprint);
        if (input.confirmed!==true || (action==='revoke'?!!previous:previous!=='pending'))
          throw new Refused('Check the external revocation status');
        const status=action==='revoke'?'pending':'revoked';
        return save('revocation',status,before,{['agentBlock:'+pair.fingerprint]:status,...log.observe(row.id),...record(store,row.id,pair,undefined,'Certificate revocation recorded')});
      }
    }
    const pairing=action==='verify'||action==='confirm';
    if (!pairing && action!=='inspect' && action!=='review' && action!=='approve' && action!=='reject' && action!=='resume')
      throw new Refused('Invalid machine action');
    if (pairing ? pair : !pair || pair.node!==input.node) throw new Refused('Check pairing status');
    if (pair?.suspended && action!=='resume') throw new Refused('Agent suspended. Verify to resume');
    if (action==='resume' && !pair?.suspended) throw new Refused('Agent is not suspended');
    if (pair && action==='inspect' && log.blocked(pair.fingerprint)) throw new Refused('Certificate revocation recorded');
    const {candidate,n}=this.#target(row,input.node);
    const review=this.#reviews.get(session);
    const deciding=action==='confirm'||action==='approve'||action==='reject';
    if (!poll) this.#reviews.delete(session);
    if (deciding && (!review || review.pairing!==pairing || input.ticket!==review.id || review.node!==input.node ||
        review.machine!==row.id || review.revision!==state.revision || review.until<=Date.now() ||
        (action!=='reject' && input.inventoryOnly!==true))) throw new Refused('Verify again and confirm inventory only');
    if (action==='reject' && review) {
      return save('reject change','rejected',review.proof.version,log.observe(row.id,review.proof));
    }
    const current=()=>authorized() && this.#read().revision===state.revision && this.#target(row,input.node).n===n;
    const standalone=candidate.node===standaloneNode;
    return this.#exclusive(standalone?standaloneNode+':'+row.id:candidate.node,async()=>{
      let proof: Proof|undefined;
      try {
        const result=await candidate.verify().catch(()=>({ok:false as const,reason:'Agent unavailable'}));
        if (!current()) throw new Refused('Machine or session changed. Verify again');
        if (!result.ok) throw new Refused(result.reason);
        checkProof(result);
        if (standalone) {
          if (windows!==(result.target==='win32-x64')) throw new Refused('Agent platform mismatch');
          if (windows && pairing && !catalog.some(p=>p.version===result.version))
            throw new Refused('Matching signed Windows package required');
          const scope=machineScope(row);
          if (result.protocol!==2 || !result.metrics || !result.agentId || result.agentId!==candidate.agentId ||
              (pair && pair.agentId!==result.agentId) || state.rows.some(r=>r!==row && r.pair?.agentId===result.agentId))
            throw new Refused('Agent identity mismatch');
          if ((result.scope!==scope && result.scope!=='unknown') || (pair && pair.scope!==result.scope))
            throw new Refused('Agent scope mismatch');
          if (result.at<Date.now()-90000) throw new Refused('Stale telemetry');
          if ((poll || windows && pair) && result.at<=lastObservation(store,row.id)) throw new Refused('Repeated telemetry timestamp');
        } else if (result.protocol===2 || result.agentId) throw new Refused('Unexpected machine agent');
        proof=result;
        const observed=()=>({...log.observe(row.id,result,true),
          ...(row.pair?record(store,row.id,row.pair,result):{})});
        const blocked=log.blocked(proof.fingerprint);
        if (blocked) throw new Refused(blocked==='pending'?'Certificate revocation pending':'Certificate revoked');
        if (state.rows.some(r=>r!==row && r.pair?.fingerprint===result.fingerprint))
          throw new Refused('Certificate already paired to another machine');
        const kind=pair?change(pair,proof):undefined;
        if (action==='inspect'||action==='resume') {
          if (kind!=='unchanged') {
            if (action==='resume' && pair) {
              // Explicit resume allows review requests, never inventory under a changed identity.
              pair.suspended=false;
              return save('resume','review required',proof.version,log.observe(row.id,proof));
            }
            throw new Refused('Paired identity changed. Review the change before collecting inventory');
          }
          if (action==='resume' && pair) {
            pair.suspended=false;
            return save('resume','verified',proof.version,observed());
          }
          log.write({...observed(),...(poll?{}:log.event(row.id,who,action,'verified',before,proof.version))});
          return proof;
        }
        if (action==='verify'||action==='review') {
          const until=Math.min(Date.now()+120000,proof.expires,proof.clientExpires??Infinity,proof.at+(standalone&&!windows?90000:300000));
          const ticket=randomUUID();
          for (const [k,v] of this.#reviews) if (v.until<=Date.now()) this.#reviews.delete(k);
          if (pair) log.write({...log.observe(row.id,proof,kind==='unchanged'),
            ...log.event(row.id,who,action,kind!,before,proof.version)});
          this.#reviews.set(session,{id:ticket,machine:row.id,revision:state.revision,node:candidate.node,proof,until,pairing});
          if (pair) {
            const {fingerprint,clientFingerprint,version,expires,clientExpires,caExpires}=proof;
            return {ticket,until,kind,proof:{ok:true as const,fingerprint,clientFingerprint,version,expires,clientExpires,caExpires,
              ...(standalone?{protocol:proof.protocol,...(windows?{target:proof.target}:{}),agentId:proof.agentId,scope:proof.scope}:{})}};
          }
          return {ticket,until,proof};
        }
        if (!review || review.until<=Date.now() || (windows && standalone && proof.at<=review.proof.at) || !evidenceMatches(review.proof,proof))
          throw new Refused('Evidence changed. Verify again');
        if (pair) {
          if (kind==='update'||kind==='rollback') this.#packageTarget(row,candidate.node);
          const expired=standalone && Math.min(pair.expires??Infinity,pair.clientExpires??Infinity)<=Date.now();
          const label=approve(pair,proof,input,catalog);
          if(expired && (label==='server'||label==='client')) {
            pair.suspended=true;
            return save('approve '+label,'resume required',pair.version,log.observe(row.id,proof,false));
          }
          const accepted=change(pair,proof)==='unchanged';
          if (accepted) pair.checkedAt=Date.now();
          return save('approve '+label,accepted?'verified':'review required',pair.version,accepted?observed():log.observe(row.id,proof,false));
        }
        if (standalone && (!matchesFingerprint(input.fingerprint,proof.fingerprint) ||
            !matchesFingerprint(input.clientFingerprint,proof.clientFingerprint)))
          throw new Refused('Confirm both certificate fingerprints from independent sources');
        const archive=standalone && (windows || input.packageDigest!==undefined) ?
          confirmDigest(input.packageDigest,proof.version,catalog) : {};
        row.pair={...archive,...(standalone?{agentId:proof.agentId,scope:proof.scope}:{}),node:candidate.node,fingerprint:proof.fingerprint,version:proof.version,pairedAt:Date.now(),
          expires:proof.expires,clientExpires:proof.clientExpires,clientFingerprint:proof.clientFingerprint,checkedAt:Date.now()};
        return save('pair','inventory only',proof.version,observed());
      } catch (error) {
        if (error instanceof Refused && authorized() && this.#read().revision===state.revision) {
          log.write({...(poll?{}:log.event(row.id,who,String(action),'blocked',before,proof?.version,error.message)),
            ...(pair && action==='inspect'?record(store,row.id,pair,undefined,error.message):{}),
            ...(pair?log.observe(row.id,proof,false,error.message):{})});
        }
        throw error;
      }
    });
  }
}
