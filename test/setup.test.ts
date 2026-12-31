import { Setup } from '../src/setup.ts';
import type { Visitor } from '../src/access.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, parseConfig } from '../src/config.ts';
import { Settings } from '../src/settings.ts';
import { Fleet } from '../src/collector.ts';
import { Store } from '../src/store.ts';

function lab(t:TestContext,legacy=false) {
  const store = new Store(':memory:'), config = parseConfig({ servers:[] });
  if (legacy) store.saveSettings({ servers:['a','b'].map(id=>({ id,name:id,url:'http://alpha:13305',alerts:[] })) },Date.now(),[]);
  const fleet = new Fleet(config,store);
  const settings = new Settings(store,fleet,config);
  t.after(async()=>{ settings.notifications.stop();await fleet.drain();store.close(); });
  return { settings,store };
}
test('normalized endpoint uniqueness on import, add and edit preserves legacy metadata edits',t=>{
  const a = { id:'a',name:'A',url:'Alpha' }, b = { id:'b',name:'B',url:'http://ALPHA:13305/' };
  assert.throws(()=>parseConfig({ servers:[a,b] }),/address/i);
  const { settings } = lab(t);
  settings.add(a);
  assert.throws(()=>settings.add(b),/address/i);
  settings.add({ ...b,url:'alpha:13306' });
  assert.throws(()=>settings.update('b',b),/address/i);
  const old = lab(t,true).settings;
  old.update('b',{ name:'B2',url:'alpha' });
  assert.equal(old.view().servers.length,2);
  assert.throws(()=>old.add({ name:'C',url:'alpha' }),/address/i);
});

const admin:Visitor={ id:'one',role:'admin',session:'session',mustChange:false,name:'Operator' };
const first={name:'Alpha',url:'alpha.example.org',production:'Reports',apiKey:'fixture-only'};

test('restore review is administrator-only, checks the current endpoints and grants nothing',async t=>{
  const {settings,store}=lab(t,true);
  const setup=new Setup(settings,store);
  const run=(input:Record<string,unknown>)=>setup.request(input,admin,()=>true);
  store.saveSettings({restoreReview:1234},Date.now(),[]);
  await assert.rejects(setup.request({action:'review'},{...admin,role:'viewer'},()=>true));
  const review = await run({action:'review'});
  assert.ok('duplicates' in review);
  assert.deepEqual(review.duplicates,['a','b']);
  await assert.rejects(run({action:'acknowledge',restored:1234,servers:[]}));
  const before=settings.view().servers;
  assert.ok('servers' in review);
  await run({action:'acknowledge',restored:1234,servers:review.servers});
  assert.equal(store.setting('restoreReview'),null);
  assert.deepEqual(settings.view().servers,before);
});
const second={name:'Beta',url:'beta.example.org'};
function setupLab(t:TestContext) {
  const { settings,store }=lab(t);
  const setup=new Setup(settings,store);
  const run=(input:Record<string,unknown>,visitor=admin,valid=()=>true)=>setup.request(input,visitor,valid);
  const calls:string[]=[];
  const failures=new Set<string>();
  t.mock.method(globalThis,'fetch',async (url:string)=>{
    const hostname=new URL(url).hostname;
    calls.push(hostname);
    return failures.has(hostname)?new Response('',{status:503}):Response.json({version:'1.2.3',all_models_loaded:[]});
  });
  return {run,calls,failures,settings,store};
}

test('draft ownership, revisions, safe fields, separate NAS step and expiry',async t=>{
  const {run,store,calls,settings}=setupLab(t);
  const save={action:'save',mode:'monitor',rows:[first],revision:null};
  await assert.rejects(run(save,{...admin,role:'viewer'}));
  await assert.rejects(run(save,{...admin,mustChange:true}));
  await assert.rejects(run({...save,rows:[{...first,url:'https://key@host.invalid'}]}));
  await assert.rejects(run({...save,rows:[{...first,url:'https://host.invalid/private'}]}));
  await assert.rejects(run({...save,rows:[first,second]}));
  await assert.rejects(run({...save,mode:'adopt',rows:Array(11).fill(first)}));
  const saved=await run(save);
  assert('draft' in saved && saved.draft && 'rows' in saved.draft);
  assert.deepEqual(saved.draft.rows,[{name:first.name,url:'http://alpha.example.org:13305',production:'Reports'}]);
  assert(!JSON.stringify(store.setting('setupDrafts')).includes(first.apiKey));
  assert.deepEqual(await run({action:'load'},{...admin,id:'two'}),{draft:null});
  await assert.rejects(run(save),/changed/);
  const nas=await run({action:'nas-save',revision:null,step:0});
  assert('draft' in nas && nas.draft && 'step' in nas.draft);
  await assert.rejects(run({action:'nas-save',revision:nas.draft.revision,step:11}));
  assert.deepEqual(await run({action:'nas-load'},{...admin,id:'two'}),{draft:null});
  assert.deepEqual(await run({action:'nas-discard',revision:nas.draft.revision}),{draft:null});
  const restart=new Setup(settings,store);
  assert.deepEqual(await restart.request({action:'load'},admin,()=>true),saved);
  t.mock.method(Date,'now',()=>saved.draft!.expires+1);
  assert.deepEqual(await run({action:'load'}),{draft:null});
  assert.deepEqual(store.setting('setupDrafts'),[]);
  assert.deepEqual(calls,[]);
});

test('read-only monitor binds preview to session, exact fields and one-use consent',async t=>{
  const {run,settings,calls}=setupLab(t);
  const payload={mode:'monitor',rows:[first]};
  await assert.rejects(run({...payload,action:'preview',rows:[{...first,commands:true}]}));
  const probe=await run({...payload,action:'test'});
  assert('checks' in probe && probe.checks.length===1);
  const preview=await run({...payload,action:'preview'});
  assert('token' in preview);
  assert(!JSON.stringify(preview).includes(first.apiKey));
  assert.equal(settings.view().servers.length,0);
  const confirm={...payload,action:'confirm',token:preview.token,selected:[0]};
  await assert.rejects(run(confirm,{...admin,session:'other'}));
  await assert.rejects(run({...confirm,rows:[{...first,apiKey:'changed'}]}));
  await assert.rejects(run({...confirm,selected:[]}));
  await run(confirm);
  await assert.rejects(run(confirm));
  const saved=settings.view().servers[0]!;
  assert.equal(saved.production,'Reports');
  assert.equal(saved.key,'saved');
  assert(!saved.commands&&!saved.backendCommands&&!saved.modelDownloads&&!saved.modelPlacement);
  assert.equal(calls.length,3);
});

test('adoption checks per row, rejects duplicate and failed picks and retries only outstanding rows',async t=>{
  const {run,settings,calls,failures}=setupLab(t);
  failures.add('offline.example.org');
  const payload={mode:'adopt',rows:[first,second,{name:'Duplicate',url:'http://ALPHA.example.org:13305/'},
    {name:'Offline',url:'offline.example.org'},{name:'Unselected',url:'later.example.org'}]};
  const plan=await run({...payload,action:'preview'});
  assert('token' in plan);
  assert.deepEqual(plan.checks.map(r=>!!r&&'error' in r),[false,false,true,true,false]);
  const confirm={...payload,action:'confirm',token:plan.token};
  await assert.rejects(run({...confirm,selected:[0,0]}));
  await assert.rejects(run({...confirm,selected:[2,3]}));
  failures.add(second.url);
  const result=await run({...confirm,selected:[0,1]});
  assert('checks' in result && result.checks[1] && 'error' in result.checks[1]);
  assert.deepEqual(settings.view().servers.map(s=>s.id),['alpha']);
  failures.clear();
  const retry={mode:'adopt',rows:[second]};
  const next=await run({...retry,action:'preview'});
  assert('token' in next);
  await run({...retry,action:'confirm',token:next.token,selected:[0]});
  assert.deepEqual(settings.view().servers.map(s=>s.id),['alpha','beta']);
  assert.equal(calls.filter(n=>n===first.url).length,2);
});

test('expired preview and loss of admin access during a recheck cannot save servers',async t=>{
  const {run,settings}=setupLab(t);
  const input={mode:'monitor',rows:[second]};
  const plan=await run({...input,action:'preview'});
  assert('token' in plan);
  let valid=true;
  const pending=run({...input,action:'confirm',selected:[0],token:plan.token},admin,()=>valid);
  valid=false;
  await assert.rejects(pending,/Administrator/);
  const next=await run({...input,action:'preview'});
  assert('token' in next);
  t.mock.method(Date,'now',()=>next.expires!+1);
  await assert.rejects(run({...input,action:'confirm',selected:[0],token:next.token}),/Preview/);
  assert.deepEqual(settings.view().servers,[]);
});

test('legacy bootstrap duplicates are rejected on first import but not on restart from saved settings',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'grove-startup-'));
  const file=join(dir,'fleet.json');
  writeFileSync(file,JSON.stringify({servers:[{id:'one',url:'example.org'},{id:'two',url:'http://example.org:13305/'}]}));
  const config=loadConfig(file);
  const store=new Store(':memory:'), fleet=new Fleet(config,store);
  t.after(async()=>{ await fleet.drain();store.close();rmSync(dir,{recursive:true}); });
  assert.throws(()=>new Settings(store,fleet,config),/address/);
  assert.equal(store.setting('servers'),null);
  store.saveSettings({servers:config.servers},Date.now(),[]);
  const restored=new Settings(store,fleet,loadConfig(file));
  assert.equal(restored.view().servers.length,2);
  restored.notifications.stop();
});

test('test by address needs no name, draft or API key',async t=>{
  const {run,settings,calls}=setupLab(t);
  settings.add({name:'Test',url:'existing.example.org'});
  const input={mode:'monitor',rows:[{url:'new.example.org'}]};
  const result=await run({...input,action:'test'});
  assert('checks' in result && result.checks[0] && 'version' in result.checks[0]);
  const preview=await run({...input,action:'preview'});
  assert('checks' in preview && preview.checks[0] && 'error' in preview.checks[0]);
  assert.deepEqual(calls,['new.example.org']);
  assert.equal(settings.view().servers.length,1);
});
