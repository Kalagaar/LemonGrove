import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Fleet } from '../src/collector.ts';
import { Commands } from '../src/commands.ts';
import { Backends } from '../src/backends.ts';
import { parseConfig } from '../src/config.ts';
import { Management } from '../src/management.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

const install = { ids: ['a'], operation: 'backend', action: 'install', recipe: 'llamacpp', backend: 'rocm' };
const compare = { ids: ['a'], operation: 'backend', action: 'compare', model: 'chat', backends: ['cpu', 'vulkan'] };

async function setup(t: TestContext) {
  const fake = new FakeLemonade(), other = new FakeLemonade();
  const catalog = fake.testBackends();
  other.testBackends();
  const config = parseConfig({ servers: [{ id: 'a', name: 'Alpha', url: await fake.start() },
    { id: 'b', name: 'Beta', url: await other.start(), production: 'Search' }] });
  for (const s of config.servers) { s.commands = true; s.backendCommands = true; }
  const store = new Store(':memory:'), fleet = new Fleet(config, store);
  const settings = new Settings(store, fleet, config, {});
  const commands = new Commands(fleet), ops = new Management(fleet, settings, commands), service = ops.backends;
  t.after(async () => { settings.notifications.stop(); await fleet.drain(); await fake.stop(); await other.stop(); store.close(); });
  await Promise.all(fleet.nodes.map((n) => n.poll()));
  const preview = (input: Record<string, unknown>) => ops.preview(input, 'session');
  const apply = async (input: Record<string, unknown>) => {
    const { token } = await preview(input);
    return ops.apply({ token, confirm: [null, 'Beta'] }, 'session', 'Ada');
  };
  const last = () => store.backends.list('a')[0]!;
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 400; i++) { if (condition()) return; await wait(5); }
    assert.fail('Timed out waiting for backend task');
  };
  const finished = () => until(() => !fleet.busy.size);
  return { fake, other, catalog, store, fleet, settings, commands, ops, service, preview, apply, last, until, finished };
}

test('backend catalog, per-server permission, policy, unsupported hardware and maintenance', async (t) => {
  const { fake, settings, service, preview } = await setup(t);
  const nodes = service.view().nodes;
  assert.equal(new Set(nodes[0]!.items.map((b) => b.state)).size, 6);
  assert.doesNotMatch(JSON.stringify(nodes), /must-not-leak|http:/);
  const server = settings.view().servers[0]!;
  settings.update('a', { ...server, backendCommands: false });
  assert.match(JSON.stringify(await preview(install)), /Enable backend/);
  settings.update('a', { ...server, backendCommands: true });
  for (const backend of ['cuda', 'container', 'cloud', 'system', '../vulkan']) {
    assert.match(JSON.stringify(await preview({ ...install, backend, force: true })), /unavailable/);
  }
  fake.info['no_fetch_executables'] = true;
  assert.match(JSON.stringify(await preview(install)), /policy blocks/);
  settings.maintenance('a', { action: 'start', minutes: 2 }, 'Ada');
  assert.match(JSON.stringify(await preview(install)), /maintenance/);
  assert.equal(fake.orders.length, 0);
  settings.update('a', { ...server, name: 'Changed' });
  assert.ok(!settings.view().servers[0]!.backendCommands);
});

test('bulk preflight, production confirmation, changed state, single-use token and independent outcomes', async (t) => {
  const { fake, other, catalog, ops, preview, store, finished } = await setup(t);
  const { token, rows } = await preview({ ...install, ids: ['a','b'] });
  assert.match(JSON.stringify(rows), /rocm.zip/);
  assert.ok(fake.orders.every((o) => o.path.endsWith('dry-run')));
  await assert.rejects(ops.apply({ token }, 'session', 'Ada'), /Type Beta/);
  catalog.rocm.state = 'unsupported';
  other.install = 'success';
  const result = await ops.apply({ token, confirm: [null, 'Beta'] }, 'session', 'Ada');
  assert.match(result.rows[0]!.result, /Skipped/);
  assert.match(result.rows[1]!.result, /Submitted/);
  await finished();
  assert.equal(store.backends.list('b')[0]!.status, 'completed');
  assert.equal(store.backends.list('a').length, 0);
  await assert.rejects(ops.apply({ token }, 'session', 'Ada'), /expired/);
});

test('two servers share a batch but retain independent installation outcomes', async (t) => {
  const { fake, other, apply, finished, store } = await setup(t);
  fake.install = 'success';
  other.broken.add('/v1/install');
  await apply({ ...install, ids: ['a', 'b'] });
  await finished();
  const first = store.backends.list('a')[0]!, second = store.backends.list('b')[0]!;
  assert.equal(first.batch, second.batch);
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'failed');
  assert.match(second.detail!, /500/);
});

test('external backend downloads block removal, comparison and installation', async (t) => {
  const { fake, preview } = await setup(t);
  fake.jobs.push({ type: 'backend', running: true });
  for (const input of [install, compare, { ...install, action: 'uninstall', backend: 'cpu' }]) {
    assert.match(JSON.stringify(await preview(input)), /already running/);
  }
  assert.equal(fake.orders.length, 0);
});

test('download progress holds the command lock through worker shutdown and verifies installation', async (t) => {
  const { fake, catalog, last, apply, until, service, commands, store, fleet } = await setup(t);
  await apply({ ...install, force: true, source: 'other' });
  await until(() => last()?.status === 'downloading');
  assert.equal(last().percent, 20);
  assert.deepEqual(fake.orders.at(-1)?.body, { recipe: 'llamacpp', backend: 'rocm', stream: true, subscribe: false });
  await assert.rejects(commands.run({ node: 'a', action: 'load', model: 'chat' }, 'Ada'), /another command/);
  Object.assign(fake.jobs[0]!, { status: 'completed', complete: true, running: true });
  await service.poll();
  assert.ok(fleet.busy.has('a'));
  catalog.rocm.state = 'installed';
  fake.jobs[0]!['running'] = false;
  await service.poll();
  assert.equal(last().status, 'completed');
  assert.equal(last().who, 'Ada');
  assert.equal(last().after, 'b3');
  assert.equal(fleet.busy.size, 0);
  store.compact(Date.now() + 400 * 86400000);
  assert.equal(store.backends.list().length, 0);
});

test('restart observes a download without resubmitting. Only known jobs can be controlled', async (t) => {
  const { fake, apply, last, until, fleet } = await setup(t);
  await apply(install);
  await until(() => last()?.status === 'downloading');
  fleet.busy.clear();
  const resumed = new Backends(fleet);
  const stop = resumed.start();
  t.after(stop);
  await assert.rejects(resumed.control({ action: 'cancel', id: 999 }, 'Ada'));
  await resumed.control({ action: 'pause', id: last().id }, 'Bob');
  await resumed.poll();
  assert.equal(last().status, 'paused');
  assert.match(last().control!, /Bob/);
  assert.equal(fake.orders.filter((o) => o.path === '/v1/install').length, 1);
});

test('update and uninstall verify final state and refuse an occupied runtime', async (t) => {
  const { fake, apply, last, finished, preview } = await setup(t);
  fake.install = 'success';
  await apply({ ...install, action: 'update', backend: 'old' });
  await finished();
  assert.deepEqual([last().version, last().after], ['b2', 'b3']);
  const remove = { ...install, action: 'uninstall', backend: 'cpu' };
  fake.models = [model('chat')];
  assert.match(JSON.stringify(await preview(remove)), /unload models/);
  fake.models = [];
  await apply(remove);
  await finished();
  assert.equal(last().action, 'uninstall');
  assert.equal(last().status, 'completed');
});

test('HTTP success alone never counts as a completed install', async (t) => {
  const { fake, apply, last, finished } = await setup(t);
  fake.install = 'manual';
  await apply(install);
  await finished();
  assert.equal(last().status, 'manual');
  fake.install = 'unchanged';
  await apply(install);
  await finished();
  assert.equal(last().status, 'failed');
  assert.match(last().detail!, /not verified/);
});

test('compare identical chat workloads, verify each actual backend, remove each temporary model', async (t) => {
  const { fake, apply, last, finished, preview } = await setup(t);
  fake.models = [model('other')];
  assert.match(JSON.stringify(await preview(compare)), /empty test server/);
  fake.models = [];
  await apply(compare);
  await finished();
  assert.equal(last().status, 'completed', last().detail);
  assert.deepEqual(last().results?.map((r) => [r.backend, r.tokens]), [['cpu', 2], ['vulkan', 2]]);
  assert.ok(last().results?.every((r) => r.duration >= r.ttft));
  assert.deepEqual(fake.orders.map((o) => o.path), ['/v1/load', '/v1/unload', '/v1/load', '/v1/unload']);
  assert.equal(fake.completions.length, 2);
  assert.deepEqual(fake.completions[0], fake.completions[1]);
  assert.equal(fake.models.length, 0);
});

test('a different runtime stops comparison without attributing a measurement or unloading an unknown process', async (t) => {
  const { fake, apply, last, finished } = await setup(t);
  fake.runtimeOverride = 'vulkan';
  await apply(compare);
  await finished();
  assert.equal(last().status, 'failed');
  assert.equal(fake.completions.length, 0);
  assert.equal(fake.orders.length, 1);
});

test('a configuration change aborts an active comparison before the next load', async (t) => {
  const { fake, apply, last, finished, settings, until } = await setup(t);
  fake.completionDelay = 200;
  await apply(compare);
  await until(() => fake.completions.length > 0);
  settings.maintenance('a', { action: 'start', minutes: 5 }, 'Ada');
  await finished();
  assert.equal(last().status, 'failed');
  assert.equal(fake.completions.length, 1);
  assert.equal(fake.models.length, 0);
});

test('a failed inference cleans up the verified model and stops the comparison', async (t) => {
  const { fake, apply, last, finished } = await setup(t);
  fake.broken.add('/v1/chat/completions');
  await apply(compare);
  await finished();
  assert.equal(last().status, 'failed');
  assert.equal(fake.models.length, 0);
});

test('model load honors only installed, selectable runtime overrides without saving options', async (t) => {
  const { commands, fake, finished } = await setup(t);
  assert.ok((await commands.plan('a', 'load', 'chat', 'rocm')).refusal);
  const plan = await commands.plan('a', 'load', 'chat', 'cpu');
  await commands.run({ ...plan, node: 'a' }, 'Ada');
  await finished();
  assert.deepEqual(fake.orders[0]?.body, { model_name: 'chat', llamacpp_backend: 'cpu' });
});
