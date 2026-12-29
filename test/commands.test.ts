import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { Access } from '../src/access.ts';
import { Fleet, type Resident } from '../src/collector.ts';
import { Commands, makeRoom } from '../src/commands.ts';
import { parseConfig } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

let fake: FakeLemonade;
let store: Store;
let fleet: Fleet;
let commands: Commands;
let settings: Settings;
beforeEach(async () => {
  fake = new FakeLemonade();
  fake.onDisk = [{ id: 'chat', size: 5, labels: ['chat'] }, { id: 'chat2', size: 5, labels: ['chat', 'image'] }, { id: 'emb', size: 1, labels: ['embeddings'], recipe_options: { pinned: true } }, { id: 'emb2', size: 1, labels: ['embeddings'] },
    { id: 'all', size: 1, labels: [], recipe: 'collection.omni' }, { id: 'away', size: 9, labels: ['chat'], downloaded: false }];
  fake.models = [model('emb', { type: 'embedding', pinned: true, recipe: 'llamacpp' })];
  store = new Store(':memory:');
  const config = parseConfig({ servers: [{ id: 'a', name: 'Alfa', url: await fake.start() }] });
  fleet = new Fleet(config, store);
  settings = new Settings(store, fleet, config);
  allow({});
  commands = new Commands(fleet);
  await node().poll();
});
afterEach(async () => { fleet.stop(); await fake.stop(); store.close(); });
const node = () => fleet.nodes[0]!;
const allow = (over: object): void => settings.update('a', { ...settings.view().servers[0], commands: true, ...over });
const finished = async (): Promise<void> => { while (node().state.command) await new Promise((r) => setTimeout(r, 5)); };
/** What the page does: look, then order exactly that. */
async function order(action: string, name: string, over: object = {}): Promise<void> {
  const plan = await commands.plan('a', action, name);
  await commands.run({ node: 'a', action, model: name, unloads: plan.unloads, warnings: plan.warnings, ...over }, 'ada');
  await finished();
}

test('a new requirement invalidates an old plan and is shown before direct or indirect removal', async () => {
  fake.models.push(model('chat'));
  const old = await commands.plan('a', 'unload', 'chat');
  allow({ requiredModels: ['chat', 'emb'] });
  await assert.rejects(commands.run({ node: 'a', ...old }, 'ada'), /changed on the server/);
  for (const [action, target, required] of [['unload', 'chat', 'chat'], ['load', 'chat2', 'chat'], ['unpin', 'emb', 'emb']]) {
    const plan = await commands.plan('a', action, target);
    assert.equal(plan.refusal, null);
    assert.ok(plan.warnings.some((w) => w.includes(required + ' is required')));
  }
  assert.deepEqual(fake.orders, []);
});

test('commands are off until someone turns them on for that server', async () => {
  allow({ commands: false });
  assert.equal(node().state.commands, false);
  await assert.rejects(commands.plan('a', 'unload', 'emb'), /off for Alfa/);
  await assert.rejects(commands.run({ node: 'a', action: 'unload', model: 'emb', unloads: ['emb'] }, 'ada'), /off for Alfa/);
  assert.deepEqual(fake.orders, []);
  assert.match(settings.view().changes[0]!.what, /commands from on to none/);
  settings.update('a', { name: 'Alfa', url: settings.view().servers[0]!.url });
  assert.equal(node().state.commands, false);
});

test('load, pin, unpin and unload reach the server, and are written down with who asked', async () => {
  await order('load', 'chat', { pinned: false });
  await order('pin', 'chat');
  await order('unpin', 'chat');
  await order('unload', 'chat');
  assert.deepEqual(fake.orders, [
    { path: '/v1/load', body: { model_name: 'chat', pinned: false } }, { path: '/internal/pin', body: { model_name: 'chat', pinned: true } },
    { path: '/internal/pin', body: { model_name: 'chat', pinned: false } }, { path: '/v1/unload', body: { model_name: 'chat' } }]);
  assert.deepEqual(store.commands('a', 9).map((c) => [c.action, c.model, c.who, c.error, c.ended !== null]), ['unload', 'unpin', 'pin', 'load'].map((a) => [a, 'chat', 'ada', null, true]));
  assert.deepEqual(fake.models.map((m) => m.name), ['emb']);
});

test('an order without a model is never sent: Lemonade would unload everything', async () => {
  for (const name of ['', '  ', undefined, null, 7]) await assert.rejects(commands.run({ node: 'a', action: 'unload', model: name, unloads: [] }, 'ada'), /Choose a model/);
  await assert.rejects(commands.run({ node: 'a', action: 'delete', model: 'emb', unloads: [] }, 'ada'), /Unknown command/);
  assert.deepEqual(fake.orders, []);
});

test('refuses before sending what cannot be done, and never starts a download', async () => {
  const why = async (action: string, name: string): Promise<string | null> => (await commands.plan('a', action, name)).refusal;
  assert.match((await why('load', 'emb2'))!, /keeps 1 embedding model at a time, and emb is pinned/);
  assert.match((await why('load', 'away'))!, /not on the disk/);
  assert.match((await why('load', 'all'))!, /by itself/);
  assert.match((await why('load', 'emb'))!, /already loaded/);
  assert.match((await why('unload', 'chat'))!, /not loaded/);
  assert.match((await why('pin', 'emb'))!, /already pinned/);
  await assert.rejects(commands.run({ node: 'a', action: 'load', model: 'away', unloads: [] }, 'ada'), /not on the disk/);
  assert.deepEqual(fake.orders, []);
  assert.deepEqual(commands.view('a').models.map((m) => [m.name, m.type]), [['chat', 'llm'], ['chat2', 'llm'], ['emb2', 'embedding']]);
  await fake.stop();
  assert.match((await why('unload', 'emb'))!, /does not answer/);
  await fake.start();
});

test('tells what will be unloaded and what is at risk', async () => {
  fake.models.push(model('chat', { busy: true }));
  fake.stats.vram = 61;
  await node().poll();
  const plan = await commands.plan('a', 'load', 'chat2');
  assert.deepEqual(plan.unloads, ['chat']);
  assert.match(plan.effects.join(' '), /chat will be unloaded.*5\.0 GB on disk, and 3\.0 GB of GPU memory are free/);
  assert.doesNotMatch(plan.effects.join(' '), /RAM of the machine/);
  assert.match(plan.warnings[0]!, /chat is answering now/);
  assert.match(plan.warnings[1]!, /only if the unload frees/);
  assert.match(plan.warnings[2]!, /At risk: emb\.$/);
  assert.match((await commands.plan('a', 'unload', 'emb')).warnings[0]!, /pinned/);
  fake.info = { devices: { amd_gpu: [{ available: true, integrated: true, name: 'Radeon' }] } };
  fake.version = 'another';
  await node().poll();
  assert.match((await commands.plan('a', 'load', 'chat2')).effects.join(' '), /RAM of the machine/);
  assert.match((await commands.plan('a', 'unpin', 'emb')).effects.join(' '), /after a pause.*pinned again the next time/);
  assert.match((await commands.plan('a', 'pin', 'chat')).warnings[0]!, /Every place for LLM/);
});

test('an order holds only for the effects that were shown', async () => {
  const plan = await commands.plan('a', 'load', 'chat');
  assert.deepEqual(plan.unloads, []);
  fake.models.push(model('chat2'));
  await assert.rejects(commands.run({ node: 'a', action: 'load', model: 'chat', unloads: plan.unloads }, 'ada'), /changed on the server/);
  await assert.rejects(commands.run({ node: 'a', action: 'load', model: 'chat' }, 'ada'), /changed on the server/);
  for (const unloads of [['emb'], ['chat2', 'emb']]) await assert.rejects(commands.run({ node: 'a', action: 'load', model: 'chat', unloads }, 'ada'), /changed on the server/, 'others than those shown');
  assert.deepEqual(fake.orders, []);
  await order('load', 'chat');
  assert.deepEqual(fake.models.map((m) => m.name), ['emb', 'chat']);
});

for (const state of ['busy', 'pinned'] as const) {
  test(`an unload needs new confirmation if the model becomes ${state}`, async () => {
    fake.models = [model('chat')];
    const plan = await commands.plan('a', 'unload', 'chat');
    assert.deepEqual(plan.warnings, []);
    fake.models[0]![state] = true;
    await assert.rejects(commands.run({ node: 'a', ...plan }, 'ada'), /changed on the server/);
    assert.deepEqual(fake.orders, []);
    await order('unload', 'chat');
    assert.equal(fake.orders.length, 1);
  });
}

for (const state of ['missing', 'unreachable']) {
  test(`a load is refused when the model becomes ${state} after preview`, async () => {
    const plan = await commands.plan('a', 'load', 'chat');
    assert.equal(plan.refusal, null);
    if (state === 'missing') fake.onDisk = [];
    else fake.broken.add('/v1/models');
    fake.generation++;
    await assert.rejects(commands.run({ node: 'a', ...plan }, 'ada'), /not on the disk|Cannot verify/);
    assert.deepEqual(fake.orders, []);
  });
}

test('where production depends on the server, its name must be typed; a pin takes nothing away', async () => {
  allow({ production: 'Search' });
  await assert.rejects(order('unload', 'emb'), /Type Alfa/);
  await assert.rejects(order('unload', 'emb', { confirm: 'alfa' }), /Type Alfa/);
  assert.deepEqual(fake.orders, []);
  await order('unload', 'emb', { confirm: 'Alfa' });
  fake.models = [model('chat')];
  await order('pin', 'chat');
  assert.equal(fake.orders.length, 2);
});

test('one command at a time on a server, and the page sees it under way', async () => {
  fake.loadMs = 100;
  await commands.run({ node: 'a', ...await commands.plan('a', 'load', 'chat') }, 'ada');
  assert.deepEqual([node().state.command?.action, node().state.command?.model, node().state.command?.who], ['load', 'chat', 'ada']);
  assert.equal(store.commands('a', 1)[0]!.ended, null);
  await assert.rejects(commands.run({ node: 'a', action: 'unload', model: 'emb', unloads: ['emb'] }, 'bob'), /another command/);
  await finished();
  assert.deepEqual(fake.orders.map((o) => o.path), ['/v1/load']);
  await order('unload', 'emb');
});

test('a load that fails says why, and which models it took down', async () => {
  fake.unloadable.add('chat');
  await order('load', 'chat');
  assert.equal(store.commands('a', 1)[0]!.error, 'Lemonade says: llama-server failed to start. No longer loaded: emb');
  fake.models = [model('emb', { type: 'embedding' })];
  fake.unloadable.clear();
  fake.broken.add('/v1/load');
  await order('load', 'chat');
  assert.match(store.commands('a', 1)[0]!.error!, /broken\. The other models are still loaded/);
});

test('the key goes with the order, and a refused one is explained', async () => {
  fake.apiKey = 'top-secret';
  fake.adminKey = 'other';
  allow({ apiKey: 'top-secret' });
  await node().poll();
  await order('unpin', 'emb');
  assert.match(store.commands('a', 1)[0]!.error!, /administrator key/);
  await order('unload', 'emb');
  assert.equal(store.commands('a', 1)[0]!.error, null);
  assert.ok(!JSON.stringify([store.commands('a', 9), fleet.snapshot()]).includes('top-secret'));
});

test('a command cut short by a restart does not stay under way for ever', () => {
  store.startCommand({ t: 1, node: 'a', model: 'chat', action: 'load', who: 'ada' });
  new Commands(fleet);
  assert.match(store.commands('a', 1)[0]!.error!, /stopped before the answer/);
});

test('making room: as Lemonade does it, NPU and machine sharing included', () => {
  const r = (name: string, over: Partial<Resident> = {}): Resident => ({ name, type: 'llm', recipe: 'llamacpp', device: 'gpu', pinned: false, busy: false, lastUse: 1, helper: false, ...over });
  const unloads = (wanted: { type?: string; recipe?: string; npu?: boolean }, loaded: Resident[], places = 1): string[] | string => {
    const { unloads: u, full } = makeRoom({ type: 'llm', recipe: 'llamacpp', npu: false, ...wanted }, loaded, places);
    return full ? 'full' : u.map((m) => m.name);
  };
  assert.deepEqual(unloads({}, [r('new', { lastUse: 9 }), r('old', { lastUse: 2 }), r('older', { lastUse: 1, pinned: true })], 3), ['old']);
  assert.deepEqual(unloads({}, [r('a'), r('b')], -1), [], 'no limit');
  assert.deepEqual(unloads({}, [r('cloudy', { recipe: 'cloud' }), r('helper', { helper: true })]), [], 'neither takes a place');
  assert.equal(unloads({}, [r('a', { pinned: true })]), 'full');
  const npu = { device: 'npu', recipe: 'flm' };
  assert.deepEqual(unloads({ recipe: 'flm', npu: true }, [r('chat', { ...npu, pinned: true }), r('emb', { ...npu, type: 'embedding' }), r('gpu', { type: 'reranking' })]), ['chat'], 'one FLM model per type');
  assert.deepEqual(unloads({ recipe: 'ryzenai-llm', npu: true }, [r('emb', { ...npu, type: 'embedding', pinned: true }), r('gpu', { type: 'reranking' })]), ['emb'], 'the whole NPU');
  assert.deepEqual(unloads({ recipe: 'halogen' }, [r('emb', { type: 'embedding', pinned: true }), r('cloudy', { recipe: 'cloud' })]), ['emb'], 'the whole machine');
  assert.deepEqual(unloads({ type: 'embedding' }, [r('big', { recipe: 'halogen' })]), ['big']);
});

test('over HTTP only an administrator can look at a command or give it', async (t) => {
  const access = new Access(store);
  const app = createApp(fleet, [], settings, access);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const ada = await access.setup({ code: access.setupCode, name: 'ada', password: 'correct horse' }, '', '');
  await access.add({ name: 'bob', role: 'viewer', password: 'given-by-ada' }, access.visitor(ada)!);
  await access.changePassword(access.visitor(await access.login({ name: 'bob', password: 'given-by-ada' }, '', ''))!, { current: 'given-by-ada', password: 'bob own words' }, '');
  const bob = await access.login({ name: 'bob', password: 'bob own words' }, '', '');
  const ask = async (who: string | null, method: string, path: string, body?: object, origin = base): Promise<[number, any]> => {
    const res = await fetch(base + path, { method, headers: { ...(who && { cookie: `fleet_session=${who}` }), ...(method === 'POST' && { origin }), ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }) });
    return [res.status, await res.json()];
  };
  const plan = '/api/plan?node=a&action=unload&model=emb';
  const sent = { node: 'a', action: 'unload', model: 'emb', unloads: ['emb'], warnings: (await ask(ada, 'GET', plan))[1].warnings };
  store.saveSettings({ openView: true }, 0, []);
  assert.deepEqual([(await ask(null, 'GET', plan))[0], (await ask(bob, 'GET', plan))[0], (await ask(ada, 'GET', plan))[1].unloads], [401, 403, ['emb']]);
  assert.deepEqual([(await ask(null, 'POST', '/api/commands', sent))[0], (await ask(bob, 'POST', '/api/commands', sent))[0], (await ask(ada, 'POST', '/api/commands', sent, 'http://evil.example'))[0]], [401, 403, 403]);
  assert.deepEqual(fake.orders, []);
  assert.deepEqual(await ask(ada, 'POST', '/api/commands', sent), [200, { ok: true }]);
  await finished();
  assert.equal(fake.orders.length, 1);
  assert.equal((await ask(bob, 'GET', '/api/commands?node=a'))[1].recent[0].who, 'ada', 'everyone can see what was done');
  assert.deepEqual(await ask(ada, 'GET', '/api/commands?node=zz'), [400, { error: 'This server is no longer in the list: reload the page' }]);
  assert.equal((await ask(ada, 'GET', '/api/plan?node=a&action=unload'))[0], 400);
});
