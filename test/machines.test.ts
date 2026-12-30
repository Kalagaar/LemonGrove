import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Machines } from '../src/machines.ts';
import { Store } from '../src/store.ts';
import type { Candidate, Evidence } from '../src/enrollment.ts';
import type { Binding, Call } from '../src/agent-client.ts';

function fixture(t: TestContext, bindings: Binding[] = []) {
  const store = new Store(':memory:');
  t.after(()=>store.close());
  const servers = ['one','two'].map((id,i)=>({id,url:'http://192.0.2.1:'+(13305+i)}));
  const fleet = new Fleet(parseConfig({servers}),store);
  const links = fleet.nodes.map(n=>({node:n.state.id,endpoint:n.endpointId}));
  const row = {action:'add',revision:0,id:'studio',name:'Studio',kind:'bare-metal',os:'Linux',links};
  const proof = {ok:true as const, fingerprint:'a'.repeat(64),version:'0.10.0',expires:Date.now()+300000,
    scope:'host',volume:'shared',at:Date.now(),count:3,memoryTotal:64000};
  const candidate: Candidate = {node:'one',machine:row.id,url:servers[0]!.url,verify:async()=>proof};
  const api = new Machines(fleet,bindings,[candidate]);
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
