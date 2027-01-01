import { check, sensorChecks, type Check, type Metrics } from './agent-inventory.ts';
import { change, type Pair } from './agent-lifecycle.ts';
import type { Evidence } from './enrollment.ts';

const stages={
  enrollment:['Eligible machine enrollment','Check machine registration, enrollment configuration and lifecycle restrictions.'],
  identity:['Unique matching machine and agent IDs','Check the machine ID and UUID. Provision clones separately.'],
  connection:['Reachable HTTPS service','Check agent service, configured address, DNS and firewall.'],
  tls:['Authenticated mutual TLS','Check certificate names, dates, trust and both key pairs. Restart after rotation.'],
  protocol:['Protocol 2 telemetry','Check the installed agent version and protocol 2 configuration.'],
  grants:['Read-only telemetry','Remove operational permissions and unsupported fields.'],
  time:['Fresh agent timestamp','Synchronize both clocks and retry with a new sample.'],
  scope:['Scope matching machine type','Check the registered machine type and the agent namespace.'],
  trust:['Approved identity and version','Review the certificate and version independently before approval.'],
} as const;
type Stage=keyof typeof stages;
const failures=new Map<string,Stage>([
  ['Agent certificate name mismatch','tls'],['Agent certificate expired or not yet valid','tls'],
  ['Client certificate expired or not yet valid','tls'],['Agent TLS authentication failed','tls'],
  ['Machine telemetry protocol required','protocol'],['Invalid agent inventory','protocol'],
  ['Agent inventory too large','protocol'],['Agent identity mismatch','identity'],
  ['Stale telemetry or clock skew','time'],['Inventory-only permissions required','grants'],
  ['Agent verification timed out','connection'],['Agent unavailable','connection'],
  ['Agent refused telemetry. Check protocol and machine ID','protocol'],
  ['Invalid telemetry scope','scope'],
]);

export function diagnostics(reason:string|null,duplicate:boolean,windows:boolean,result?:Evidence,context?:{
  pair?:Pair;agentId:string;scope:string;last:number;baseline?:number;blocked:boolean;reused:boolean;
}) {
  const values=new Map<Stage,Check>();
  function set(id:Stage,state:Check['state'],observed:string) {
    const [expected,help]=stages[id];
    values.set(id,check(id,state,observed,expected,state==='pass'?'':help));
  }
  function report(metrics?:Metrics,waiting=false) {
    const checks=(Object.keys(stages) as Stage[]).map(id=>values.get(id)??check(id,'skip','Not checked',stages[id][0]));
    const sensors=sensorChecks(metrics,undefined,waiting)
      .filter(c=>!windows || (c.id!=='gpu' && c.id!=='npu')).map((c):Check=>{
      if (!windows || !metrics || c.state==='pass') return c;
      if (c.id==='network' && result?.ok && !result.networkConfigured)
        return {...check('network','skip','Optional adapter not configured','Optional network rates'),note:'optional'};
      if (c.id==='network' && !waiting)
        return check('network','warn','No reading','Selected network rates','Check the selected adapter with local preflight.');
      if (c.id==='disk') return check('disk','warn','No reading','Fixed volume capacity','Check the local fixed drive.');
      if (c.id==='cpu' && !waiting) return check('cpu','warn','No reading','CPU utilization','Check the Windows CPU counters.');
      return c;
    });
    return {checkedAt:Date.now(),checks:[...checks,...sensors]};
  }
  if (duplicate) set('identity','fail','UUID already paired to another machine');
  if (reason) {
    set('enrollment','fail',reason);
    return report();
  }
  set('enrollment','pass','Configured');
  if (!result?.ok || !context) {
    const message=result && !result.ok?result.reason:'';
    const stage=failures.get(message);
    if (stage && stage!=='tls' && stage!=='connection') {
      set('connection','pass','Agent responded');
      set('tls','pass','Authenticated');
    }
    set(stage??'connection','fail',stage?message:'Agent unavailable');
    return report();
  }
  const {pair,agentId,scope,last,blocked,reused}=context;
  const now=Date.now();
  set('connection','pass','Agent responded');
  if (Math.min(result.expires,result.clientExpires??Infinity)<=now) {
    set('tls','fail','Expired certificate');
    return report();
  }
  set('tls','pass','Authenticated');
  if (result.protocol!==2 || !result.metrics) {
    set('protocol','fail','Missing machine telemetry');
    return report();
  }
  if (windows!==(result.target==='win32-x64')) {
    set('protocol','fail','Agent platform mismatch');
    return report();
  }
  set('protocol','pass','Protocol 2');
  set('grants','pass','Read-only');
  if (result.agentId!==agentId || reused) {
    set('identity','fail',reused?'Certificate already paired':'Agent identity mismatch');
    return report();
  }
  set('identity','pass','Matched');
  const stale=result.at<now-90000 || result.at>now+30000 || result.at<=last;
  set('time',stale?'fail':'pass',stale?(result.at<=last?'Repeated or older timestamp':'Stale telemetry or clock skew'):'Fresh');
  const mismatch=(result.scope!==scope && result.scope!=='unknown') || (pair && pair.scope!==result.scope);
  set('scope',mismatch?'fail':result.scope==='unknown'?'warn':'pass',mismatch?'Scope mismatch':result.scope);
  const drift=pair && change(pair,result)!=='unchanged';
  set('trust',blocked||drift?'fail':pair?'pass':'warn',blocked?'Certificate blocked':drift?'Approved pins changed':
    pair?'Approved pins matched':'Pending independent verification');
  if (stale || mismatch || blocked || drift || result.scope==='unknown') return report();
  const elapsed=result.at-Math.max(last,context.baseline??0);
  const m=result.metrics;
  const noRates=[m.cpu,m.read,m.write,m.rx,m.tx].every(value=>value===null);
  return report(m,noRates && (elapsed<1000 || elapsed>90000));
}
