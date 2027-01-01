import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { telemetryHandler, emptyMetrics } from '../src/agent-inventory.ts';
import { Machines } from '../src/machines.ts';
import { Fleet } from '../src/collector.ts';
import { Store } from '../src/store.ts';
import { parseConfig } from '../src/config.ts';
import { standaloneNode as node, type Candidate, type Evidence } from '../src/enrollment.ts';

const machine='guest', agentId='1c810765-85d5-45a8-8462-d1dced91b45a';
const config={machine,agentId,protocol:2,scope:'vm',gpu:'card0',npu:'accel0',interface:'eth0',device:'vda'};
const input={machine,action:'telemetry'};

test('machine agent samples selected Linux counters, warming up rates and dropping resets and gaps',async()=>{
  let t=0;
  const read=async(path:string)=>{
    const files:Record<string,string>={
      '/proc/stat':'cpu '+(10+t)+' 0 0 '+(30+3*t)+' 0 0 0 0 10 10',
      '/proc/meminfo':'MemTotal: 1024 kB\nMemAvailable: 100 kB',
      '/sys/class/block/vda/stat':'0 0 '+t+' 0 0 0 '+2*t+' 0',
      '/sys/class/net/eth0/statistics/rx_bytes':String(t*5),
      '/sys/class/net/eth0/statistics/tx_bytes':String(t*10),
      '/sys/class/drm/card0/device/gpu_busy_percent':'7',
      '/sys/class/drm/card0/device/mem_info_vram_total':'8192',
      '/sys/class/drm/card0/device/mem_info_vram_used':'400',
      '/sys/class/accel/accel0/device/npu_busy_percent':'18',
    };
    return files[path]??'';
  };
  const handle=telemetryHandler(config,read,()=>t*1000);
  assert.equal((await handle(input)).metrics.cpu,null);
  t=30;
  assert.deepEqual((await handle(input)).metrics,{cpu:25,ramTotal:1048576,ramUsed:946176,
    gpu:7,gpuTotal:8192,gpuUsed:400,npu:18,rx:5,tx:10,read:512,write:1024,diskUsed:null,diskTotal:null});
  t=200;
  assert.equal((await handle(input)).metrics.tx,null);
  t=220;
  const reset=telemetryHandler(config,async path=>path.endsWith('rx_bytes')?String(500-t):'',()=>t*1000);
  await reset(input);
  t+=10;
  assert.deepEqual((await reset(input)).metrics,emptyMetrics());
  for(const patch of [{reads:true},{models:[]},{device:'../dev'},{gpu:'card1/foo'},{agentId:'bad'},{scope:'guest'}])
    assert.throws(()=>telemetryHandler({...config,...patch}));
  for(const patch of [{machine:'other'},{device:'sda'},{action:'inventory'},{action:'commit'}])
    await assert.rejects(handle({...input,...patch}));
});

test('container uses finite cgroup limits only and unknown scope touches no sensors',async()=>{
  let time=0;
  const read=async(path:string)=>{
    assert.match(path,/^\/sys\/fs\/cgroup\//);
    if(path.endsWith('cpu.stat')) return 'usage_usec '+time*1000;
    if(path.endsWith('cpu.max')) return '200000 100000';
    return path.endsWith('memory.max')?'200':'100';
  };
  const handle=telemetryHandler({...config,scope:'container',interface:undefined},read,()=>time);
  await handle(input);
  time=30000;
  assert.deepEqual((await handle(input)).metrics,{...emptyMetrics(),cpu:50,ramTotal:200,ramUsed:100});
  const unknown=telemetryHandler({...config,scope:'unknown'},async()=>assert.fail());
  assert.deepEqual((await unknown(input)).metrics,emptyMetrics());
});

const add={id:machine,action:'add',revision:0,os:'Linux',kind:'vm',name:'Guest',links:[]};
const req=(action:string,revision:number)=>({action,revision,id:machine,node});
function fixture(store:Store) {
  const fleet=new Fleet(parseConfig({servers:[]}),store);
  const proof={ok:true as const,protocol:2 as const,agentId,scope:'vm',at:Date.now(),version:'0.15.0',
    expires:Date.now()+3600000,clientFingerprint:'cc'.repeat(32),clientExpires:Date.now()+86400000,volume:'',count:0,fingerprint:'b'.repeat(64),metrics:{...emptyMetrics(),cpu:12}};
  let calls=0;
  const candidate:Candidate={node,machine,agentId,url:'',verify:async()=>{calls++;return proof;}};
  const api=new Machines(fleet,[],[candidate]);
  const run=(input:Record<string,unknown>,admin=()=>true)=>api.request(input,'session','admin',admin);
  async function pair() {
    await run(add);
    await api.poll();
    assert.equal(calls,0);
    const check=await run(req('verify',1));
    assert('ticket' in check && check.proof.ok);
    await run({...req('confirm',1),ticket:check.ticket,inventoryOnly:true,fingerprint:proof.fingerprint,clientFingerprint:proof.clientFingerprint});
  }
  async function series(revision:number) {
    const data=await run(req('telemetry',revision));
    assert('samples' in data);
    return data.samples;
  }
  return {api,run,proof,candidate,fleet,pair,series,calls:()=>calls};
}

test('service reports preserve trust, telemetry and session boundaries and clear on forget',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {run,pair,calls,series}=fixture(store);
  await pair();
  const report={schema:1,machine,agentId,distro:'debian',arch:'x64',bootId:agentId,phase:'installed',
    at:Date.now(),active:true,enabled:false,version:'0.18.0',digest:'1'.repeat(64),previous:null,staged:null};
  const action={...req('serviceReport',2),report};
  await assert.rejects(run(action,()=>false),/session/);
  await assert.rejects(run({...action,report:{...report,extra:'unknown'}}),/report/);
  const updated=await run(action);
  assert('rows' in updated && updated.rows[0]?.service?.enabled===false);
  assert.equal(updated.rows[0].pair?.version,'0.15.0');
  assert.equal(updated.rows[0].pair?.digest,undefined);
  await assert.rejects(run(action),/changed/);
  assert.equal((await series(3)).length,1);
  assert.equal(calls(),2);
  const end=await run(req('unpair',3));
  assert('rows' in end && !end.rows[0]?.service);
});

test('standalone survives reopen with no servers, records gaps, pauses, forgets and isolates administrator history',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'grove-telemetry-'));
  const file=join(dir,'history.db');
  let store=new Store(file);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  await fixture(store).pair();
  store.close();
  store=new Store(file);
  const {api,run,candidate,proof,series,calls,fleet}=fixture(store);
  assert.equal((await series(2))[0]?.cpu,12);
  await assert.rejects(run(req('telemetry',2),()=>false),/session/);
  const list=await run({action:'list'});
  assert('standalone' in list && list.standalone[machine]?.latest?.source==='agent');
  assert.equal(list.rows[0]?.pair?.agentId,agentId);
  assert.equal(fleet.nodes.length,0);
  assert.equal(store.setting('storageRegistry'),null);
  proof.at+=1000;
  await api.poll();
  assert.equal(calls(),1);
  assert.equal((await series(2)).at(-1)?.cpu,12);
  const verify=candidate.verify;
  candidate.verify=async()=>({...proof,at:proof.at+1,fingerprint:'a'.repeat(64)});
  await api.poll();
  const gap=(await series(2)).at(-1)!;
  assert.match(gap.error!,/identity/);
  assert.equal(gap.cpu,null);
  candidate.verify=async()=>{throw Error('private file');};
  await api.poll();
  assert.equal((await series(2)).at(-1)?.error,'Agent unavailable');
  candidate.verify=verify;
  await run(req('suspend',2));
  await api.poll();
  assert.equal(calls(),1);
  await run(req('resume',3));
  assert.equal((await series(4)).at(-1)?.cpu,12);
  await run({...req('revoke',4),confirmed:true});
  await api.poll();
  assert.equal(calls(),2);
  await run(req('unpair',5));
  assert.deepEqual(await series(6),[]);
  assert.equal(store.setting('machineLatest:'+machine),null);
});

test('pairing binds scope and identity, rejects stale approvals and drops in-flight results after suspension',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {api,proof,candidate,run,pair,series,fleet}=fixture(store);
  await pair();
  proof.scope='host';
  await assert.rejects(run(req('inspect',2)),/scope/);
  proof.scope='vm';
  const original=proof.agentId;
  proof.agentId='other';
  await assert.rejects(run(req('inspect',2)),/identity/);
  proof.agentId=original;
  fleet.configure(parseConfig({servers:[{id:'one',url:'http://192.0.2.1:13305'}]}).servers,30);
  const linked=fleet.nodes[0]!;
  const edit={...add,action:'edit',revision:2,links:[{node:'one',endpoint:linked.endpointId}]};
  linked.state.production='service';
  await assert.rejects(run(edit),/Production/);
  linked.state.production=null;
  await run(edit);
  const pending=Promise.withResolvers<Evidence>();
  candidate.verify=()=>pending.promise;
  const work=api.poll();
  await run(req('suspend',3));
  pending.resolve(proof);
  await work;
  assert.equal((await series(4)).at(-1)?.error,'Agent suspended');
  assert.equal(linked.modelDownloads,false);
  assert.equal(linked.modelPlacement,false);
});

test('filesystem usage is optional, scoped to a fixed local selection and reveals no directory',async()=>{
  const read=async()=>'', diskPath=join(tmpdir(),'example');
  const handle=telemetryHandler({...config,diskPath},read,()=>0,async path=>{
    assert.equal(path,diskPath);
    return {blocks:100,bfree:60,bsize:1024};
  });
  const result=await handle(input);
  assert.equal(result.metrics.diskTotal,102400);
  assert.equal(result.metrics.diskUsed,40960);
  assert(!JSON.stringify(result).includes(diskPath));
  const missing=telemetryHandler({...config,diskPath},read,()=>0,async()=>{throw Error(diskPath);});
  assert.equal((await missing(input)).metrics.diskUsed,null);
  await assert.rejects(handle({...input,diskPath}));
});

test('polling starts independently of fleet collection and stops accepting work after shutdown',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {api,candidate,proof,pair,series,fleet}=fixture(store);
  await pair();
  const pending=Promise.withResolvers<Evidence>();
  let calls=0;
  candidate.verify=()=>{calls++;return pending.promise;};
  const stop=api.start();
  try {
    assert.equal(calls,1);
    assert.equal(fleet.running,false);
  } finally { stop(); }
  pending.resolve({...proof,at:proof.at+1});
  await fleet.drain();
  assert.equal((await series(2)).length,1);
});

test('fixed history slots bound manual samples, expire old data and never replay a stale reading',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  let now=Date.now();
  t.mock.method(Date,'now',()=>now);
  const {api,run,proof,pair,series}=fixture(store);
  await pair();
  await api.poll();
  await api.poll();
  assert.match((await series(2)).at(-1)!.error!,/Repeated/);
  for(let i=0;i<122;i++) {
    proof.at=now;
    await run(req('inspect',2));
  }
  assert.equal((await series(2)).length,120);
  now+=86400001;
  assert.deepEqual(await series(2),[]);
  const list=await run({action:'list'});
  assert('standalone' in list && list.standalone[machine]?.latest===null);
});

test('restoring a snapshot preserves samples but requires explicit verified resume',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'grove-restore-'));
  const original=join(dir,'original.db'), snapshot=join(dir,'snapshot.db'), restored=join(dir,'restored.db');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=new Store(original);
  try {
    store.saveSettings({servers:[]},Date.now(),[]);
    const {pair,run}=fixture(store);
    await pair();
    const {copyDatabase}=await import('../src/backup.ts');
    await copyDatabase('backup',original,snapshot);
    await copyDatabase('restore',snapshot,restored);
    const before=await run({action:'list'});
    assert('rows' in before&&!before.rows[0]?.pair?.suspended);
  } finally {store.close();}
  const copy=new Store(restored);
  try {
    const {api,calls,run,series,proof}=fixture(copy);
    await api.poll();
    assert.equal(calls(),0);
    const after=await run({action:'list'});
    assert('rows' in after&&after.rows[0]?.pair?.suspended);
    assert.equal((await series(after.revision))[0]?.cpu,12);
    proof.at+=1000;
    await run(req('resume',after.revision));
    assert.equal(calls(),1);
    const resumed=await run({action:'list'});
    assert('rows' in resumed&&!resumed.rows[0]?.pair?.suspended);
  } finally {copy.close();}
});

test('one-shot diagnostics are admin-only, keep reviews and never change trust, history or samples',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {run,proof,series,calls,api}=fixture(store);
  await run(add);
  const input={action:'diagnose',revision:1,id:machine};
  const list=await run({action:'list'});
  assert('standalone' in list && list.standalone[machine]?.agentId===agentId);
  await assert.rejects(run(input,()=>false),/session/);
  await assert.rejects(run({...input,endpoint:'https://example.invalid'}));
  assert.equal(calls(),0);
  const data=await run(input);
  assert('checks' in data && data.checks.some(c=>c.id==='trust' && c.state==='warn'));
  await api.poll();
  assert.equal(calls(),1);
  assert.deepEqual(await run({action:'list'}),list);
  const review=await run(req('verify',1));
  assert('ticket' in review);
  await run(input);
  await run({...req('confirm',1),ticket:review.ticket,inventoryOnly:true,fingerprint:proof.fingerprint,clientFingerprint:proof.clientFingerprint});
  input.revision=2;
  const before=await run({action:'list'}), history=await run(req('history',2));
  const replay=await run(input);
  assert('checks' in replay && replay.checks.some(c=>c.id==='time' && c.state==='fail'));
  proof.at+=1000;
  const ok=await run(input);
  assert('checks' in ok && ok.checks.some(c=>c.id==='trust' && c.state==='pass'));
  assert(ok.checks.some(c=>c.id==='cpu' && c.state==='pass'));
  assert(ok.checks.some(c=>c.id==='ram' && c.state==='warn'));
  proof.version='1.0.0';
  const drift=await run(input);
  assert('checks' in drift && drift.checks.some(c=>c.id==='trust' && c.state==='fail'));
  assert(drift.checks.some(c=>c.id==='cpu' && c.state==='skip'));
  assert.deepEqual(await run({action:'list'}),before);
  assert.deepEqual(await run(req('history',2)),history);
  assert.equal((await series(2)).length,1);
  await run(req('suspend',2));
  const count=calls();
  const suspended=await run({...input,revision:3});
  assert('checks' in suspended && suspended.checks.some(c=>c.state==='fail'));
  assert.equal(calls(),count);
});

test('diagnostic failures are staged and sanitized, including concurrent authorization changes',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {run,candidate,proof}=fixture(store);
  await run(add);
  const input={action:'diagnose',revision:1,id:machine};
  for (const [reason,id] of [['Agent certificate name mismatch','tls'],['Agent unavailable','connection'],
      ['Inventory-only permissions required','grants'],['Machine telemetry protocol required','protocol'],
      ['Stale telemetry or clock skew','time'],['Agent identity mismatch','identity'],['/private-file','connection']] as const) {
    candidate.verify=async()=>({ok:false,reason});
    const result=await run(input);
    assert('checks' in result && result.checks.some(c=>c.id===id && c.state==='fail' && c.remediation));
    assert(!JSON.stringify(result).includes('private-file'));
  }
  candidate.verify=async()=>({...proof,scope:'host'});
  const mismatch=await run(input);
  assert('checks' in mismatch && mismatch.checks.some(c=>c.id==='scope' && c.state==='fail'));
  let active=true;
  candidate.verify=async()=>{active=false;return proof;};
  await assert.rejects(run(input,()=>active),/session/);
});

test('registered UUID collisions are visible offline and prevent diagnostics',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {fleet,pair,run,candidate,calls}=fixture(store);
  await pair();
  await run({...add,revision:2,id:'clone',name:'Clone'});
  const registry=new Machines(fleet,[],[{...candidate,machine:'clone'}]);
  const list=await registry.request({action:'list'},'s','admin');
  assert('standalone' in list && list.standalone.clone?.duplicate && !list.standalone.clone.eligible);
  const count=calls();
  const report=await registry.request({action:'diagnose',revision:3,id:'clone'},'s','admin');
  assert('checks' in report && report.checks.some(c=>c.id==='identity' && c.state==='fail'));
  assert.equal(calls(),count);
});

test('offline preflight samples synthetic guest counters only and respects missing container quotas',
  {skip:process.platform!=='linux'||process.arch!=='x64'},async()=>{
    const {preflight}=await import('../src/agent-inventory.ts');
    let reads=0;
    const paths=new Set<string>();
    const report=await preflight({...config,scope:'container',diskPath:'/example',
      ca:join(tmpdir(),'missing-test-ca'),cert:'unavailable',key:'unavailable'},async path=>{
      paths.add(path);
      if (path.endsWith('memory.max')) return '2048';
      if (path.endsWith('memory.current')) return '100';
      if (path.endsWith('_bytes')) return String(++reads);
      return 'max';
    });
    assert(paths.size>0 && [...paths].every(p=>p.startsWith('/sys/fs/cgroup/')||p.startsWith('/sys/class/net/')));
    const states=Object.fromEntries(report.checks.map(c=>[c.id,c.state]));
    assert.equal(states.cpu,'warn');
    assert.equal(states.ram,'pass');
    assert.equal(states.network,'pass');
    assert(!JSON.stringify(report).includes('/example'));
  });

test('diagnostic guards block protected machines, static bindings and missing enrollment before transport',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {fleet,candidate,run,calls}=fixture(store);
  const url='http://192.0.2.1:13305';
  fleet.configure(parseConfig({servers:[{id:'one',url}]}).servers,30);
  const instance=fleet.nodes[0]!;
  await run({...add,links:[{node:'one',endpoint:instance.endpointId}]});
  const input={action:'diagnose',revision:1,id:machine};
  for(const registry of [new Machines(fleet),new Machines(fleet,[{node:'one',url,repositories:[]}],[candidate])]) {
    const report=await registry.request(input,'session','admin');
    assert('checks' in report && report.checks[0]?.state==='fail');
  }
  instance.state.production='service';
  const report=await run(input);
  assert('checks' in report && report.checks[0]?.state==='fail');
  assert.equal(calls(),0);
});

test('optional accelerator checks distinguish missing configuration and unreadable devices offline',
  {skip:process.platform!=='linux'||process.arch!=='x64'},async()=>{
    const {preflight}=await import('../src/agent-inventory.ts');
    for (const selected of ['gpu','npu']) {
      const report=await preflight({...config,gpu:undefined,npu:undefined,[selected]:selected==='gpu'?'card0':'accel0',
        ca:join(tmpdir(),'missing-test-ca'),cert:'unavailable',key:'unavailable'},async()=> '');
      const other=report.checks.find(c=>c.id===(selected==='gpu'?'npu':'gpu'))!;
      assert.equal(other.state,'skip');
      assert.equal(other.note,'optional');
      assert.match(other.observed,/not configured/i);
      assert.equal(report.checks.find(c=>c.id===selected)?.state,'warn');
      assert.equal(report.checks.find(c=>c.id==='cpu')?.state,'warn');
    }
  });

test('protocol 2 one-shot checks distinguish rate warm-up, persistent gaps and valid zero readings',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {run,proof,calls}=fixture(store);
  await run(add);
  const diagnose=async()=>{
    const result=await run({action:'diagnose',revision:1,id:machine});
    assert('checks' in result);
    return Object.fromEntries(result.checks.map(c=>[c.id,c]));
  };
  Object.assign(proof.metrics,emptyMetrics(),{diskUsed:10,diskTotal:100,ramUsed:5,ramTotal:10});
  const first=await diagnose();
  assert.equal(first.cpu?.note,'waiting');
  assert.equal(first.network?.note,'waiting');
  assert.equal(first.disk?.state,'pass');
  assert.equal(first.gpu?.note,'optional');
  assert.equal(first.npu?.state,'skip');
  assert.doesNotMatch(JSON.stringify(first.gpu),/driver|absent|not configured/i);
  assert.equal(calls(),1);
  proof.at+=300;
  assert.equal((await diagnose()).cpu?.note,'waiting');
  proof.at+=800;
  const second=await diagnose();
  assert.equal(second.cpu?.state,'warn');
  assert.equal(second.network?.state,'warn');
  assert.equal(second.gpu?.note,'optional');
  proof.at+=1200;
  Object.assign(proof.metrics,{cpu:0,rx:0,tx:0,gpu:0,npu:0});
  const third=await diagnose();
  for(const id of ['cpu','network','gpu','npu']) assert.equal(third[id]?.state,'pass');
  assert.equal(store.setting('machineLatest:'+machine),null);
  assert.equal(calls(),4);
});

test('protocol 2 pairs only after both independent fingerprints match the fresh review',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {run,proof}=fixture(store);
  await run(add);
  for(const clientFingerprint of [undefined,'dd'.repeat(32)]){
    const review=await run(req('verify',1));
    assert('ticket' in review);
    await assert.rejects(run({...req('confirm',1),ticket:review.ticket,inventoryOnly:true,
      fingerprint:proof.fingerprint,clientFingerprint}),/independent/);
    const list=await run({action:'list'});
    assert('rows' in list&&!list.rows[0]?.pair);
  }
});

test('renewal after an expired approved identity preserves history until explicit resume',async t=>{
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const {run,pair,proof,series}=fixture(store);
  await pair();
  const original=Date.now;
  const after=original()+3700000;
  t.mock.method(Date,'now',()=>after);
  proof.at=after;
  proof.expires=after+3600000;
  proof.fingerprint='ef'.repeat(32);
  const review=await run(req('review',2));
  assert('ticket' in review);
  const result=await run({...req('approve',2),ticket:review.ticket,inventoryOnly:true,fingerprint:proof.fingerprint});
  assert('rows' in result&&result.rows[0]?.pair?.suspended);
  assert.equal((await series(3)).length,1);
  const resumed=await run(req('resume',3));
  assert('rows' in resumed&&!resumed.rows[0]?.pair?.suspended);
});
