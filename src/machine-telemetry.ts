import { emptyMetrics, type Metrics } from './agent-inventory.ts';
import type { Pair, Proof } from './agent-lifecycle.ts';
import type { Store } from './store.ts';

export const intervalMs=30000;
const hour=3600000;
type Sample=Metrics & {source:'agent';scope:string;t:number;at:number|null;error:string|null};
const latestKey=(id:string)=>'machineLatest:'+id;
const watermark=(id:string)=>'machineObserved:'+id;
export function lastObservation(store:Store,id:string) {
  return store.setting<number>(watermark(id))??0;
}
const bucket=(id:string,h:number)=>'machineSamples:'+id+':'+(h%25);

// Hourly slots bound each write, including repeated manual checks. Forgetting a pairing
// clears the slots in the same transaction as the registry change.
export function forget(id:string) {
  return Object.fromEntries([latestKey(id),watermark(id),...Array.from({length:25},(_,i)=>bucket(id,i))].map(k=>[k,null]));
}
export function latest(store:Store,id:string) {
  const sample=store.setting<Sample & {networkConfigured?:boolean}>(latestKey(id));
  return sample && sample.t>Date.now()-24*hour && sample.t<=Date.now() ? sample : null;
}
export function history(store:Store,id:string) {
  const now=Date.now(), end=Math.floor(now/hour);
  const samples:Sample[]=[];
  for(let h=end-24;h<=end;h++) {
    for(const s of store.setting<Sample[]>(bucket(id,h))??[]) {
      if(s.t>now-24*hour && s.t<=now) samples.push(s);
    }
  }
  return {intervalMs,samples:samples.slice(-2880)};
}
export function record(store:Store,id:string,pair:Pair,proof?:Proof,error:string|null=null) {
  if (!pair.agentId || !pair.scope) return {};
  const t=Date.now(), h=Math.floor(t/hour), key=bucket(id,h);
  const sample:Sample={...(proof?.metrics??emptyMetrics()),source:'agent',scope:pair.scope,t,at:proof?.at??null,error};
  const rows=(store.setting<Sample[]>(key)??[]).filter(s=>Math.floor(s.t/hour)===h && s.t<=t);
  const last=latest(store,id);
  const previousAt=last && !last.error && !error && t-last.t>=20000 && t-last.t<90000?last.t:null;
  rows.push(sample);
  return {...(proof?{[watermark(id)]:proof.at}:{}),[latestKey(id)]:{...sample,previousAt,
    ...(proof?.target==='win32-x64'?{networkConfigured:proof.networkConfigured}:{})},[key]:rows.slice(-120)};
}
