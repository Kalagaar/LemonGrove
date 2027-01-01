import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { agentPackage } from '../src/agent-package.ts';
import { Machines } from '../src/machines.ts';
import { Store } from '../src/store.ts';
import type { Candidate, Evidence } from '../src/enrollment.ts';
import type { Binding, Call } from '../src/agent-client.ts';

function fixture(t: TestContext, bindings: Binding[] = [], packages: ReturnType<typeof agentPackage>[] = []) {
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const servers = ['one','two'].map((id,i)=>({id,url:'http://192.0.2.1:'+(13305+i)}));
  const fleet = new Fleet(parseConfig({servers}),store);
  const links = fleet.nodes.map(n=>({node:n.state.id,endpoint:n.endpointId}));
  const row = {action:'add',revision:0,id:'studio',name:'Studio',kind:'bare-metal',os:'Linux',links};
  const proof = {ok:true as const, fingerprint:'a'.repeat(64),version:'0.10.0',expires:Date.now()+300000,
    scope:'host',volume:'shared',at:Date.now(),count:3,memoryTotal:64000};
  const candidate: Candidate = {node:'one',machine:row.id,url:servers[0]!.url,verify:async()=>proof};
  const api = new Machines(fleet,bindings,[candidate],packages);
  const request = (input: Record<string,unknown>, session='s', admin=()=>true) => api.request(input,session,'admin',admin);
  const base = {id:row.id,node:'one',revision:1};
  const verify = {...base,action:'verify'};
  async function confirmation() {
    const result = await request(verify);
    assert('ticket' in result && result.proof.ok);
    return {...base,action:'confirm',ticket:result.ticket,inventoryOnly:true};
  }
  return {api,request,store,fleet,row,base,verify,confirmation,candidate,proof};
}

test('machine identity groups two instances without changing service or storage settings',async t=>{
  const {request,store,fleet,row}=fixture(t);
  const snap=await request(row);
  assert('rows' in snap && snap.rows.length===1 && snap.rows[0]!.links.length===2);
  assert(!JSON.stringify(snap).includes('192.0.2.'));
  await assert.rejects(request(row),/Refresh/);
  await assert.rejects(request({...row,revision:1,id:'other',name:'Different'}),/already linked/);
  await assert.rejects(request({...row,revision:1,action:'edit',links:[{node:'one',endpoint:'old'}]}),/changed/);
  await request({...row,revision:1,id:'guest',name:'Guest',kind:'vm',parent:row.id,links:[]});
  await assert.rejects(request({action:'remove',id:row.id,revision:2}),/guests/);
  assert.equal(store.setting('servers'),null);
  assert.equal(store.setting('storageRegistry'),null);
  assert(fleet.nodes.every(n=>!n.modelDownloads&&!n.modelPlacement&&!n.backendCommands));
  assert.equal(store.changes(10).length,2);
});
test('registration rejects ambiguous metadata and never accepts a pairing from input',async t=>{
  const {request,row}=fixture(t);
  for(const patch of [{id:'../bad'},{name:'<tag>'},{links:[null]},{links:[row.links[0],row.links[0]]},{parent:'missing'},{kind:'lxc',os:'Windows'}]){
    await assert.rejects(request({...row,...patch}));
  }
  const snap=await request({...row,pair:{node:'one'},grants:true});
  assert('rows' in snap && !snap.rows[0]?.pair);
});
test('pairing is reviewed, session-bound, pinned, persisted and removable without model grants',async t=>{
  const {request,row,base,confirmation,candidate,store,fleet,proof}=fixture(t);
  await request(row);
  const input=await confirmation();
  await assert.rejects(request(input,'other'),/Verify again/);
  await assert.rejects(request({...input,inventoryOnly:false}),/Verify again/);
  await assert.rejects(request(input),/Verify again/);
  const original=await confirmation();
  await request(original);
  await assert.rejects(request(original),/Refresh/);
  const inspect={...base,action:'inspect',revision:2};
  const restored=new Machines(fleet,[],[candidate]);
  assert.deepEqual(await restored.request(inspect,'s','admin'),proof);
  await assert.rejects(request({...inspect,node:'two'}),/pairing status/);
  candidate.verify=async()=>({...proof,fingerprint:'b'.repeat(64)});
  await assert.rejects(request(inspect),/identity changed/);
  await assert.rejects(request({...row,action:'edit',revision:2}),/unpaired/);
  const snap=await request({...base,action:'unpair',revision:2});
  assert('rows' in snap && !snap.rows[0]?.pair);
  assert(!JSON.stringify(store.changes(10)).includes(proof.fingerprint));
  assert.equal(store.setting('servers'),null);
});
test('confirmation rechecks changed evidence and fails closed on revoked admin sessions',async t=>{
  const {request,row,confirmation,candidate,proof,verify,store}=fixture(t);
  await request(row);
  for (const change of [{scope:'unknown'},{volume:'new'},{version:'1.0.0'},{fingerprint:'c'.repeat(64)}]){
    candidate.verify=async()=>proof;
    const input=await confirmation();
    candidate.verify=async()=>({...proof,...change});
    await assert.rejects(request(input),/Evidence changed/);
  }
  candidate.verify=async()=>proof;
  const input=await confirmation();
  let active=true;
  candidate.verify=async()=>{active=false;return proof;};
  await assert.rejects(request(input,'s',()=>active),/session changed/);
  candidate.verify=async()=>({ok:false,reason:'Stale agent inventory'});
  await assert.rejects(request(verify),/Stale/);
  assert.equal(store.changes(10).length,1);
});
test('concurrent verification and registry edits cannot race a confirmation',async t=>{
  const {request,row,confirmation,candidate,proof,store,verify}=fixture(t);
  await request(row);
  const input=await confirmation();
  const wait=Promise.withResolvers<Evidence>();
  candidate.verify=()=>wait.promise;
  const pending=request(input);
  await assert.rejects(request(verify,'other'),/already running/);
  await request({...row,action:'edit',revision:1,name:'Renamed'});
  wait.resolve(proof);
  await assert.rejects(pending,/changed/);
  assert.equal(store.changes(10).length,2);
});
test('an expired review cannot be used and a certificate cannot identify two machines',async t=>{
  const {request,row,store,fleet,candidate,confirmation,proof}=fixture(t);
  const initial=Date.now();
  t.mock.method(Date,'now',()=>initial);
  await request({...row,links:[row.links[0]]});
  const input=await confirmation();
  t.mock.method(Date,'now',()=>initial+121000);
  await assert.rejects(request(input),/Verify again/);
  await request(await confirmation());
  await request({...row,id:'second',name:'Second',revision:2,links:[row.links[1]]});
  const api=new Machines(fleet,[],[candidate,{node:'two',url:'http://192.0.2.1:13306',machine:'second',verify:async()=>proof}]);
  await assert.rejects(api.request({id:'second',action:'verify',node:'two',revision:3},'s','admin'),/already paired/);
  assert.equal(store.changes(10).length,3);
});
test('production, wrong endpoint and changed agent identity prevent verification',async t=>{
  const {request,row,candidate,fleet,verify}=fixture(t);
  await request(row);
  candidate.machine='another';
  await assert.rejects(request(verify),/matching/);
  candidate.machine=row.id;
  const original=candidate.url;
  candidate.url='http://192.0.2.2:13305';
  await assert.rejects(request(verify),/matching/);
  candidate.url=original;
  fleet.nodes[0]!.state.production='service';
  await assert.rejects(request(verify),/Production/);
});
test('existing bindings stay separate and can only be asked for inventory',async t=>{
  const seen:string[]=[];
  const call=(async(action:string)=>{
    seen.push(action);
    return {node:'one',kind:'direct',memory:{scope:'container'},volume:'pool',at:Date.now(),shared:{total:20,free:5},
      truncated:false,local:null,models:[],entries:[],moves:false,reads:false};
  }) as Call;
  const {request,row,verify}=fixture(t,[{node:'one',url:'http://192.0.2.1:13305',repositories:[],call}]);
  await request(row);
  await assert.rejects(request(verify),/Existing bindings/);
  const evidence=await request({...row.links[0],action:'legacy'});
  assert('scope' in evidence && evidence.scope==='container');
  assert.deepEqual(seen,['inventory']);
});

async function paired(t: TestContext, packages: ReturnType<typeof agentPackage>[] = []) {
  const x=fixture(t,[],packages);
  await x.request(x.row);
  await x.request(await x.confirmation());
  const run=(action:string,extra:Record<string,unknown>={},session='s')=>
    x.request({...x.base,revision:2,action,...extra},session);
  async function review(revision=2) {
    const reply=await run('review',{revision});
    assert('ticket' in reply);
    return {ticket:reply.ticket,inventoryOnly:true,revision};
  }
  return {...x,run,review};
}

test('suspension survives restart and only a fresh verified resume enables inspection',async t=>{
  const {run,fleet,candidate,proof,base}=await paired(t);
  await run('suspend');
  let calls=0;
  candidate.verify=async()=>{calls++;return proof;};
  const api=new Machines(fleet,[],[candidate]);
  await assert.rejects(api.request({...base,revision:3,action:'inspect'},'s','admin'),/suspended/i);
  await assert.rejects(run('review',{revision:3}),/suspended/i);
  assert.equal(calls,0);
  candidate.verify=async()=>({ok:false,reason:'Stale inventory'});
  await assert.rejects(run('resume',{revision:3}),/Stale/);
  candidate.verify=async()=>proof;
  await run('resume',{revision:3});
  assert.deepEqual(await run('inspect',{revision:4}),proof);
});

test('server renewal requires exact independent fingerprint, same session and stable evidence',async t=>{
  const {run,review,candidate,proof}=await paired(t);
  const fingerprint='b'.repeat(64);
  candidate.verify=async()=>({...proof,fingerprint});
  await assert.rejects(run('approve',{...await review(),fingerprint:'x'}),/fingerprint/i);
  const ticket=await review();
  await assert.rejects(run('approve',{...ticket,fingerprint},'another'),/Verify again/);
  candidate.verify=async()=>({...proof,fingerprint,volume:'changed'});
  await assert.rejects(run('approve',{...ticket,fingerprint}),/Evidence changed/);
  candidate.verify=async()=>({...proof,fingerprint});
  await run('approve',{...await review(),fingerprint});
  const reply=await run('inspect',{revision:3});
  assert('fingerprint' in reply && reply.fingerprint===fingerprint);
});
test('review does not grant inventory, rejection retains the old version and history',async t=>{
  const {run,review,candidate,proof}=await paired(t);
  candidate.verify=async()=>({...proof,version:'0.11.0'});
  const check=await review();
  await run('reject',{...check,reason:'Hold update'});
  await assert.rejects(run('inspect',{revision:3}),/identity changed/);
  await run('unpair',{revision:3});
  const reply=await run('history',{revision:4});
  assert('events' in reply && reply.events?.some(e=>e.reason==='Hold update'&&e.who==='admin'&&e.to==='0.11.0'));
});
test('revocation request blocks the old leaf after forgetting and re-registering',async t=>{
  const {run,request,verify}=await paired(t);
  await run('revoke',{confirmed:true});
  await assert.rejects(run('inspect',{revision:3}),/revocation/i);
  await run('revoked',{revision:3,confirmed:true});
  await run('unpair',{revision:4});
  await assert.rejects(request({...verify,revision:5}),/revok/i);
});
test('review blocks unknown package versions and rechecks authorization after waiting',async t=>{
  const {run,review,candidate,proof,request,base}=await paired(t);
  candidate.verify=async()=>({...proof,version:'0.9.9'});
  await assert.rejects(run('approve',{...await review(),digest:'0'.repeat(64)}),/package/i);
  let live=true;
  candidate.verify=async()=>{live=false;return proof;};
  await assert.rejects(request({...base,action:'review',revision:2},'s',()=>live),/session changed/);
});

test('an update and explicit rollback retain independent certificate approvals',async t=>{
  const current=agentPackage();
  // Package format and digest validation are covered separately on real archives.
  const prior={...current,version:'0.10.0',sha256:'c'.repeat(64)};
  const {run,review,candidate,proof}=await paired(t,[current,prior]);
  const fingerprint='b'.repeat(64),clientFingerprint='d'.repeat(64);
  let version=current.version;
  candidate.verify=async()=>({...proof,version,fingerprint,clientFingerprint});
  const first=await run('approve',{...await review(),fingerprint});
  assert('rows' in first && first.rows?.[0]?.pair?.version===proof.version);
  await assert.rejects(run('inspect',{revision:3}),/identity changed/);
  await run('approve',{...await review(3),fingerprint:clientFingerprint});
  await assert.rejects(run('approve',{...await review(4),digest:prior.sha256,verified:true}),/package/);
  await run('approve',{...await review(4),digest:current.sha256,verified:true});
  version=prior.version;
  const previous={digest:prior.sha256,verified:true};
  await assert.rejects(run('approve',{...await review(5),...previous}),/package/);
  await assert.rejects(run('approve',{...await review(5),...previous,rollback:true}),/historical/);
  await run('approve',{...await review(5),...previous,rollback:true,historical:true});
  const check=await run('inspect',{revision:6});
  assert('fingerprint' in check&&check.fingerprint===fingerprint&&'clientFingerprint' in check&&check.clientFingerprint===clientFingerprint);
});

test('static or production siblings protect the entire machine from distribution and pairing',async t=>{
  const pkg=agentPackage();
  const {runStatic,production}= {runStatic:fixture(t,[{node:'two',url:'http://192.0.2.1:13306',repositories:[]}],[pkg]),
    production:fixture(t,[],[pkg])};
  production.fleet.nodes[1]!.state.production='service';
  for (const x of [runStatic,production]) {
    await x.request(x.row);
    await assert.rejects(x.request({...x.base,action:'package',version:pkg.version,digest:pkg.sha256}),/Production|Existing/);
    await assert.rejects(x.request(x.verify),/Production|Existing/);
  }
});

test('review cannot race suspension, registry changes, expiry or a second administrator',async t=>{
  const {run,review,candidate,proof}=await paired(t);
  const fingerprint='e'.repeat(64);
  candidate.verify=async()=>({...proof,fingerprint});
  const ticket=await review();
  const wait=Promise.withResolvers<Evidence>();
  candidate.verify=()=>wait.promise;
  const approving=run('approve',{...ticket,fingerprint});
  await run('suspend',{},'second');
  wait.resolve({...proof,fingerprint});
  await assert.rejects(approving,/changed/);
  await assert.rejects(run('approve',{...ticket,fingerprint}),/Refresh/);
  candidate.verify=async()=>({...proof,clientExpires:Date.now()-1});
  await assert.rejects(run('resume',{revision:3}),/expired/);
  candidate.verify=async()=>({...proof,at:Date.now()-301000});
  await assert.rejects(run('resume',{revision:3}),/Stale/);
});

test('the per-machine activity window is bounded and separate from generic audit traffic',async t=>{
  const {run,store}=await paired(t);
  for (let i=0;i<105;i++) await run('inspect');
  store.saveSettings({},Date.now(),Array(220).fill('other'));
  const r=await run('history');
  assert('events' in r && r.events?.length===100 && r.events.every(e=>e.action==='inspect'));
  assert(!JSON.stringify(r).includes('a'.repeat(64)));
});

test('Windows cannot approve a Linux archive but can rotate its TLS certificate',async t=>{
  const pkg=agentPackage();
  const {request,candidate,proof,store,row,base,verify}=fixture(t,[],[pkg]);
  const registration=await request({...row,os:'Windows'});
  assert('rows' in registration);
  const oldVerify=t.mock.method(candidate,'verify');
  await assert.rejects(request(verify),/standalone/i);
  assert.equal(oldVerify.mock.callCount(),0);
  // Restore an association created before Windows standalone support.
  const pair={node:base.node,fingerprint:proof.fingerprint,pairedAt:Date.now(),version:proof.version};
  store.saveSettings({machineRegistry:{revision:2,rows:[{...registration.rows[0],pair}]}},Date.now(),[]);
  await request({...base,revision:2,action:'inspect'});
  const fingerprint='b'.repeat(64);
  candidate.verify=async()=>({...proof,version:pkg.version,fingerprint});
  for (const revision of [2,3]) {
    const review=await request({...base,revision,action:'review'});
    assert('ticket' in review);
    const approve=request({...base,revision,action:'approve',ticket:review.ticket,inventoryOnly:true,
      verified:true,digest:pkg.sha256,fingerprint});
    if (revision===2) await approve;
    else await assert.rejects(approve,/Linux/);
  }
  await assert.rejects(request({...base,revision:3,action:'package',version:pkg.version,digest:pkg.sha256}),/Linux/);
});

test('rollback preserves the previously approved archive digest across a restart',async t=>{
  const latest=agentPackage(), old={...latest,version:'0.10.0',sha256:'c'.repeat(64)};
  const {run,review,candidate,proof,fleet}=await paired(t,[latest,old]);
  let version=latest.version;
  candidate.verify=async()=>({...proof,version});
  await run('approve',{...await review(),digest:latest.sha256,verified:true});
  version=old.version;
  await run('approve',{...await review(3),digest:old.sha256,verified:true,rollback:true,historical:true});
  version=latest.version;
  await run('approve',{...await review(4),digest:latest.sha256,verified:true});
  const altered={...old,sha256:'e'.repeat(64)};
  const api=new Machines(fleet,[],[candidate],[latest,altered]);
  const input={id:'studio',node:'one',revision:5};
  version=old.version;
  const r=await api.request({...input,action:'review'},'s','admin');
  assert('ticket' in r);
  await assert.rejects(api.request({...input,action:'approve',ticket:r.ticket,inventoryOnly:true,
    digest:altered.sha256,verified:true,historical:true,rollback:true},'s','admin'),/digest/);
  await assert.rejects(api.request({...input,action:'package',version:old.version,digest:altered.sha256},'s','admin'),/digest/);
});

test('resume requires a replacement for a blocked leaf and separate fingerprint approval',async t=>{
  const {run,review,candidate,proof}=await paired(t);
  await run('suspend');
  await run('revoke',{revision:3,confirmed:true});
  await assert.rejects(run('resume',{revision:4}),/revocation/);
  await assert.rejects(run('inspect',{revision:4}),/suspended/i);
  const fingerprint='f'.repeat(64);
  candidate.verify=async()=>({...proof,fingerprint});
  await run('resume',{revision:4});
  await assert.rejects(run('inspect',{revision:5}),/revocation/);
  await run('approve',{...await review(5),fingerprint});
  const report=await run('inspect',{revision:6});
  assert('fingerprint' in report && report.fingerprint===fingerprint);
});

test('0.10 registry upgrades in place and retains suspension, blocks and history after reopening SQLite',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const {DatabaseSync}=await import('node:sqlite');
  const dir=mkdtempSync(join(tmpdir(),'grove-registry-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'console.db');
  const x=fixture(t);
  const old=new Store(path);
  const pair={node:'one',fingerprint:x.proof.fingerprint,pairedAt:Date.now(),version:'0.10.0'};
  old.saveSettings({machineRegistry:{revision:2,rows:[{...x.row,pair}]}},Date.now(),[]);
  old.close();
  const config=parseConfig({servers:[{id:'one',url:x.candidate.url}]});
  const store=new Store(path);
  const first=new Machines(new Fleet(config,store),[],[x.candidate]);
  const input={id:x.row.id,node:'one'};
  try {
    await first.request({...input,action:'suspend',revision:2},'s','admin');
    await first.request({...input,action:'revoke',confirmed:true,revision:3},'s','admin');
  } finally {store.close();}
  const again=new Store(path);
  try {
    const next=new Machines(new Fleet(config,again),[],[x.candidate]);
    await assert.rejects(next.request({...input,action:'inspect',revision:4},'s','admin'),/suspended/i);
    assert.equal(again.setting('agentBlock:'+pair.fingerprint),'pending');
    const log=await next.request({...input,revision:4,action:'history'},'s','admin');
    assert('events' in log&&log.events?.length===2);
    assert(again.ready());
  } finally {again.close();}
  const db=new DatabaseSync(path,{readOnly:true});
  try {
    assert.equal(db.prepare('PRAGMA user_version').get()?.user_version,6);
    assert.equal(db.prepare('PRAGMA integrity_check').get()?.integrity_check,'ok');
  } finally {db.close();}
});
