import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NasDashboard } from '../src/nas-dashboard.ts';
import { parseStatus } from '../src/nas-status.ts';
import type { NasStatus } from '../src/companion-status.ts';
import { NasInventory } from '../src/nas.ts';
import { nasRepoId, type NasReport, type NasProvider } from '../src/nas-client.ts';
import { parseNasConfig } from '../src/nas-companion.ts';
import { Fleet } from '../src/collector.ts';
import { Store } from '../src/store.ts';
import { parseConfig } from '../src/config.ts';
import { saveRegistry } from '../src/planning.ts';
import type { Call } from '../src/agent-client.ts';

function fixture() {
  const store = new Store(':memory:'), node = 'alpha', url = 'http://192.0.2.1:13305';
  const fleet = new Fleet(parseConfig({servers:[{id:node,url}]}),store);
  const n = fleet.nodes[0]!;
  Object.defineProperty(n,'fresh',{value:true});
  const mapping = {node,endpoint:n.endpointId,pool:'a',root:'hub',mode:'mixed',protocol:'SMB',path:'D:\\cache'};
  saveRegistry(fleet,{revision:0,rows:[mapping]},'admin');
  const root = {poolId:'a',rootId:'hub',datasetId:'ds',protocols:['NFS','SMB'] as ('NFS'|'SMB')[],
    free:12,total:42,partial:false,error:null,skippedLinks:0,
    repositories:['A','B','C','D'].map(k => ({repoId:nasRepoId('models--'+k),revision:null}))};
  const report: NasReport = {at:Date.now(),applianceId:'one',version:'0.12.0',protocol:1,partial:false,
    pools:[{poolId:'a',free:null,total:null}],roots:[root]};
  const actions:string[] = [];
  const agent = {node,at:Date.now(),kind:'view',volume:'a',truncated:false,platform:'win32',models:[],
    memory:{scope:'unknown'},local:{free:9,total:10},shared:{free:12,total:42},
    entries:['shared','local','broken','shared'].map((location,i)=>({
      repo:'models--'+'ABCE'[i],location,linked:true}))};
  const call = (async (action:string) => { actions.push(action); return agent; }) as unknown as Call;
  const providers:NasProvider[] = [{applianceId:'one',fetch:async()=>report}];
  const nas = new NasInventory(fleet,providers,[{node,url,call,repositories:[]}]);
  const run = (action='refresh') => nas.request({action},'admin',()=>true);
  return {store,fleet,run,report,agent,providers,actions,nas,mapping,call,url,node};
}

test('NAS is opt-in. Listing, invalid requests and stale data cannot trigger agent calls',async t=>{
  const {store,fleet,run,report,actions,nas} = fixture();
  t.after(()=>store.close());
  await assert.rejects(new NasInventory(fleet,[]).request({action:'refresh'},'admin',()=>true));
  await assert.rejects(nas.request({action:'refresh',endpoint:'https://example.org'},'admin',()=>true));
  await assert.rejects(nas.request({action:'refresh'},'admin',()=>false));
  assert.deepEqual((await run('list')).history,[]);
  for (const delta of [-301000,32000]) {
    report.at = Date.now()+delta;
    const result = await run();
    assert.deepEqual(result.snapshot?.shares,[]);
    assert.equal(result.history[0]?.sources[0]?.status,'Stale');
  }
  assert.deepEqual(actions,[]);
});

test('one NAS SMB/NFS mount, Windows mixed view and incomplete inventories retain positive evidence',async t=>{
  const {store,run,report,actions,agent} = fixture();
  t.after(()=>store.close());
  const s = (await run()).snapshot!;
  assert.equal(s.shares.length,1);
  assert.deepEqual(s.comparisons[0]?.comparison?.items.map(i=>i.result),
    ['Shared name','Local and NAS','Broken link','Unseen on NAS','Check view filters']);
  report.partial = report.roots[0]!.partial = agent.truncated = true;
  const comparison = (await run()).snapshot!.comparisons[0]!;
  assert.equal(comparison.status,'Partial');
  assert.deepEqual(comparison.comparison?.items.map(i=>i.result),
    ['Shared name','Local and NAS','Broken link','NAS unknown','Node unknown']);
  assert.deepEqual(actions,['inventory','inventory']);
  assert(!JSON.stringify((await run('list')).history).includes('models--'));
});

test('duplicate appliance root labels, agent conflicts and offline sources suppress comparisons',async t=>{
  const {store,run,report,agent,providers} = fixture();
  t.after(()=>store.close());
  providers.push({applianceId:'two',fetch:async()=>({...report,applianceId:'two'})});
  const s = (await run()).snapshot!;
  assert.equal(s.shares.length,2);
  assert.equal(s.comparisons[0]?.status,'Ambiguous root');
  providers.pop();
  agent.volume='other';
  assert.equal((await run()).snapshot?.comparisons[0]?.comparison,null);
  providers[0]!.fetch=async()=>{throw Error('private details');};
  for (let i=0;i<22;i++) await run();
  const result = await run();
  assert.equal(result.history.length,20);
  assert.equal(result.history[0]?.sources[0]?.status,'Offline');
  assert(!JSON.stringify(result).includes('private details'));
});

test('overlapping NAS scans and registry edits during a scan cannot commit stale evidence',async t=>{
  const {store,fleet,run,providers,report} = fixture();
  t.after(()=>store.close());
  const wait = Promise.withResolvers<NasReport>();
  providers[0]!.fetch=()=>wait.promise;
  const first = run();
  await assert.rejects(run(),/unavailable/);
  saveRegistry(fleet,{revision:1,rows:[]},'admin');
  wait.resolve(report);
  await assert.rejects(first,/changed/);
  assert.equal((await run('list')).history.length,0);
});

test('TrueNAS sample configurations use a matching identity with an empty TLS console',()=>{
  const read = (file:string)=>JSON.parse(readFileSync('apps/truenas/'+file+'.example.json','utf8'));
  const nas = parseNasConfig(read('nas'));
  const console = parseConfig(read('fleet'));
  assert.equal(nas.applianceId, read('providers')[0].applianceId);
  assert.equal(nas.roots[0]?.path,'/inventory/hub');
  assert(console.tls);
  assert.equal(console.database,'/data/fleet.db');
  const bundle = readFileSync('apps/truenas/bundle.yaml','utf8');
  assert.match(bundle,/target: \/data\s+read_only: false/);
  assert(!bundle.includes('target: /app/'));
  assert.deepEqual(console.servers,[]);
});

function dashboardLab() {
  const lab=fixture();
  const {fleet,providers,node,url,call,report}=lab;
  const status:NasStatus={
    name:'Orchard',hostname:'orchard.local',version:'TrueNAS',protocol:1,applianceId:'one',at:Date.now(),
    uptime:144,cores:8,primary:'extra',
    metrics:{at:Date.now(),cpu:22,ramTotal:1024,ramAvailable:220,arc:17,hit:98,temperature:null,
      read:42,write:0,readOps:null,writeOps:null,rx:null,tx:null},
    pools:[{poolId:'a',total:100,free:11,health:'online'}],
    datasets:[{datasetId:'ds',poolId:'a',used:20,available:4,quota:24}]
  };
  providers[0]!.status=async()=>status;
  report.roots.push({...report.roots[0]!,rootId:'extra',repositories:report.roots[0]!.repositories.slice(1)});
  const dash=new NasDashboard(fleet,providers,[{node,url,call,repositories:[]}]);
  const send=(action:string,data:Record<string,unknown>={},session='demo')=>
    dash.request({action,id:'one',...data},session,'admin',()=>true);
  const review=async()=>{
    const p=await send('preview',{revision:1,from:'hub'});
    assert('token' in p);
    return p;
  };
  return {...lab,dash,status,send,review};
}

test('host reports have bounded fields, isolated identities and no undeclared data',t=>{
  const {store,status}=dashboardLab();
  t.after(()=>store.close());
  assert.deepEqual(parseStatus(status,'one'),status);
  for (const change of [{protocol:2},{applianceId:'wrong'},{primary:'../x'},{at:0},{name:'  '},
    {unexpected:'field'},{metrics:{...status.metrics,cpu:105}},{metrics:{...status.metrics,at:status.at+45000}},
    {metrics:{...status.metrics,ramAvailable:2000}},{metrics:{...status.metrics,hostPath:'x'}},
    {pools:[...status.pools,...status.pools]},{pools:[{...status.pools[0],free:120}]},
    {datasets:[{...status.datasets[0],poolId:'other'}]}]) assert.throws(()=>parseStatus({...status,...change},'one'));
});

test('host polling coalesces, retains previous observations and does not enumerate models',async t=>{
  const {store,dash,send,providers,actions,status}=dashboardLab();
  t.after(()=>store.close());
  let polls=0, scans=0;
  providers[0]!.fetch=async()=>{ scans++; throw Error(); };
  providers[0]!.status=async()=>{ polls++; return status; };
  await Promise.all([dash.poll(),dash.poll()]);
  assert.equal(polls,1);
  const data=await send('show');
  assert('device' in data && data.device);
  assert.equal(data.device.samples.length,1);
  assert(data.device.alerts[0]?.includes('15%'));
  await send('policy',{threshold:10,enabled:true,revision:0});
  await assert.rejects(send('policy',{threshold:20,enabled:true,revision:0}));
  await assert.rejects(send('policy',{threshold:101,enabled:true,revision:1}));
  status.metrics!.at-=300000;
  await dash.poll();
  const old=await send('show');
  assert('device' in old && !old.device?.metricsLive);
  providers[0]!.status=async()=>{ throw Error('private data'); };
  await dash.poll();
  const down=await send('show');
  assert('device' in down && down.device);
  assert.equal(down.device.status,null);
  assert.equal(down.device.samples.length,1);
  assert.equal(down.device.policy.threshold,10);
  assert(!JSON.stringify(down).includes('private data'));
  assert.equal(scans,0);
  assert.deepEqual(actions,[]);
});

test('primary cache review and undo update only the registry after explicit session confirmation',async t=>{
  const {store,send,review,actions,mapping}=dashboardLab();
  t.after(()=>store.close());
  const plan=await review();
  assert.equal(plan.count,3);
  assert.equal(plan.previous,4);
  assert.equal(plan.nodes[0]?.path,mapping.path);
  await assert.rejects(send('apply',{token:plan.token},'different'));
  const current=await send('apply',{token:plan.token});
  assert('device' in current && current.device?.undo);
  assert.equal(current.device.mappings[0]?.root,'extra');
  await assert.rejects(send('apply',{token:plan.token}));
  await assert.rejects(send('undo',{revision:2},'another'));
  const undo=await send('undo',{revision:2});
  assert('token' in undo);
  await send('apply',{token:undo.token});
  assert.deepEqual(store.setting('storageRegistry'),{revision:3,rows:[mapping]});
  assert.deepEqual(actions,Array(4).fill('inventory'));
});

test('review rejects ambiguous, stale, partial or modified evidence and concurrent registry edits',async t=>{
  const {store,send,review,agent,status,providers,report,fleet}=dashboardLab();
  t.after(()=>store.close());
  const plan=await review();
  const apply=()=>send('apply',{token:plan.token});
  report.roots[1]!.repositories.pop();
  await assert.rejects(apply());
  report.partial=true;
  await assert.rejects(review());
  report.partial=false;
  agent.truncated=true;
  await assert.rejects(review());
  agent.truncated=false;
  providers.push({applianceId:'two',fetch:async()=>({...report,applianceId:'two'})});
  await assert.rejects(review());
  providers.pop();
  status.at-=300000;
  await assert.rejects(review());
  status.at+=300000;
  const next=await review();
  saveRegistry(fleet,{revision:1,rows:[]},'admin');
  await assert.rejects(send('apply',{token:next.token}));
  assert.deepEqual(store.setting('storageRegistry'),{revision:2,rows:[]});
});

test('dashboard rejects revoked access, arbitrary destinations and unknown actions',async t=>{
  const {store,dash,send,providers,report}=dashboardLab();
  t.after(()=>store.close());
  await assert.rejects(send('show',{endpoint:'not-a-provider'}));
  await assert.rejects(send('delete'));
  await assert.rejects(dash.request({action:'show'},'s','admin',()=>false));
  let active=true;
  providers[0]!.fetch=async()=>{active=false;return report;};
  await assert.rejects(dash.request({action:'preview',id:'one',revision:1,from:'hub'},'s','admin',()=>active));
});
