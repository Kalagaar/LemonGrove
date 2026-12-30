import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compatibility, requirement, running } from '../src/hardware.ts';
import { backendCatalog } from '../src/specs.ts';
import { Fleet } from '../src/collector.ts';
import { Commands } from '../src/commands.ts';
import { parseConfig } from '../src/config.ts';
import { Models } from '../src/models.ts';
import { Probes } from '../src/probes.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';

const recipe = 'llamacpp';
const { items } = backendCatalog({ recipes: { llamacpp: { backends: {
  cpu: { state: 'installed' }, cuda: { state: 'unsupported' }, vulkan: { state: 'installable' },
} } } });
test('an installed CPU keeps flexible models usable without overriding explicit requirements', () => {
  const check = (v: unknown) => compatibility({ recipe, ...requirement(recipe, { llamacpp_backend: v }) }, items);
  assert.deepEqual(check('auto').choices, ['cpu']);
  assert.equal(check('cuda').state, 'unsupported');
  assert.equal(check('vulkan').state, 'install');
  assert.equal(check('cpu').state, 'ready');
  assert.equal(running({ recipe, requiredBackend: 'cuda' }, items, 'cpu'), false);
  assert.equal(running({ recipe }, [...items, { ...items[0]!, backend: 'other' }]), false);
  assert.equal(check('missing').state, 'unknown');
  assert.equal(check(['cpu']).state, 'unknown');
  assert.equal(compatibility({ recipe }, null).state, 'unknown');
  assert.equal(compatibility({ recipe }, [...items, ...items]).state, 'unknown');
});

test('pickers retain inventory while fresh checks reject stale, conflicting and unsupported loads', async t => {
  const url = 'http://localhost';
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url, requiredModels: ['gpu'] }] });
  config.servers[0]!.commands = true;
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const settings = new Settings(store, fleet, config, {});
  t.after(async () => { settings.notifications.stop(); await fleet.drain(); store.close(); });
  const commands = new Commands(fleet);
  const node = fleet.nodes[0]!;
  let state = 'installed';
  const data = ['cuda','auto','vulkan'].map((backend,i) => ({ id: ['gpu','chat','waiting'][i], recipe,
    recipe_options: { llamacpp_backend: backend }, downloaded: true, labels: ['chat'] }));
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === url + '/v1/health') return Response.json({ version: 'test', all_models_loaded: [] });
    if (path === url + '/v1/models') return Response.json({ data });
    if (path === url + '/v1/system-info') return Response.json({ recipes: { llamacpp: { backends: {
      cpu: { state }, cuda: { state: 'unsupported' }, vulkan: { state: 'installable' },
    } } } });
    return Response.json({});
  });
  await node.poll();
  assert.equal(fleet.catalog().length, 3);
  assert.deepEqual(commands.view('alpha').models.map(m => m.name), ['chat']);
  const server = settings.view().servers[0]!;
  assert.deepEqual(server.choices, ['chat']);
  assert.deepEqual(server.requiredModels, ['gpu']);
  assert.throws(() => settings.update('alpha', { ...server, requiredModels: ['waiting'] }), /Unverified/);
  settings.update('alpha', { ...server, requiredModels: [] });
  assert.throws(() => settings.update('alpha', { ...server }), /Unverified/);
  assert.ok((await commands.plan('alpha','load','gpu','cpu')).refusal);
  assert.ok((await commands.plan('alpha','load','waiting')).refusal);
  const plan = await commands.plan('alpha','load','chat');
  assert.equal(plan.refusal, null);
  node.order = async () => assert.fail('must not dispatch');
  state = 'unsupported';
  await assert.rejects(commands.run({ ...plan, node: 'alpha' }, 'Ada'), /Install a runtime first/);
  state = 'installed';
  data.push(data[1]!);
  assert.ok((await commands.plan('alpha','load','chat')).refusal);
  data.pop();
  node.state.lastSeen = 1;
  assert.deepEqual(commands.view('alpha').models, []);
  assert.ok((await commands.plan('alpha','load','chat')).refusal);
});

test('a shared download evaluates the intended inference node and rechecks its catalog before pull', async t => {
  const url = 'http://localhost', peerUrl = url + ':9000';
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url }, { id: 'peer', url: peerUrl }] });
  for (const server of config.servers) Object.assign(server, { modelDownloads: true, modelVolume: 'pool' });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const service = new Models(fleet, new Probes(fleet), []);
  let repo = 'team/chat', fresh = true, state = 'installed';
  for (const n of fleet.nodes) {
    const peer = n.state.id === 'peer';
    Object.defineProperty(n, 'fresh', { get: () => !peer || fresh });
    n.backendCatalog = async () => backendCatalog({ recipes: { llamacpp: { backends: {
      cpu: { state: peer ? state : 'unsupported' },
    } } } });
    n.modelLibrary = async () => [{ name: 'chat', recipe, type: 'llm', eligible: true, size: 2,
      installed: false, pinned: false, variantKey: peer ? repo : 'team/chat', repositories: ['team/chat'] }];
    n.storageFree = async () => 10e9;
    n.downloads = async () => [];
    n.backendRequest = async () => assert.fail('must not pull');
  }
  const input = { node: 'alpha', url, model: 'chat', volume: 'pool', size: 2, confirm: 'Alpha' };
  const peer = { inferenceNode: 'peer', inferenceUrl: peerUrl };
  const allowed = async (target = {}) => (await service.request({ ...input, ...target, action: 'library' },
    'Ada') as { items: {eligible: boolean}[] }).items[0]!.eligible;
  assert(!await allowed());
  assert(await allowed(peer));
  repo = 'team/other';
  assert(!await allowed(peer));
  repo = 'team/chat';
  fresh = false;
  assert(!await allowed(peer));
  fresh = true;
  state = 'unsupported';
  await assert.rejects(service.request({ ...input, ...peer, action: 'pull' }, 'Ada'), /catalog/);
});
