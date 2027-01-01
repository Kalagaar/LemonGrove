import type { Candidate, Evidence } from './enrollment.ts';
import type { AgentPackage } from './agent-package.ts';
import { Refused } from './settings.ts';
import type { Store } from './store.ts';

export type Proof = Extract<Evidence,{ok:true}>;
export type Pair = {
  agentId?:string; scope?:string;
  node:string; fingerprint:string; version:string; pairedAt:number;
  clientFingerprint?:string; expires?:number; clientExpires?:number; checkedAt?:number;
  previous?:string; previousDigest?:string; suspended?:boolean; digest?:string; source?:'signed'|'operator'; digestAt?:number;
};
type Input = Record<string,unknown>;
export type Decision = 'server'|'client'|'update'|'rollback'|'unchanged';
type Entry = { t:number; who:string; action:string; result:string; reason:string; from:string; to:string };
type Observation = { checked:number; version?:string; expires?:number; error?:string; accepted:boolean };

export function metadata(pkg: AgentPackage) {
  const {filename,version,sha256,size,target,protocol,signed}=pkg;
  return {filename,version,sha256,size,target,protocol,signed,detached:pkg.detached};
}

export function evidenceMatches(a: Proof, b: Proof) {
  return a.target===b.target && a.networkConfigured===b.networkConfigured && a.agentId===b.agentId && a.protocol===b.protocol && a.fingerprint===b.fingerprint && a.version===b.version && a.scope===b.scope &&
    a.volume===b.volume && a.clientFingerprint===b.clientFingerprint && a.expires===b.expires &&
    a.clientExpires===b.clientExpires && a.caExpires===b.caExpires;
}

export function change(pair: Pair, p: Proof): Decision {
  // A review can replace at most one pin. A changed certificate never approves new code.
  if (pair.fingerprint!==p.fingerprint) return 'server';
  if (pair.clientFingerprint!==p.clientFingerprint) return 'client';
  if (pair.version===p.version) return 'unchanged';
  const compare=(v:string)=>v.split('.').reduce((n,x)=>n*100000+Number(x),0);
  return compare(p.version)>compare(pair.version)?'update':'rollback';
}

export function checkProof(p: Proof, now=Date.now()) {
  if (p.at<now-300000 || p.at>now+30000 || Math.min(p.expires,p.clientExpires??Infinity)<=now)
    throw new Refused('Stale inventory or expired certificate');
}

export function matchDigest(pair:Pair, pkg:AgentPackage) {
  const digest=pkg.version===pair.previous?pair.previousDigest:pkg.version===pair.version?pair.digest:undefined;
  if (digest && pkg.sha256!==digest) throw new Refused('Archive digest differs from the original approval');
}

export function matchesFingerprint(input:unknown,expected:string|undefined) {
  if(typeof input!=='string'||!expected||!/^[a-f0-9]{64}$/.test(expected))return false;
  const value=input.trim();
  return /^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(value)&&
    value.replaceAll(':','').toLowerCase()===expected;
}

export function approve(pair: Pair, proof: Proof, input: Input, packages: AgentPackage[]) {
  const kind=change(pair,proof);
  if (kind==='unchanged') throw new Refused('No change to approve');
  if (kind==='server'||kind==='client') {
    const expected=kind==='server'?proof.fingerprint:proof.clientFingerprint;
    if (!expected || !matchesFingerprint(input.fingerprint,expected)) throw new Refused('Confirm the exact fingerprint from an independent source');
    if (kind==='server') { pair.fingerprint=expected; pair.expires=proof.expires; }
    else { pair.clientFingerprint=expected; pair.clientExpires=proof.clientExpires; }
  } else {
    const pkg=packages.find(p=>p.version===proof.version);
    if (!pkg || input.digest!==pkg.sha256 || input.verified!==true ||
        (kind==='update' ? pkg!==packages[0] : pkg!==packages[1] || input.rollback!==true || pair.previous!==pkg.version))
      throw new Refused('A matching verified package and explicit approval are required');
    matchDigest(pair,pkg);
    if (kind==='rollback' && !pair.previousDigest && input.historical!==true)
      throw new Refused('Confirm the historical archive independently before its first approval');
    pair.previousDigest=kind==='update'?pair.digest:undefined;
    pair.previous=kind==='update'?pair.version:undefined;
    pair.version=proof.version;
    pair.digest=pkg.sha256;
    pair.source=pkg.detached?'signed':'operator';
    pair.digestAt=Date.now();
  }
  return kind;
}

export class AgentLog {
  #store: Store;
  constructor(store: Store) { this.#store=store; }
  entries(id:string) { return this.#store.setting<Entry[]>('agentHistory:'+id)??[]; }
  blocked(fp:string) { return this.#store.setting<'pending'|'revoked'>('agentBlock:'+fp); }
  status(id:string, pair:Pair, candidate?:Candidate) {
    return {observation:this.#store.setting<Observation>('agentCheck:'+id),blocked:this.blocked(pair.fingerprint),
      tls:candidate?.tls, configured:!!candidate};
  }
  event(id:string, who:string, action:string, result:string, from='', to='', reason='') {
    const entry:Entry={t:Date.now(),who,action,result,from,to,reason};
    return {['agentHistory:'+id]:[entry,...this.entries(id).slice(0,99)]};
  }
  observe(id:string, proof?:Proof, accepted=false, error?:string) {
    const prior=this.#store.setting<Observation>('agentCheck:'+id);
    const check:Observation={checked:proof||error?Date.now():prior?.checked??0,
      version:proof?.version??prior?.version,expires:proof?.expires??prior?.expires,accepted,error};
    return {['agentCheck:'+id]:check};
  }
  write(values:Record<string,unknown>) { this.#store.saveSettings(values,Date.now(),[]); }
}
