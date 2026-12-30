import assert from 'node:assert/strict';
import { test } from 'node:test';
import { backendCatalog } from '../src/specs.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Store } from '../src/store.ts';
import { Probes } from '../src/probes.ts';
import { Models, comparePlacement } from '../src/models.ts';

const recipes = {
  llamacpp: { backends: { cpu: { state: 'installed' } } },
  strata: { backends: { system: { state: 'installed' } } },
};

test('placement requires matched repeated measurements and accounts for copy time', () => {
  const sample = (location: string, duration: number, profile = 'MoE') => ({
    location, duration, profile, ttft: 100, tokens: 64, fingerprint: 'same',
  });
  const a = sample('shared', 2000), b = sample('local', 1000);
  assert.equal(comparePlacement([a, b], 2), null);
  assert.equal(comparePlacement([a,a,a,b,b,sample('local',1000,'other')], 2), null);
  assert.equal(comparePlacement([a,a,a,b,b,{ ...b, tokens: 32 }], 2), null);
  const result = comparePlacement([a,a,a,b,b,sample('local',8000)], 2.2)!;
  assert.equal(result.fastest, 'local');
  assert.equal(result.payback, 3);
  assert.equal(result.local.duration, 1000);
});

test('server owned downloads recheck capacity, permissions and volume, with no arbitrary payloads', async t => {
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: 'http://localhost' }] });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const service = new Models(fleet, new Probes(fleet), []);
  const n = fleet.nodes[0]!;
  Object.defineProperty(n, 'fresh', { get: () => true });
  const input = { node: 'alpha', action: 'pull', model: 'chat', confirm: 'Alpha', url: 'http://localhost',
    volume: 'pool', size: 2, checkpoint: 'ignore' };
  let free = 1, running = false;
  const sent: unknown[] = [];
  const job = { type: 'model', id: 'model:chat', status: 'downloading', model_name: 'chat', running: true };
  n.downloads = async () => running ? [job] : [];
  n.storageFree = async () => free;
  n.backendCatalog = async () => backendCatalog({ recipes });
  n.modelLibrary = async () => [{ name: 'chat', type: 'llm', size: 2, recipe: 'llamacpp', installed: false, pinned: false, eligible: true }];
  n.backendRequest = async (path, data) => { sent.push([path, data]); return job; };
  await assert.rejects(service.request(input, 'admin'), /permission/i);
  Object.defineProperties(n, { modelDownloads: { value: true }, modelVolume: { value: 'pool' } });
  await assert.rejects(service.request(input, 'admin'), /space/i);
  free = 10e9;
  for (const fields of [{ model: 'missing' }, { size: 3 }, { volume: 'other' }, { confirm: '' }, { url: 'http://other' }]) {
    await assert.rejects(service.request({ ...input, ...fields }, 'admin'));
  }
  await service.request(input, 'admin');
  assert.deepEqual(sent, [['/v1/pull', { model_name: 'chat', stream: true, subscribe: false, do_not_upgrade: true }]]);
  running = true;
  await assert.rejects(service.request(input, 'admin'));
  await service.request({ ...input, action: 'pause', job: job.id }, 'admin');
  assert.deepEqual(sent.at(-1), ['/v1/downloads/control', { id: job.id, action: 'pause' }]);
  assert.equal(store.modelOperations('alpha')[0]?.who, 'admin');
  assert.equal(fleet.busy.size, 0);
});

test('model catalog, job transport and placement benchmark work through the collector without a live server', async t => {
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: 'http://localhost' }] });
  Object.assign(config.servers[0]!, { commands: true, modelDownloads: true });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); });
  let rx = 10;
  const service = new Models(fleet, new Probes(fleet), [], [{ node: 'alpha', url: 'http://localhost', repositories: ['org/away'],
    call: async action => (action === 'inventory' ? { ...inventoryReply(), models: [{ ...inventoryReply().models[0], location: 'local' }] } :
      { location: 'local', sha256: 'a'.repeat(64), counters: { rx: rx += 10, faults: null, disk: 1 } }) as never }]);
  const n = fleet.nodes[0]!;
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    const path = url.slice('http://localhost'.length);
    calls.push(path);
    if (path === '/v1/health') return Response.json({ version: 'test', all_models_loaded: [
      { model_name: 'chat', recipe: 'strata', type: 'llm', status: 'ready', is_busy: false, recipe_options: { ctx_size: 4096 } },
    ] });
    if (path.startsWith('/v1/models')) return Response.json({ data: [
      { id: 'chat', downloaded: true, recipe: 'strata', size: 2 },
      { id: 'away', downloaded: false, recipe: 'llamacpp', size: 1, checkpoint: 'org/away:q4' },
      { id: 'user.x', downloaded: false, recipe: 'llamacpp', size: 1 },
    ] });
    if (path === '/v1/system-info') return Response.json({ recipes, model_storage: { free_bytes: 10e9 } });
    if (path === '/v1/downloads') return Response.json([]);
    if (path === '/v1/pull') {
      assert.deepEqual(JSON.parse(String(init.body)), { model_name: 'away', stream: true, subscribe: false, do_not_upgrade: true });
      return Response.json({ type: 'model', id: 'model:away', model_name: 'away', status: 'downloading', running: true });
    }
    if (path === '/v1/chat/completions') {
      assert.equal(JSON.parse(String(init.body)).max_tokens, 64);
      return new Response('data: {"choices":[{"delta":{"content":"1"},"finish_reason":"length"}],"usage":{"completion_tokens":64}}\n\ndata: [DONE]\n');
    }
    return Response.json({});
  });
  await n.poll();
  const base = { node: 'alpha', url: 'http://localhost', confirm: 'Alpha', volume: null };
  const request = (input: object) => service.request({ ...base, ...input }, 'Ada');
  assert.equal((await n.modelLibrary())[2]?.eligible, false);
  assert.ok(calls.includes('/v1/models?show_all=true'));
  await request({ action: 'pull', model: 'away', size: 1 });
  const probe = { action: 'benchmark', model: 'chat', location: 'local', profile: 'Layered MoE' };
  await assert.rejects(request({ ...probe, location: 'shared' }),/mapping changed/);
  await request(probe);
  assert.deepEqual(store.modelOperations('alpha')[0]?.data.io,{ rx: 10, faults: null, disk: null });
  assert.equal(store.modelOperations('alpha')[0]?.data.tokens, 64);
  await assert.rejects(request(probe), /last minute/);
  assert.equal(calls.filter(p => p === '/v1/chat/completions').length, 1);
  assert(!calls.includes('/v1/load'));
});

test('model API uses the administrator gate and hides deployment paths', async t => {
  const { Readable } = await import('node:stream');
  const { createApp } = await import('../src/http.ts');
  const { Settings } = await import('../src/settings.ts');
  const { Access } = await import('../src/access.ts');
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: 'http://localhost' }] });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const settings = new Settings(store, fleet, config, {});
  const access = new Access(store);
  const admin = await access.setup({ name: 'Ada', password: 'testing only', code: access.setupCode }, '', '');
  await access.add({ name: 'Sam', password: 'testing only', role: 'viewer' }, access.visitor(admin)!);
  const viewer = await access.login({ name: 'Sam', password: 'testing only' }, '', '');
  const server = createApp(fleet, [], settings, access);
  t.after(async () => { server.emit('close'); await fleet.drain(); store.close(); });
  const request = (session: string, action = 'inspect') => new Promise<number>(resolve => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ node: 'alpha', url: 'http://localhost', action }))]), {
      socket: {}, method: 'POST', url: '/api/v1/settings/models',
      headers: { host: 'localhost', cookie: 'fleet_session=' + session, 'content-type': 'application/json' },
    });
    server.emit('request', req, { setHeader() {}, writeHead(code: number) { return { end() { resolve(code); } }; } });
  });
  assert.equal(await request(''), 401);
  assert.equal(await request(viewer), 403);
  assert.equal(await request(admin), 200);
  assert.equal(await request('', 'intelligence'), 401);
  assert.equal(await request(viewer, 'intelligence'), 403);
  assert.equal(await request(admin, 'intelligence'), 200);
});

test('after restart the download watcher checks the catalog and never resubmits a job', async t => {
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: 'http://localhost' }] });
  config.servers[0]!.modelDownloads = true;
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const n = fleet.nodes[0]!;
  Object.defineProperty(n, 'fresh', { get: () => true });
  let installed = false, pulls = 0;
  n.storageFree = async () => 10e9;
  n.backendCatalog = async () => backendCatalog({ recipes });
  n.modelLibrary = async () => [{ name: 'chat', type: 'llm', size: 2, recipe: 'llamacpp', installed, pinned: false, eligible: !installed }];
  n.downloads = async () => [];
  n.backendRequest = async () => {
    pulls++;
    return { type: 'model', id: 'model:chat', status: 'downloading', model_name: 'chat', running: true };
  };
  await new Models(fleet, new Probes(fleet), []).request({ node: 'alpha', url: 'http://localhost',
    volume: null, confirm: 'Alpha', action: 'pull', model: 'chat', size: 2 }, 'Ada');
  installed = true;
  const restarted = new Models(fleet, new Probes(fleet), []);
  await restarted.tick();
  assert.equal(store.modelOperations('alpha')[0]?.data.status, 'verified');
  assert.equal(pulls, 1);
});

test('temporary llama.cpp context and parallel slots must match the reviewed memory warning', async t => {
  const { Commands } = await import('../src/commands.ts');
  const config = parseConfig({ servers: [{ id: 'alpha', url: 'http://localhost' }] });
  config.servers[0]!.commands = true;
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const commands = new Commands(fleet);
  const n = fleet.nodes[0]!;
  n.residents = async () => ({ loaded: [], places: { llm: 1 } });
  Object.defineProperty(n, 'fresh', { value: true });
  n.backendCatalog = async () => backendCatalog({ recipes });
  n.diskModels = async () => [{ name: 'chat', recipe: 'llamacpp', sizeGb: 1, type: 'llm', loadable: true, pinned: false, npu: false }];
  const sent: unknown[] = [];
  n.order = async (_, data) => { sent.push(data); };
  const options = { ctx_size: 4096, parallel_requests: 2 };
  const plan = await commands.plan('alpha', 'load', 'chat', undefined, options);
  assert.match(plan.warnings.join(' '), /4096.*2/);
  const base = { node: 'alpha', action: 'load', model: 'chat', warnings: plan.warnings };
  await assert.rejects(commands.run({ ...base, options: { ctx_size: 8192 } }, 'Ada'));
  await assert.rejects(commands.run({ ...base, options: { ...options, save_options: true } }, 'Ada'));
  await commands.run({ ...base, options }, 'Ada');
  assert.deepEqual(sent, [{ model_name: 'chat', ...options, save_options: false }]);
});

test('replacing a server at the same ID invalidates historical placement advice', async t => {
  const config = parseConfig({ servers: [{ id: 'alpha', url: 'http://localhost' }] });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const service = new Models(fleet, new Probes(fleet), []);
  for (const location of ['shared','local']) {
    for (let i = 0; i < 3; i++) store.modelOperation('alpha', 'benchmark', 'chat', 'Ada', {
      location, duration: location === 'local' ? 1000 : 2000, ttft: 100, tokens: 64,
      profile: 'same', fingerprint: 'same', endpoint: fleet.nodes[0]!.endpointId, digest: null,
    });
  }
  const summary = async (url: string) => service.request({ node: 'alpha', action: 'summary', url }, 'Ada');
  assert.match(JSON.stringify(await summary('http://localhost')), /fastest/);
  fleet.configure([{ ...config.servers[0]!, url: 'http://localhost:9000' }], 2);
  assert.doesNotMatch(JSON.stringify(await summary('http://localhost:9000')), /fastest/);
});

test('repository policy checks every checkpoint and refuses stale eligibility at pull time', async t => {
  const { repositories, bindings } = await import('../src/agent-client.ts');
  assert.deepEqual(repositories({ checkpoints: { main: 'org/chat:q4', vision: 'org/eyes' } }), ['org/chat','org/eyes']);
  assert.deepEqual(repositories({ checkpoint: '/local/private' }), []);
  assert.deepEqual(repositories({ checkpoint: 'org/eyes', checkpoints: { main: 'org/chat' } }), ['org/chat','org/eyes']);
  assert.deepEqual(repositories({ checkpoints: { main: 'org/chat', extra: null } }), []);
  const url = 'http://localhost';
  const store = new Store(':memory:');
  const fleet = new Fleet(parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url }] }),store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const n = fleet.nodes[0]!;
  Object.defineProperties(n,{ fresh: { value: true }, modelDownloads: { value: true } });
  const service = new Models(fleet,new Probes(fleet),[],bindings([{ node: 'alpha', url, repositories: ['org/chat'] }]));
  let allowed = true;
  n.backendCatalog = async () => backendCatalog({ recipes });
  n.modelLibrary = async () => [{ name: 'chat', type: 'llm', size: 2, recipe: 'llamacpp', installed: false,
    pinned: false, eligible: true, repositories: allowed ? ['org/chat'] : ['org/chat','org/eyes'] }];
  n.storageFree = async () => 10e9;
  n.downloads = async () => [];
  const input = { node: 'alpha', model: 'chat', confirm: 'Alpha', url, volume: n.modelVolume, size: 2 };
  const library = async () => (await service.request({ ...input, action: 'library' },'admin') as {items: {eligible:boolean}[]}).items[0]!.eligible;
  assert(await library());
  allowed = false;
  assert(!await library());
  await assert.rejects(service.request({ ...input, action: 'pull' },'admin'), /catalog|policy/);
});

function inventoryReply() {
  return { node: 'alpha', kind: 'direct', at: Date.now(), platform: 'linux', volume: 'pool',
    memory: { scope: 'container', total: 1e9, free: 1e8, available: null }, local: null,
    shared: { type: 1, total: 1e11, free: 1e10 }, entries: [] as object[], truncated: false,
    models: [{ model: 'chat', repo: 'models--org--chat', location: 'shared', sha256: 'a'.repeat(64) }] };
}

test('inventory projects known fields and rejects linked, mapped, mixed and ambiguous pulls', async t => {
  const url = 'http://localhost', node = 'alpha';
  const store = new Store(':memory:');
  const fleet = new Fleet(parseConfig({ servers: [{ id: node, name: 'Alpha', url }] }),store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const n = fleet.nodes[0]!;
  Object.defineProperties(n,{ fresh: { value: true }, modelDownloads: { value: true } });
  const report = { ...inventoryReply(), reads: 'false', moves: 1, privatePath: 'not-for-ui' };
  const service = new Models(fleet,new Probes(fleet),[],[{ node,url,repositories: ['org/away','org/chat'],
    call: async () => report as never }]);
  const input = { node, url, model: 'away', size: 2, confirm: 'Alpha', volume: null };
  const result = await service.request({ ...input, action: 'storage' },'admin') as {agent: Record<string,unknown>};
  assert.equal(result.agent.reads,false);
  assert.equal(result.agent.moves,false);
  assert(!JSON.stringify(result).includes('not-for-ui'));
  let name = 'org/chat';
  n.backendCatalog = async () => backendCatalog({ recipes });
  n.modelLibrary = async () => [{ name: 'away', type: 'llm', size: 2, recipe: 'llamacpp', installed: false,
    pinned: false, eligible: true, repositories: [name] }];
  n.storageFree = async () => 10e9;
  n.downloads = async () => [];
  const pull = () => service.request({ ...input, action: 'pull' },'admin');
  await assert.rejects(pull(),/policy/);
  name = 'org/away';
  report.entries = [{ repo: 'models--org--away', linked: true, location: 'shared' }];
  await assert.rejects(pull(),/policy/);
  report.entries = [];
  report.kind = 'view';
  await assert.rejects(pull(),/policy/);
  report.kind = 'direct';
  report.truncated = true;
  await assert.rejects(pull(),/policy/);
});

test('a watched job blocks a second writer on the same volume even before the peer lists it', async t => {
  const store = new Store(':memory:');
  const config = parseConfig({ servers: [{ id: 'alpha', url: 'http://localhost' },
    { id: 'bravo', name: 'Bravo', url: 'http://localhost:9000' }] });
  for (const server of config.servers) Object.assign(server,{ modelDownloads: true, modelVolume: 'pool' });
  const fleet = new Fleet(config,store);
  t.after(async () => { await fleet.drain(); store.close(); });
  for (const n of fleet.nodes) {
    Object.defineProperty(n,'fresh',{ value: true });
    n.downloads = async () => [];
    n.modelLibrary = async () => [];
  }
  store.modelOperation('alpha','pull','chat','Ada',{ status: 'downloading', job: '1', target: fleet.nodes[0]!.endpointId });
  const service = new Models(fleet,new Probes(fleet),[]);
  await assert.rejects(service.request({ action: 'pull', node: 'bravo', url: 'http://localhost:9000',
    model: 'chat', volume: 'pool', confirm: 'Bravo' },'Ada'),/previous download|verification/);
});
