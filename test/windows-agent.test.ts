import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {mkdtempSync,writeFileSync,rmSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {agentPackage,windowsAgentPackage,verifyAgentPackage} from '../src/agent-package.ts';
import {signedPackage} from '../src/service-report.ts';
import {Fleet} from '../src/collector.ts';
import {Store} from '../src/store.ts';
import {Machines} from '../src/machines.ts';
import {parseConfig} from '../src/config.ts';
import {standaloneNode as node} from '../src/enrollment.ts';
import {localFile,prepare,windowsConfig,windowsHandler} from '../src/agent-windows.ts';
import {emptyMetrics} from '../src/agent-inventory.ts';

const id='guest',agentId='1c810765-85d5-45a8-8462-d1dced91b45a';
const linux=agentPackage();

test('Windows catalog is signed separately and cannot be substituted for a Linux package',t=>{
  const win=windowsAgentPackage();
  assert.equal(win.target,'win32-x64');
  assert.equal(win.protocol,2);
  assert.deepEqual(win,windowsAgentPackage());
  assert.notEqual(win.sha256,linux.sha256);
  const files=new Map<string,Buffer>();
  let offset=0;
  while(win.bytes[offset]){
    const header=win.bytes.subarray(offset,offset+512);
    const name=header.toString('utf8',0,header.indexOf(0));
    const size=parseInt(header.toString('ascii',124,135),8);
    assert.equal(header[156],48);
    assert(!files.has(name) && size>0);
    files.set(name,win.bytes.subarray(offset+512,offset+512+size));
    offset+=512+Math.ceil(size/512)*512;
  }
  assert.deepEqual([...files.keys()],['package.json','LICENSE.md','src/agent.ts','manifest.json','SHA256SUMS']);
  assert.equal(files.get('src/agent.ts')!.toString(),
    readFileSync(new URL('../src/agent-windows.ts',import.meta.url),'utf8').replaceAll('\r\n','\n'));
  const manifest=JSON.parse(files.get('manifest.json')!.toString());
  assert.equal(manifest.target,win.target);
  assert.equal(manifest.protocol,2);
  assert.equal(manifest.inventoryOnly,true);
  assert.throws(()=>verifyAgentPackage(win.bytes,win.sha256));
  const folder=mkdtempSync(join(tmpdir(),'windows-agent-'));
  t.after(()=>rmSync(folder,{recursive:true,force:true}));
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const key=join(folder,'public.pem'),sig=join(folder,'archive.sig');
  writeFileSync(key,publicKey.export({format:'pem',type:'spki'}));
  writeFileSync(sig,sign('sha256',win.bytes,privateKey));
  assert.ok(signedPackage(win,key,sig).detached);
  assert.throws(()=>signedPackage(linux,key,sig));
});

test('isolated Windows pairing requires matching protocol target, signed package, digest and independent pins',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'windows-registry-'));
  const db=join(dir,'history.db');
  let store=new Store(db);
  t.after(()=>{store.close();rmSync(dir,{recursive:true,force:true});});
  let fleet=new Fleet(parseConfig({servers:[]}),store);
  const win={...windowsAgentPackage(),detached:{signer:'d'.repeat(64),signature:'fixture'}};
  const fingerprint='b'.repeat(64),clientFingerprint='c'.repeat(64);
  const proof={ok:true as const,version:win.version,agentId,protocol:2 as const,scope:'vm',at:Date.now(),
    fingerprint,clientFingerprint,expires:Date.now()+3600000,clientExpires:Date.now()+3600000,
    volume:'',count:0,metrics:emptyMetrics()};
  let windows=false,networkConfigured=true;
  const candidate={node,machine:id,url:'',agentId,verify:async()=>windows?{...proof,at:++proof.at,networkConfigured,target:'win32-x64' as const}:proof};
  const make=(catalog:typeof linux[])=>new Machines(fleet,[],[candidate],catalog);
  let api=make([linux,windowsAgentPackage()]);
  const run=(action:string,data:Record<string,unknown>={})=>api.request({id,node,action,revision:1,...data},'session','admin');
  const list=await run('add',{revision:0,kind:'vm',os:'Windows',name:'Guest',links:[]});
  assert('windowsPackages' in list && list.windowsPackages.length===0);
  const download={version:win.version,target:win.target,digest:win.sha256};
  await assert.rejects(run('package',download));
  windows=true;
  await assert.rejects(run('verify'));
  api=make([linux,win]);
  await assert.rejects(run('package',{...download,target:linux.target,digest:linux.sha256}));
  await assert.rejects(run('package',{...download,digest:linux.sha256}));
  await assert.rejects(run('package',{...download,target:undefined}));
  assert.equal(await run('package',download),win);
  windows=false;
  await assert.rejects(run('verify'),/platform/i);
  windows=true;
  const diagnose=async()=>{
    const result=await api.request({id,revision:1,action:'diagnose'},'session','admin');
    assert('checks' in result && !result.checks.some(c=>['gpu','npu'].includes(c.id)));
    return result.checks;
  };
  const warming=await diagnose();
  for(const id of ['cpu','network']) assert.equal(warming.find(c=>c.id===id)?.note,'waiting');
  networkConfigured=false;
  assert.equal((await diagnose()).find(c=>c.id==='network')?.note,'optional');
  networkConfigured=true;
  const confirm=async()=>{
    const review=await run('verify');
    assert('ticket' in review && review.proof.ok);
    assert(review.until>Date.now()+110000);
    return {ticket:review.ticket,inventoryOnly:true,fingerprint,clientFingerprint,packageDigest:win.sha256};
  };
  const expired=await confirm();
  const afterWindow=Date.now()+121000;
  const clock=t.mock.method(Date,'now',()=>afterWindow);
  await assert.rejects(run('confirm',expired),/Verify again/);
  clock.mock.restore();
  await assert.rejects(run('confirm',{...await confirm(),packageDigest:undefined}));
  await assert.rejects(run('confirm',{...await confirm(),packageDigest:linux.sha256}));
  const approval=await confirm();
  windows=false;
  await assert.rejects(run('confirm',approval));
  windows=true;
  const paired=await run('confirm',await confirm());
  assert('rows' in paired && paired.rows[0]?.pair?.digest===win.sha256);
  assert('standalone' in paired && paired.standalone[id]?.networkConfigured===true);
  store.close();
  store=new Store(db);
  fleet=new Fleet(parseConfig({servers:[]}),store);
  api=make([linux,win]);
  const reopened=await run('list');
  assert('standalone' in reopened && reopened.standalone[id]?.networkConfigured===true);
  assert(reopened.rows[0]?.pair?.agentId===agentId);
  await api.poll();
  const series=await run('telemetry',{revision:2});
  assert('samples' in series && series.samples.length===2);
  await assert.rejects(run('serviceReport',{revision:2}));
  windows=false;
  await assert.rejects(run('inspect',{revision:2}));
});

const config=windowsConfig({protocol:2,machine:id,agentId,scope:'vm',volume:'C',interface:'Test adapter',
  ca:'C:\\Test\\ca.pem',cert:'C:\\Test\\cert.pem',key:'C:\\Test\\key.pem',bind:'192.0.2.10',port:9443});
const reading={time:0,cpu:{busy:50,total:100,cores:2},ramTotal:1024,free:256,
  disk:{total:500,free:100},network:{adapter:'one',rx:400,tx:120}};

test('fixed Windows config rejects UNC, alternate streams, ambiguous device paths and operational grants',()=>{
  for(const path of ['C:leaf.pem','C:\\dir\\..\\leaf','C:\\NUL.pem','D:\\folder.\\file','C:\\file:key',
    '\\\\server\\share','\\\\?\\C:\\key','/keys','C:/keys','C:\\dir\\COM1 .pem']){
    assert.equal(localFile(path),false);
    assert.throws(()=>windowsConfig({...config,key:path}));
  }
  for(const patch of [{protocol:1},{device:'x'},{diskPath:'Z:\\hub'},{volume:'Z:'},{volume:'\\\\host\\share'},
    {interface:''},{scope:'container'},{reads:true},{models:[]},{moves:false},{port:0},{bind:'0.0.0.0'}])
    assert.throws(()=>windowsConfig({...config,...patch}));
});

test('protocol 2 samples track deltas, resets, missing data and gaps without device identifiers',async()=>{
  let now:Awaited<ReturnType<Parameters<typeof windowsHandler>[1]>>=reading;
  const handler=windowsHandler(config,async()=>now);
  const input={machine:id,action:'telemetry'};
  for(const patch of [{machine:'other'},{action:'inventory'},{action:'commit'},{volume:'D'},{path:'extra'}])
    await assert.rejects(handler({...input,...patch}));
  const first=await handler(input);
  assert.deepEqual(first.metrics,{...emptyMetrics(),ramTotal:1024,ramUsed:768,diskTotal:500,diskUsed:400});
  assert.equal(first.target,'win32-x64');
  assert.equal(first.inventoryOnly,true);
  assert.equal(first.networkConfigured,true);
  assert.equal(first.moves||first.reads,false);
  assert.doesNotMatch(JSON.stringify(first),/Test adapter|pem|192\.0/);
  now={...reading,time:30000,cpu:{busy:60,total:140,cores:2},network:{adapter:'one',rx:700,tx:180}};
  const next=await handler(input);
  assert.deepEqual(next.metrics,{...first.metrics,cpu:25,rx:10,tx:2});
  now={...reading,time:60000};
  assert.deepEqual((await handler(input)).metrics,first.metrics);
  now={...reading,time:90000,network:{adapter:'two',rx:9999,tx:9999},disk:null};
  assert.equal((await handler(input)).metrics.rx,null);
  now={...reading,time:200000,network:null,cpu:null,disk:null};
  assert.deepEqual((await handler(input)).metrics,{...emptyMetrics(),ramTotal:1024,ramUsed:768});
});

test('simulated preflight checks access before opening files and treats optional network independently',async()=>{
  const path='C:\\Test\\machine.json';
  const permissions={client:true,standard:true,private:true};
  let reads=0;
  const host={supported:true,inspect:async()=>permissions,config:()=>{reads++;return config;},
    tls:()=>({ca:Buffer.alloc(0),cert:Buffer.alloc(0),key:Buffer.alloc(0)}),
    collect:async()=>({...reading,network:null})};
  for(const patch of [{standard:false},{client:false},{private:false}]){
    const result=await prepare(path,{...host,inspect:async()=>({...permissions,...patch})});
    assert.equal(result.ready,null);
    assert.equal(result.checks.at(-1)?.state,'fail');
  }
  assert.equal(reads,0);
  assert.equal((await prepare(path,{...host,inspect:async files=>({...permissions,private:files.length===1})})).ready,null);
  const denied=await prepare(path,{...host,tls:()=>{throw Error('sensitive payload');}});
  assert.equal(denied.ready,null);
  assert.doesNotMatch(JSON.stringify(denied),/sensitive|pem|Test/);
  assert.equal((await prepare(path,{...host,collect:async()=>({...reading,disk:null})})).ready,null);
  const result=await prepare(path,host);
  assert(result.ready);
  assert.equal(result.checks.find(c=>c.id==='network')?.state,'warn');
  const disabled=await prepare(path,{...host,config:()=>({...config,interface:undefined})});
  assert.equal(disabled.checks.find(c=>c.id==='network')?.state,'skip');
  assert.equal(disabled.checks.find(c=>c.id==='network')?.note,'optional');
  assert.equal(result.checks.find(c=>c.id==='network')?.note,undefined);
  const warming=await prepare(path,{...host,collect:async()=>reading});
  for(const id of ['cpu','network']){
    const sensor=warming.checks.find(c=>c.id===id);
    assert.equal(sensor?.state,'skip');
    assert.equal(sensor?.note,'waiting');
  }
});
