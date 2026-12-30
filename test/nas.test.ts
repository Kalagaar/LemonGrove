import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  return {store,fleet,run,report,agent,providers,actions,nas,mapping};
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
