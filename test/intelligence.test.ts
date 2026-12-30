import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Models } from '../src/models.ts';
import { Probes } from '../src/probes.ts';
import { Store } from '../src/store.ts';
import type { Binding } from '../src/agent-client.ts';
import type { intelligence } from '../src/intelligence.ts';

const url = 'http://localhost';
const revision = 'a'.repeat(40), sha256 = 'b'.repeat(64), repo = 'models--team--chat';
const root = '/private/path/' + repo + '/snapshots/' + revision + '/';
const file = (name: string, type = 'main') => ({ type, present: true, path: root + name });
const model = (id: string, ...checkpoint_status: unknown[]) => ({
  id, downloaded: true, checkpoint_status, size: 2, recipe: 'llamacpp', labels: ['chat'], private: 'do-not-emit',
});
function report(node = 'alpha') {
  return { node, at: Date.now(), kind: 'view', volume: 'pool', platform: 'linux', truncated: false,
    shared: { free: 8e9, total: 10e9 }, local: { free: 3e9, total: 4e9 },
    memory: { scope: 'container', free: 1e9, total: 3e9, available: null },
    entries: [{ repo, linked: true, location: 'shared' }],
    models: [{ model: 'chat', repo, location: 'shared', sha256 }], reads: true, moves: true, extra: 'do-not-emit' };
}
function fixture(t: TestContext, data: unknown[], reports = [report()]) {
  const store = new Store(':memory:');
  const config = parseConfig({ servers: ['alpha','bravo'].map((id,i) => ({ id, name: id, url: i ? url + ':9000' : url })) });
  for (const server of config.servers) Object.assign(server,{ modelPlacement: true, commands: true });
  const fleet = new Fleet(config,store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const n = fleet.nodes[0]!;
  let fresh = true;
  for (const peer of fleet.nodes) {
    Object.defineProperty(peer,'fresh',{ get: () => fresh });
    Object.assign(peer.state,{ lastSeen: Date.now(), online: true });
  }
  const calls: string[] = [];
  t.mock.method(globalThis,'fetch',async (path: string, init: RequestInit) => {
    calls.push(path);
    assert.equal(init?.method ?? 'GET','GET');
    if (path === url + '/v1/models?include_paths=true') return Response.json({ data });
    if (path === url + '/v1/models') return Response.json({ data });
    if (path === url + '/v1/system-info') return Response.json({ recipes: { llamacpp: { backends: { cpu: { state: 'installed' } } } } });
    if (path === url + '/v1/downloads') return Response.json([]);
    throw Error('do-not-emit');
  });
  const bindings: Binding[] = reports.map((r,i) => ({ node: r.node, url: config.servers[i]!.url, repositories: [],
    call: async action => { calls.push(action); assert.equal(action,'inventory'); return r as never; } }));
  const service = new Models(fleet,new Probes(fleet),[],bindings);
  const input = { node: 'alpha', url, action: 'intelligence' };
  const read = () => service.request(input,'admin') as Promise<Awaited<ReturnType<typeof intelligence>>>;
  return { n, fleet, store, calls, service, read, input, stale: () => { fresh = false; } };
}

test('storage intelligence groups shared IDs, preserves local volumes and isolates memory scope', async t => {
  const a = report(), b = report('bravo');
  b.shared.free = 7e9;
  b.memory.scope = 'host';
  const { read, calls, service, input } = fixture(t,[model('chat',file('chat.gguf'))],[a,b]);
  const result = await read();
  assert.equal(result.volumes.filter(v => v.kind === 'local').length,2);
  assert.equal(result.volumes.filter(v => v.kind === 'shared').length,1);
  assert.equal(result.volumes.find(v => v.id === 'pool')?.free,7e9);
  assert.equal(result.nodes[0]?.scope,'container');
  assert.equal(result.nodes[0]?.memory.available,null);
  assert.equal(result.nodes[1]?.scope,'host');
  assert.equal(result.models[0]?.location,'shared');
  assert.equal(result.models[0]?.advisor.eligible,true);
  assert.equal(result.models[0]?.advisor.fits,null);
  assert(!JSON.stringify(result).includes('do-not-emit'));
  assert.equal(calls.filter(x => x === 'inventory').length,2);
  const inspect = await service.request({ ...input, action: 'inspect', intelligence: true },'admin') as {intelligence: typeof result};
  assert.deepEqual(inspect.intelligence.models,result.models);
  assert(calls.every(x => ['inventory',url+'/v1/models?include_paths=true',url+'/v1/downloads',url+'/v1/system-info'].includes(x)));
  b.shared.total = 20e9;
  assert.equal((await read()).volumes.find(v => v.id === 'pool')?.conflict,true);
});

test('inventory groups exact checkpoint aliases, protects paths and refuses partial or accessory bundles', async t => {
  const { read } = fixture(t,[
    model('chat',file('chat.gguf')),model('Chat',file('chat.gguf')),model('different',file('Chat.gguf')),
    model('split',file('part-00001-of-00002.gguf')),model('multi',file('x.gguf'),file('p.gguf','mmproj')),
    model('other',file('x.onnx')),model('missing',{ ...file('gone.gguf'),present: false }),
    model('unknown'),model('invalid',{ ...file('secret.gguf'),path: '/private/path/../secret.gguf' }),
    { id: 'away', downloaded: false },model('windows',{ ...file('x.gguf'),path: 'D:\\private\\path\\x.gguf' }),
  ]);
  const result = await read();
  assert.deepEqual(result.models.map(m => m.state),['single','single','single','split','multi','unsupported','missing','unknown','unknown','single']);
  const chat = result.models[0]!;
  assert.deepEqual(chat.aliases,['Chat']);
  assert.equal(chat.revision,revision);
  assert.equal(chat.advisor.eligible,false);
  assert.equal(result.models[3]?.files[0]?.parts,2);
  assert(!result.models.some(m => m.advisor.eligible));
  assert.doesNotMatch(JSON.stringify(result),/private|secret|\.gguf|do-not-emit/);
});

test('production, unresolved operations, pressure, grants and stale samples cannot recommend execution', async t => {
  const a = report();
  const { read, store, n, stale } = fixture(t,[model('chat',file('chat.gguf'))],[a]);
  const advice = async () => (await read()).models[0]!.advisor;
  n.state.production = 'protected';
  assert.equal((await advice()).status,'blocked');
  n.state.production = null;
  store.saveSettings({ pendingStorageSwitch: { node: 'bravo' } },Date.now(),[]);
  assert.equal((await read()).pending,true);
  assert.equal((await advice()).eligible,false);
  store.saveSettings({ pendingStorageSwitch: null },Date.now(),[]);
  a.moves = 'true' as never;
  assert.equal((await advice()).eligible,false);
  a.moves = true;
  a.at -= 3600000;
  assert.equal((await read()).nodes[0]?.agent,'stale');
  assert.equal((await advice()).eligible,false);
  a.at = Date.now();
  a.local.free = 1;
  assert.equal((await advice()).eligible,false);
  stale();
  assert.equal((await read()).stale,true);
});

test('inference cohorts distinguish reads, cold loads, fingerprints, caps, profiles and copy payback', async t => {
  const { n, store, read } = fixture(t,[model('chat',file('chat.gguf'))]);
  const endpoint = n.endpointId;
  const sample = { endpoint, digest: sha256, profile: 'MoE', fingerprint: 'runtime', tokens: 64,
    location: 'local', duration: 1000, ttft: 100 };
  const log = (data: object, action = 'benchmark') => store.modelOperation('alpha',action,'chat','Admin',data);
  log({ endpoint, target: 'local', seconds: 2.5, copied: true, status: 'switched', sha256 },'switch');
  log({ endpoint, location: 'shared', status: 'measured', mbps: 250, p95ms: 4, path: '/private/path' },'read');
  log({ endpoint, location: 'local', duration: 10 },'load');
  for (const mismatch of [{ tokens: 15 }, { tokens: 32 }, { ttft: null }, { fingerprint: 'old' },
    { profile: 'different' }, { digest: 'c'.repeat(64) }, { endpoint: 'replaced' }]) log({ ...sample,...mismatch });
  for (let i=0; i<16; i++) log(sample);
  for (let i=0; i<2; i++) log({ ...sample, location: 'shared', duration: 2000 });
  assert.equal((await read()).benchmarks[0]?.result,null);
  log({ ...sample, location: 'shared', duration: 2000 });
  const result = await read();
  const group = result.benchmarks[0]!;
  assert.equal(group.included,18);
  assert.equal(group.local,15);
  assert.equal(group.shared,3);
  assert.equal(group.excluded.length,7);
  assert.equal(group.reads.length,1);
  assert.equal(group.coldLoadMs,null);
  assert.equal(result.models[0]?.advisor.status,'measured');
  assert.equal(result.models[0]?.advisor.payback,3);
  assert.equal(result.models[0]?.advisor.performance,'local');
  assert.equal(result.models[0]?.advisor.storageSaving,'shared');
  assert.doesNotMatch(JSON.stringify(result),/private|replaced/);
  n.state.models.push({ name: 'chat', launch: [], contextTokens: 4096, type: 'llm', recipe: 'llamacpp',
    device: 'gpu', engine: null, status: 'ready', pinned: false, busy: false, memoryGb: null, idleSeconds: 0,
    unloadsIn: null, unloadsWhenIdle: false, readRate: 0, running: 0, waiting: 0, progress: null });
  const changed = await read();
  assert.equal(changed.benchmarks[0]?.result,null);
  assert.equal(changed.models[0]?.advisor.eligible,false);
});

test('missing agents keep reported volumes separate unless the operator supplied a common ID', async t => {
  const { fleet, n, read, calls, stale } = fixture(t,[model('chat',file('chat.gguf'))],[]);
  const a = await read();
  assert.equal(a.volumes.length,2);
  assert(a.nodes.every(x => x.agent === 'missing' && x.scope === 'unknown'));
  assert.equal(a.models[0]?.location,'unknown');
  assert.equal(a.models[0]?.advisor.eligible,false);
  for (const peer of fleet.nodes) Object.defineProperty(peer,'modelVolume',{ value: 'pool' });
  assert.equal((await read()).volumes.length,1);
  n.catalog = [{ name: 'cached', type: 'llm', recipe: 'llamacpp', sizeGb: 1, pinned: false, loadable: true, npu: false }];
  stale();
  calls.length = 0;
  const offline = await read();
  assert(offline.inventoryError);
  assert.equal(offline.models[0]?.model,'cached');
  assert.equal(offline.models[0]?.state,'unknown');
  assert.equal(offline.volumes[0]?.free,null);
  assert.deepEqual(calls,[]);
});

test('inventory failures are isolated and do not disclose error bodies or enable actions', async t => {
  const a = report();
  a.volume = '/private/path';
  const { n, read, service, input } = fixture(t,[],[a]);
  n.checkpointInventory = async () => { throw Error('/private/path'); };
  const result = await read();
  assert.equal(result.nodes[0]?.agent,'offline');
  assert(result.inventoryError);
  assert.doesNotMatch(JSON.stringify(result),/private/);
  await assert.rejects(service.request({ ...input,url: 'http://other' },'admin'),/Refresh/);
});

test('only explicit intelligence requests fetch checkpoint paths and never submit operations', async t => {
  const { service, calls, input, store } = fixture(t,[model('chat',file('chat.gguf'))]);
  await service.request({ ...input, action: 'inspect' },'admin');
  assert.deepEqual(calls,['inventory']);
  calls.length = 0;
  const result = await service.request({ ...input, action: 'intelligence', model: 'chat', target: 'local',
    confirm: 'alpha', reads: true, moves: true, url },'admin');
  assert(result);
  assert.equal(calls.filter(x => x.includes('include_paths')).length,1);
  assert.equal(store.modelOperations('alpha').length,0);
});

test('ambiguous model IDs and contradictory repository evidence never authorize review', async t => {
  const a = report();
  const data = [model('chat',file('first.gguf')),model('chat',file('second.gguf'))];
  const { read } = fixture(t,data,[a]);
  assert((await read()).models.every(m => !m.advisor.eligible));
  data.pop();
  a.entries[0]!.location = 'local';
  const conflicting = (await read()).models[0]!;
  assert.equal(conflicting.location,'unknown');
  assert.equal(conflicting.advisor.status,'blocked');
  a.entries.length = 0;
  assert.equal((await read()).models[0]?.advisor.eligible,false);
});

test('missing files and split families cannot inherit a recommendation from an older single-file mapping', async t => {
  const { n, read, store } = fixture(t,[model('chat',file('chat-00001-of-00003.gguf'))]);
  for (const location of ['shared','local']) {
    for (let i=0; i<3; i++) store.modelOperation('alpha','benchmark','chat','Admin',{
      location, endpoint: n.endpointId, digest: sha256, profile: 'MoE', fingerprint: 'runtime', tokens: 64,
      duration: 1000, ttft: 100,
    });
  }
  const result = await read();
  assert.equal(result.models[0]?.advisor.status,'blocked');
  assert.equal(result.models[0]?.advisor.performance,null);
  assert.equal(result.models[0]?.advisor.balanced,null);
  assert.equal(result.models[0]?.advisor.storageSaving,null);
});

test('declared IDs cannot supply capacity to stale agent shares or mask conflicting capacity', async t => {
  const agent = report();
  agent.at -= 3600000;
  const { read, fleet } = fixture(t,[model('chat',file('chat.gguf'))],[agent]);
  const peer = fleet.nodes[1]!;
  Object.defineProperty(peer,'modelVolume',{ value: 'pool' });
  const { readSpecs } = await import('../src/specs.ts');
  peer.state.specs = readSpecs({ model_storage: { free_bytes: 123, total_bytes: 456 } });
  const { volumes } = await read();
  const share = volumes.find(v => v.kind === 'shared')!;
  const declared = volumes.find(v => v.kind === 'reported')!;
  assert(share.stale && share.conflict);
  assert.equal(share.free,null);
  assert.equal(declared.free,123);
  assert(declared.conflict);
  assert.notEqual(share.id,declared.id);
  agent.at = Date.now();
  assert.equal((await read()).volumes.find(v => v.kind === 'shared')?.free,8e9);
});

test('protected servers refuse inference and legacy switches before any backend call', async t => {
  const { n, service, input, calls } = fixture(t,[]);
  n.state.production = 'protected';
  for (const action of ['benchmark','move','switch','read']) {
    await assert.rejects(service.request({ ...input, action, confirm: 'alpha', model: 'chat',
      location: 'local', profile: 'demo' },'admin'),/production/i);
  }
  assert.deepEqual(calls,[]);
});

test('expired and future-dated agent reports cannot authorize plans, reads or switches', async t => {
  const a = report();
  const { service, input, calls } = fixture(t,[model('chat',file('chat.gguf'))],[a]);
  for (const offset of [-3600000,3600000]) {
    a.at = Date.now()+offset;
    for (const action of ['cachePlan','read','switch']) {
      await assert.rejects(service.request({ ...input, action, model: 'chat', confirm: 'alpha' },'admin'),/stale/i);
    }
  }
  assert(calls.every(x => x === 'inventory'));
});

test('runtime comparison tolerates missing launch data and a failed peer agent', async t => {
  const b = report('bravo');
  b.volume = '/invalid';
  const { n, read } = fixture(t,[model('chat',file('chat.gguf'))],[report(),b]);
  n.state.models.push({ name: 'chat', type: 'llm', recipe: 'llamacpp', status: 'ready' } as typeof n.state.models[number]);
  const result = await read();
  assert.equal(result.nodes[1]?.agent,'offline');
  assert.equal(result.nodes[0]?.agent,'ready');
  assert.equal(result.models[0]?.advisor.workload,'loaded');
  assert.equal(result.models[0]?.advisor.eligible,false);
  assert.equal(result.benchmarks[0]?.included,0);
});

test('a production designation during benchmark preflight cancels the request before inference', async t => {
  const { n, service, input } = fixture(t,[],[]);
  n.state.models.push({ name: 'chat', type: 'llm', recipe: 'llamacpp', status: 'ready' } as typeof n.state.models[number]);
  let sent = false;
  n.residents = async () => {
    n.state.production = 'protected';
    return { places: {}, loaded: [{ name: 'chat', type: 'llm', recipe: 'llamacpp', pinned: false, device: 'gpu',
      lastUse: 0, helper: false, busy: false, ready: true }] };
  };
  n.inference = async () => { sent = true; throw Error('Unexpected request'); };
  await assert.rejects(service.request({ ...input, action: 'benchmark', model: 'chat', confirm: 'alpha',
    location: 'local', profile: 'demo' },'admin'));
  assert.equal(sent,false);
});
