import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { growth, maskCommand, NodeCollector, readProgress } from '../src/collector.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

let fake: FakeLemonade;
let store: Store;
let node: NodeCollector;
let now: number;
let url: string;
const wait = (seconds: number): void => { now += seconds * 1000; };

beforeEach(async () => {
  now = 1_800_000_000_000;
  fake = new FakeLemonade();
  store = new Store(':memory:');
  url = await fake.start();
  node = new NodeCollector({ id: 'n', name: 'N', url, alerts: [] }, store, 2, () => now);
});
afterEach(async () => { await fake.stop(); store.close(); });

test('multi-GPU capacity includes all devices and an incomplete total stays unknown', async () => {
  fake.gpus = [{ name: 'A', memory_total_gb: 8, memory_used_gb: 4 }, { name: 'B', memory_total_gb: 24, memory_used_gb: 10 }];
  await node.poll();
  assert.equal(node.state.gpuMemTotal, 32);
  assert.equal(node.state.meters.gpuMem, 14);
  assert.equal(node.state.gpuCapacity?.[1]?.total, 24);
  fake.gpus[1] = { name: 'B' };
  await node.poll();
  assert.equal(node.state.gpuMemTotal, null);
});

test('reads meters and models, and only ever sends GET', async () => {
  fake.models = [model('emb', { type: 'embedding', pinned: true, ctx: 32768 })];
  fake.stats = { cpu: 12, gpu: 80, npu: null, vram: 5.5, ram: 0.1, tps: 41 };
  await node.poll();
  assert.equal(node.state.online, true);
  assert.deepEqual(node.state.meters, { cpu: 12, gpu: 80, npu: null, gpuMem: 5.5, ram: 0.1, tps: 41, read: null, requests: 0 });
  assert.equal(node.state.gpuMemTotal, 64);
  assert.equal(node.state.models[0]!.contextTokens, 32768);
  assert.ok(fake.calls.length > 5);
  assert.deepEqual([...new Set(fake.calls.map((c) => c.method))], ['GET']);
});

test('does not ask for slots while the model is idle, because that would keep it loaded', async () => {
  fake.models = [model('emb')];
  for (let i = 0; i < 3; i++) { await node.poll(); wait(2); }
  assert.equal(fake.calls.filter((c) => c.path === '/v1/slots').length, 0);
  assert.equal(fake.models[0]!.lastUse, 1000);
});

test('does not ask for slots when the busy model is not the one they describe', async () => {
  fake.models = [model('recent', { lastUse: 9000 }), model('other', { lastUse: 10, busy: true })];
  await node.poll();
  assert.equal(fake.calls.filter((c) => c.path === '/v1/slots').length, 0);
});

test('does not ask for slots of a backend that has none', async () => {
  fake.models = [model('npu-chat', { busy: true, recipe: 'flm', device: 'npu' })];
  await node.poll();
  assert.equal(node.state.models[0]!.busy, true);
  assert.equal(fake.calls.filter((c) => c.path === '/v1/slots').length, 0);
});

test('shows the progress of a request being served', async () => {
  fake.models = [model('chat', { busy: true })];
  fake.slots = [{ is_processing: true, n_prompt_tokens: 100, n_prompt_tokens_processed: 30, n_prompt_tokens_cache: 20, next_token: [{ n_decoded: 0 }] }];
  await node.poll();
  assert.deepEqual(node.state.models[0]!.progress, { phase: 'reading', promptTokens: 100, promptDone: 50, written: 0 });
});

test('counts down to the idle unload once it has seen a use, and records it', async () => {
  fake.models = [model('emb')];
  await node.poll();
  assert.equal(node.state.models[0]!.unloadsIn, null, 'before any use is seen the idle time is not known');
  wait(2);
  fake.models[0]!.lastUse = 2000;
  await node.poll();
  assert.equal(node.state.models[0]!.unloadsIn, 300);
  wait(299);
  await node.poll();
  assert.equal(node.state.models[0]!.unloadsIn, 1);
  wait(2);
  fake.models = [];
  await node.poll();
  assert.deepEqual(store.countEvents('unloaded-idle', 0).map((e) => [e.model, e.n]), [['emb', 1]]);
});

test('an unload well before the deadline is not called idle', async () => {
  fake.models = [model('emb')];
  await node.poll();
  wait(2);
  fake.models[0]!.lastUse = 2000;
  await node.poll();
  wait(2);
  fake.models = [];
  await node.poll();
  assert.deepEqual(store.events(0).map((e) => e.kind), ['unloaded']);
});

test('no idle unload for a pinned model, nor when the server does not do it', async () => {
  fake.models = [model('pinned', { pinned: true }), model('exempt', { options: { auto_evict: false } })];
  await node.poll();
  assert.deepEqual(node.state.models.map((m) => m.unloadsWhenIdle), [false, false]);
});

test('a short embedding request is seen through the token counter that Lemonade leaves out of its totals', async () => {
  fake.models = [model('emb', { type: 'embedding' })];
  await node.poll();
  assert.equal(store.spans(0).filter((s) => s.kind === 'busy').length, 0);
  wait(2);
  fake.models[0]!.promptTokens = 600;
  await node.poll();
  assert.equal(node.state.models[0]!.readRate, 300);
  assert.equal(store.spans(0).filter((s) => s.kind === 'busy').length, 1);
});

test('records finished requests once', async () => {
  fake.models = [model('chat', { requests: 5 })];
  await node.poll();
  assert.equal(store.requests('n', 10).length, 0, 'what came before the first reading is not new');
  wait(2);
  Object.assign(fake.models[0]!, { requests: 7, promptTokens: 90, outputTokens: 33 });
  await node.poll();
  wait(2);
  await node.poll();
  const rows = store.requests('n', 10);
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0]!.count, rows[0]!.outputTokens, rows[0]!.tps], [2, 33, 40.5]);
});

test('goes offline at the second missed answer and comes back', async () => {
  await node.poll();
  fake.broken.add('/v1/health');
  await node.poll();
  assert.equal(node.state.online, true);
  await node.poll();
  assert.equal(node.state.online, false);
  assert.equal(node.state.meters.cpu, null, 'old figures are not shown as current');
  fake.broken.clear();
  wait(2);
  await node.poll();
  assert.equal(node.state.online, true);
  assert.deepEqual(store.events(0).map((e) => e.kind), ['online', 'offline']);
});

test('a missing route leaves its figures unknown, not zero', async () => {
  fake.broken.add('/v1/system-stats');
  await node.poll();
  assert.equal(node.state.online, true);
  assert.equal(node.state.meters.gpu, null);
});

test('sends the API key, says when it is refused, and keeps the server settings out of the state', async () => {
  fake.apiKey = 'k';
  await node.poll();
  assert.match(node.state.error!, /API key/);
  const other = new NodeCollector({ id: 'm', name: 'M', url, alerts: [], apiKey: 'k' }, store, 2, () => now);
  await other.poll();
  assert.equal(other.state.online, true);
  assert.ok(!JSON.stringify(other.state).includes('must-not-leak'));
});

test('lists only the models that are on disk, and reads them again when they change', async () => {
  fake.onDisk = [{ id: 'a', size: 1, labels: ['embeddings'] }, { id: 'b', size: 2, labels: [], downloaded: false }];
  await node.poll();
  assert.deepEqual(node.catalog.map((m) => [m.name, m.type, m.sizeGb]), [['a', 'embedding', 1]]);
  fake.onDisk = [];
  await node.poll();
  assert.equal(node.catalog.length, 1);
  fake.generation = 2;
  await node.poll();
  assert.equal(node.catalog.length, 0);
});

test('tells an NPU that no backend can use from one that some backend can', async () => {
  const read = async (npuBackends: Record<string, string>): Promise<boolean> => {
    fake.npu = true;
    fake.npuBackends = npuBackends;
    const n = new NodeCollector({ id: 'x', name: 'X', url, alerts: [] }, store, 2, () => now);
    await n.poll();
    assert.equal(n.state.hasNpu, true);
    return n.state.npuUsable;
  };
  assert.equal(await read({ flm: 'unsupported', whispercpp: 'unsupported' }), false);
  assert.equal(await read({ flm: 'installable', whispercpp: 'unsupported' }), true);
  assert.equal(await read({}), true, 'nothing said is not a no');
});

test('adds up the work of all models, and does not call zero what a backend does not tell', async () => {
  fake.models = [model('emb', { promptTokens: 100 }), model('chat', { promptTokens: 50 }), model('npu', { recipe: 'flm', device: 'npu', busy: true })];
  await node.poll();
  Object.assign(fake.models[0]!, { promptTokens: 300, running: 2, waiting: 3 });
  fake.models[1]!.promptTokens = 150;
  wait(2);
  await node.poll();
  assert.equal(node.state.meters.read, 150);
  assert.equal(node.state.meters.requests, 6, '2 running, 3 waiting, and 1 on the NPU, whose backend does not count them');
  fake.models = [fake.models[2]!];
  wait(2);
  await node.poll();
  assert.equal(node.state.meters.read, null);
  fake.models = [];
  wait(2);
  await node.poll();
  assert.deepEqual([node.state.meters.read, node.state.meters.requests], [0, 0]);
});

test('records an answer of a model that came and went between two readings', async () => {
  fake.past = [model('before', { requests: 7 })];
  await node.poll();
  wait(2);
  await node.poll();
  assert.deepEqual(store.requests('n', 9), [], 'what was counted before the console started is not new');
  fake.past.push(model('quick', { requests: 1, outputTokens: 20, tps: 87.6 }));
  wait(2);
  await node.poll();
  wait(2);
  await node.poll();
  assert.deepEqual(store.requests('n', 9).map((r) => [r.model, r.count, r.outputTokens, r.tps]), [['quick', 1, 20, 87.6]]);
  assert.ok(store.spans(0).some((x) => x.model === 'quick' && x.kind === 'busy'));
  // The server restarts and counts from zero: one more answer is one, not a negative or a repeated number.
  fake.past = [model('before', { requests: 1, tps: 5 })];
  wait(2);
  await node.poll();
  assert.deepEqual(store.requests('n', 9).map((r) => [r.model, r.count]), [['before', 1], ['quick', 1]]);
});

test('describes the server and the engine of each model, and keeps the description when one reading fails', async () => {
  const info = (version: string): Record<string, unknown> => ({
    Processor: 'AMD Ryzen AI 9 HX 470 w/ Radeon 890M', model_storage: { free_bytes: 40, total_bytes: 100, path: '/private' },
    devices: { cpu: { cores: 12, threads: 24 }, amd_gpu: [{ available: true, integrated: true, name: 'AMD Radeon Graphics (gfx1150)', family: 'gfx1150' }], amd_npu: { available: true, family: 'XDNA2', tops_max_int: 58 } },
    recipes: { llamacpp: { backends: { vulkan: { state: 'installed', version } } } },
  });
  fake.info = info('b1');
  await node.poll();
  const s = node.state.specs!;
  assert.deepEqual([s.cpu, s.cores, s.gpus, s.npuFamily, s.diskFree], ['AMD Ryzen AI 9 HX 470', 12, [{ name: 'AMD Radeon 890M', family: 'gfx1150' }], 'XDNA 2', 40]);
  assert.ok(!JSON.stringify(node.state).includes('/private'));
  assert.ok(!JSON.stringify(node.state).includes('58'), 'the TOPS are a theoretical figure of the driver, not a measure: not shown')
  // The engine was updated, then a model was loaded on it: its version is the new one at once.
  fake.info = info('b2');
  fake.models = [model('emb')];
  wait(2);
  await node.poll();
  assert.equal(node.state.models[0]!.engine?.version, 'b2');
  fake.broken.add('/v1/system-info');
  wait(600);
  await node.poll();
  assert.equal(node.state.specs?.cpu, 'AMD Ryzen AI 9 HX 470');
  assert.equal(node.state.hasNpu, true);
});

test('helpers', () => {
  assert.equal(growth(10, 15), 5);
  assert.equal(growth(10, 3), 3);
  assert.equal(readProgress([{ is_processing: false }]), null);
  assert.deepEqual(maskCommand(['srv', '--api-key', 'abc', '--ctx-size', '8', '--hf-token=xyz']), ['srv', '--api-key', '***', '--ctx-size', '8', '--hf-token=***']);
});
