import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Fleet } from '../src/collector.ts';
import { Commands } from '../src/commands.ts';
import { parseConfig } from '../src/config.ts';
import { parsePolicy } from '../src/policy.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fake = new FakeLemonade();
  const url = await fake.start();
  fake.onDisk = [{ id: 'chat', labels: ['chat'], size: 5, recipe: 'llamacpp' }];
  const config = parseConfig({ servers: [{ id: 'a', name: 'Alfa', url, requiredModels: ['chat'] }] });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const settings = new Settings(store, fleet, config, {});
  const node = fleet.nodes[0]!;
  new Commands(fleet);
  t.after(async () => { settings.notifications.stop(); await fleet.drain(); await fake.stop(); store.close(); });
  const read = async (ms = 1000) => {
    t.mock.timers.tick(ms);
    await node.poll();
    fleet.changed();
    return fleet.snapshot().nodes[0]!.warnings;
  };
  const enable = (mode = 'pin', shared = false) => {
    settings.update('a', { ...settings.view().servers[0], commands: true });
    settings.policy('a', { rules: [], recovery: { mode, delay: 10, attempts: 1, shared }, confirm: 'Alfa', url, models: ['chat'] }, 'Ada');
  };
  return { fake, read, settings, node, store, fleet, enable, url };
}

async function until(done: () => boolean) {
  for (let i = 0; i < 250 && !done(); i++) await wait(10);
  assert.ok(done(), 'condition did not become true');
}

test('validate rule direction, bounds, duration, severity, uniqueness and automation limits', () => {
  const valid = { metric: 'cpu', threshold: 85, clear: 70, seconds: 20, severity: 'critical' };
  for (const bad of [{ threshold: -1 }, { threshold: 101 }, { clear: 100 }, { metric: 'constructor' },
    { seconds: -1 }, { seconds: 1.5 }, { metric: 'speed' }, { severity: 'other' }]) {
    assert.throws(() => parsePolicy({ rules: [{ ...valid, ...bad }] }));
  }
  assert.throws(() => parsePolicy({ rules: [valid, valid] }));
  for (const bad of [{ attempts: 6 }, { delay: 0 }, { mode: 'auto' }]) {
    assert.throws(() => parsePolicy({ rules: [], recovery: { attempts: 1, delay: 10, mode: 'pin', ...bad } }));
  }
});

test('hold time uses actual observations, clears with hysteresis and starts afresh after maintenance', async (t) => {
  const { fake, read, settings, node } = await setup(t);
  const rule = { metric: 'cpu', threshold: 85, clear: 70, seconds: 5, severity: 'critical' };
  settings.policy('a', { rules: [rule, { ...rule, metric: 'required' }] }, 'Ada');
  fake.stats.cpu = 90;
  assert.deepEqual(await read(), []);
  assert.deepEqual(await read(4000), []);
  fake.stats.cpu = null;
  assert.deepEqual((await read()).map((w) => w.rule), ['required']);
  fake.stats.cpu = 90;
  fake.models = [model('chat')];
  assert.deepEqual(await read(), []);
  assert.equal((await read(5000))[0]?.severity, 'critical');
  fake.stats.cpu = 78;
  assert.equal((await read())[0]?.rule, 'cpu');
  fake.stats.cpu = null;
  await read();
  assert.equal(node.canResolve({ rule: 'cpu', message: '' }), false);
  fake.stats.cpu = 70;
  assert.deepEqual(await read(), []);
  assert.equal(node.canResolve({ rule: 'cpu', message: '' }), true);
  fake.stats.cpu = 99;
  await read();
  settings.maintenance('a', { action: 'start', minutes: 1 }, 'Ada');
  assert.deepEqual(await read(6000), []);
  settings.maintenance('a', { action: 'end' }, 'Ada');
  assert.deepEqual(await read(), []);
  assert.equal((await read(5000))[0]?.rule, 'cpu');
});

test('memory, disk, queue and completed answers drive independent rules, never infer an idle speed', async (t) => {
  const { fake, settings, node, read } = await setup(t);
  fake.models = [model('chat', { waiting: 4, outputTokens: 48, ttft: 4, tps: 10 })];
  fake.stats.vram = 60;
  fake.stats.ram = 15;
  fake.stats.gpu = 95;
  settings.policy('a', { rules: Object.entries({ gpu: 90, vram: 90, ram: 90, queue: 3, speed: 15, ttft: 2, freeDisk: 20 })
    .map(([metric, threshold]) => ({ metric, threshold, seconds: 0, severity: 'info' })) }, 'Ada');
  assert.deepEqual((await read()).map((w) => w.rule), ['gpu', 'vram', 'ram', 'queue']);
  node.state.specs!.diskFree = 15e9;
  fake.models[0]!.requests++;
  assert.deepEqual((await read()).map((w) => w.rule), ['gpu', 'vram', 'ram', 'queue', 'speed', 'ttft', 'freeDisk']);
  fake.models[0]!.ttft = 1;
  fake.models[0]!.tps = 30;
  fake.models[0]!.requests++;
  assert.deepEqual((await read()).map((w) => w.rule), ['gpu', 'vram', 'ram', 'queue', 'freeDisk']);
});

test('commands, explicit confirmation and matching requirements are mandatory, edits revoke authorization', async (t) => {
  const { settings, fake, enable, node, url, read } = await setup(t);
  const policy = { rules: [], recovery: { mode: 'reload', delay: 10, attempts: 1 }, confirm: 'Alfa', models: ['chat'], url };
  assert.throws(() => settings.policy('a', policy, 'Ada'), /commands/);
  settings.update('a', { ...settings.view().servers[0], commands: true });
  assert.throws(() => settings.policy('a', { ...policy, models: [] }, 'Ada'), /Review/);
  assert.throws(() => settings.policy('a', { ...policy, confirm: '' }, 'Ada'), /Review/);
  await read(); await read(15000);
  assert.equal(fake.orders.length, 0);
  enable();
  settings.update('a', { ...settings.view().servers[0], requiredModels: ['chat2'] });
  assert.equal(node.recovery, undefined);
});

test('auto reload waits, pauses during maintenance, verifies the pin and records a single command', async (t) => {
  const { enable, settings, fake, read, store } = await setup(t);
  enable();
  await read(); await read(9000);
  settings.maintenance('a', { action: 'start', minutes: 1 }, 'Ada');
  await read(12000);
  settings.maintenance('a', { action: 'end' }, 'Ada');
  await read(); await read(9000);
  assert.equal(fake.orders.length, 0);
  await read();
  await until(() => !!store.commands('a', 1)[0]?.ended);
  assert.deepEqual(fake.orders, [{ path: '/v1/load', body: { model_name: 'chat', pinned: true } }]);
  assert.equal(store.commands('a', 1)[0]?.error, null);
  assert.deepEqual(await read(), []);
  await read(12000);
  assert.equal(fake.orders.length, 1);
});

test('maintenance starting during the final check cancels automatic loading', async (t) => {
  const { enable, settings, fake, read, node, fleet } = await setup(t);
  const residents = node.residents.bind(node);
  let checks = 0;
  node.residents = async () => {
    const result = await residents();
    if (++checks === 2) settings.maintenance('a', { action: 'start', minutes: 1 }, 'Ada');
    return result;
  };
  enable();
  await read(); await read(11000);
  await until(() => checks === 2);
  assert.ok(fleet.snapshot().nodes[0]?.maintenanceUntil);
  assert.deepEqual(fake.orders, []);
});

test('a change to available slots during preflight blocks the command even with shared loading enabled', async (t) => {
  const { enable, fake, node, read } = await setup(t);
  fake.places = 2;
  fake.models = [model('other')];
  const residents = node.residents.bind(node);
  node.residents = async () => {
    const result = await residents();
    fake.places = 1;
    return result;
  };
  enable('reload', true);
  await read(); await read(11000);
  await until(() => node.recoveryIssues.has('chat'));
  assert.deepEqual(fake.orders, []);
});

test('a delayed successful command is verified and committed before shutdown completes', async (t) => {
  const { enable, fake, store, fleet, read } = await setup(t);
  fake.loadMs = 100;
  enable('reload');
  await read(); await read(11000);
  await until(() => fake.orders.length === 1);
  await fleet.drain();
  const record = store.commands('a', 1)[0]!;
  assert.ok(record.ended);
  assert.equal(record.error, null);
});

test('an unpinned resident is pinned without a reload', async (t) => {
  const { enable, fake, read, store } = await setup(t);
  fake.models = [model('chat')];
  enable();
  await read(); await read(11000);
  await until(() => !!store.commands('a', 1)[0]?.ended);
  assert.equal(fake.orders[0]?.path, '/internal/pin');
  assert.equal(fake.models[0]?.pinned, true);
});

test('failed loads are rate limited even when the policy is saved again', async (t) => {
  const { enable, fake, read, node, store } = await setup(t);
  fake.unloadable.add('chat');
  enable('reload');
  await read(); await read(11000);
  await until(() => node.recoveryIssues.has('chat'));
  assert.ok(store.commands('a', 1)[0]?.error);
  enable('reload');
  await read(); await read(62000);
  await until(() => node.recoveryIssues.get('chat')?.message.includes('limit') ?? false);
  assert.equal(fake.orders.length, 1);
  assert.equal(fake.orders[0]?.body.pinned, undefined);
});

for (const risk of ['missing', 'busy', 'other resident', 'eviction', 'memory', 'catalog failure', 'shared memory']) {
  test('automatic recovery refuses ' + risk, async (t) => {
    const { enable, fake, read, node } = await setup(t);
    if (risk === 'missing') fake.onDisk = [];
    if (risk === 'busy' || risk === 'other resident') fake.models = [model('emb', { type: 'embedding', busy: risk === 'busy' })];
    if (risk === 'eviction') fake.models = [model('other')];
    if (risk === 'memory') fake.stats.vram = 63;
    if (risk === 'catalog failure') fake.broken.add('/v1/models');
    if (risk === 'shared memory') fake.info = { devices: { amd_gpu: [{ integrated: true, name: 'APU' }] } };
    enable('reload', risk === 'eviction');
    await read(); await read(11000);
    await until(() => node.recoveryIssues.has('chat'));
    assert.deepEqual(fake.orders, []);
  });
}
