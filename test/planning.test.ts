import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import { parseConfig } from '../src/config.ts';
import { Fleet } from '../src/collector.ts';
import type { Call } from '../src/agent-client.ts';
import { profiles, saveRegistry, storageOverview } from '../src/planning.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

function fixture() {
  const store = new Store(':memory:');
  const servers = ['one','two'].map((id,i) => ({ id, name:id, url:'http://192.0.2.'+(i+1)+':13305' }));
  const fleet = new Fleet(parseConfig({servers}),store);
  const row = { pool:'pool', root:'hub', node:'one', endpoint:fleet.nodes[0]!.endpointId, mode:'direct', protocol:'NFS', path:'/mnt/hub' };
  return {store,fleet,row,servers};
}

test('storage registry supports several roots and rejects stale edits without granting downloads', async t => {
  const {store,fleet,row} = fixture();
  t.after(() => store.close());
  const rows = [row,{...row,root:'more',path:'/mnt/more'},
    {...row,node:'two',endpoint:fleet.nodes[1]!.endpointId,protocol:'SMB',path:'\\\\files\\hub',mode:'mixed'}];
  const saved = saveRegistry(fleet,{revision:0,rows},'operator');
  assert.equal(saved.revision,1);
  assert.throws(() => saveRegistry(fleet,{revision:0,rows:[]},'operator'),/Refresh/);
  const info = await storageOverview(fleet);
  assert.deepEqual(info.rows,rows);
  assert.equal(info.pools.length,1);
  assert.equal(info.pools[0]?.free,null);
  assert.equal(store.changes(10).length,1);
  assert(!JSON.stringify(store.changes(10)).includes(row.path));
  assert(fleet.nodes.every(n => !n.modelDownloads && !n.modelPlacement && !n.modelVolume));
  assert.equal(saveRegistry(fleet,{revision:1,rows:[]},'operator').revision,2);
});

test('registry rejects ambiguous, unsafe or stale associations before saving', t => {
  const {store,fleet,row} = fixture();
  t.after(() => store.close());
  const save = (...rows: unknown[]) => saveRegistry(fleet,{revision:0,rows},'demo');
  for (const path of ['relative','/dir/../x','C:\\dir\\.\\x','//user@host/cache','/a?secret','\\\\?\\C:\\x','/x\nother','/x\\y']) {
    assert.throws(() => save({...row,path}));
  }
  assert.throws(() => save({...row,endpoint:'0'.repeat(64)}),/Server changed/);
  assert.throws(() => save({...row,moves:true}));
  assert.throws(() => save(row,{...row,root:'duplicate'}),/already/);
  assert.throws(() => save(row,{...row,root:'local',mode:'local',protocol:'Local',path:'D:\\cache'}),/distinct/);
  assert.equal(store.setting('storageRegistry'),null);
  assert.equal(save({...row,mode:'local',protocol:'Local',path:'D:\\cache'}).revision,1);
});

test('shared capacity is counted once, conflicts and stale evidence never authorize a path', async t => {
  const {store,fleet,servers,row} = fixture();
  t.after(() => store.close());
  saveRegistry(fleet,{revision:0,rows:[row]},'demo');
  let age = 0, secondTotal = 100;
  const calls: string[] = [];
  const bound = servers.map(({id,url},i) => {
    Object.defineProperty(fleet.nodes[i]!, 'fresh', {value:true});
    const call = (async (action: string) => {
      calls.push(action);
      return {at:Date.now()-age,node:id,volume:'pool',kind:'direct',platform:'linux',local:null,
        shared:{total:i ? secondTotal : 100,free:60-i},entries:[],truncated:false,models:[],memory:{scope:'container'}};
    }) as Call;
    return {node:id,url,repositories:[],call};
  });
  assert.deepEqual((await storageOverview(fleet,bound)).pools,[{id:'pool',conflict:false,total:100,free:59}]);
  const current=(await storageOverview(fleet,bound)).evidence[0]!;
  assert.equal(current.state,'pool-reported');
  assert.equal(current.verified,false);
  secondTotal = 110;
  assert.deepEqual((await storageOverview(fleet,bound)).pools,[{id:'pool',conflict:true,total:null,free:null}]);
  age = 360000;
  const stale = await storageOverview(fleet,bound);
  assert.equal(stale.evidence[0]?.state,'declared');
  assert.equal(stale.pools[0]!.free,null);
  assert(stale.servers.every(s => s.status === 'stale'));
  assert.deepEqual(calls,Array(8).fill('inventory'));
});

test('profiles report only observed chat options, never invent a slot count', async t => {
  const fake = new FakeLemonade();
  const url = await fake.start();
  const store = new Store(':memory:');
  t.after(async () => { await fake.stop(); store.close(); });
  const fleet = new Fleet(parseConfig({servers:[{id:'one',name:'One',url}]}),store);
  fake.models = [model('chat',{ctx:8192,options:{parallel_requests:3}}),model('other'),model('vector',{type:'embedding'})];
  assert.deepEqual(profiles(fleet)[0]!.models,[]);
  await fleet.nodes[0]!.poll();
  const active = profiles(fleet)[0]!.models;
  assert.equal(active.length,2);
  assert.equal(active.find(m => m.name === 'chat')?.parallel,3);
  assert.equal(active.find(m => m.name === 'chat')?.context,8192);
  assert.equal(active.find(m => m.name === 'other')?.parallel,null);
  assert.equal(store.changes(1).length,0);
});

test('block declarations stay separate from file shares and cannot create storage grants', async t => {
  const {store,fleet,row} = fixture();
  t.after(() => store.close());
  const lun = {...row, mode:'block', protocol:'iSCSI', pool:'lun01', path:'/vol/one'};
  const save = (...rows: unknown[])=>saveRegistry(fleet,{revision:0,rows},'demo');
  for(const entry of [{...lun,mode:'direct'}, {...lun,protocol:'SMB'}, {...lun,protocol:'Local'},
    {...lun,path:'\\\\host\\dir'}, {...lun,mode:'mixed',protocol:'FC'}]) assert.throws(()=>save(entry));
  assert.throws(()=>save(row,{...lun,pool:row.pool,root:'disk'}),/distinct/);
  const fc={...lun,pool:'lun02',protocol:'FC',path:'/vol/two'};
  save(row,lun,fc);
  const {rows,evidence}=await storageOverview(fleet);
  assert.deepEqual(evidence,[row,lun,fc].map(r=>({protocol:r.protocol,state:'declared',verified:false,at:null})));
  assert.deepEqual(rows,[row,lun,fc]);
  assert.ok(fleet.nodes.every(n=>!n.modelPlacement && !n.modelDownloads));
});
