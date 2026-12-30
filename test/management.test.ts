import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Fleet } from '../src/collector.ts';
import { Commands } from '../src/commands.ts';
import { parseConfig } from '../src/config.ts';
import { Management, updateStatus } from '../src/management.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

async function setup(t: TestContext) {
  const fake = new FakeLemonade();
  const url = await fake.start();
  fake.models = [model('chat')];
  const config = parseConfig({ servers: [
    { id: 'a', name: 'Alpha', url, production: 'App', requiredModels: ['chat'], group: ' Lab ', tags: ['red', 'blue', 'red'] },
    { id: 'b', name: 'Beta', url: 'http://localhost:12345', requiredModels: ['other'] },
  ] });
  const a = config.servers[0]!, b = config.servers[1]!;
  a.commands = true;
  a.deviation = 30;
  a.apiKey = 'test-secret';
  a.synthetic = { model: 'chat', minutes: 5, since: Date.now() };
  a.policy = { rules: [], recovery: { mode: 'pin', delay: 120, attempts: 2, shared: false } };
  b.apiKey = 'other-secret';
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const settings = new Settings(store, fleet, config, {});
  const ops = new Management(fleet, settings, new Commands(fleet));
  t.after(async () => { settings.notifications.stop(); await fleet.drain(); await fake.stop(); store.close(); });
  return { fake, store, fleet, settings, ops };
}

test('labels are validated, normalized, preserved on legacy edits and visible on the fleet', async (t) => {
  const { settings, fleet, ops } = await setup(t);
  const first = fleet.snapshot().nodes[0]!;
  assert.equal(first.group, 'Lab');
  assert.deepEqual(first.tags, ['blue', 'red']);
  assert.throws(() => parseConfig({ servers: [{ id: 'x', url: 'x', tags: ['x,y'] }] }), /tags/);
  const { tags, group, ...edit } = settings.view().servers[0]!;
  settings.update('a', { ...edit, machine: 'vm' }, 'Ada');
  assert.deepEqual(settings.view().servers[0]!.tags, tags);
  assert.equal(settings.view().servers[0]!.group, group);
  const input = { ids: ['a', 'b'], operation: 'labels', group: 'New', tags: ['east'] };
  await assert.rejects(ops.preview({ ...input, ids: ['a', 'a'] }, 's'), /different/);
  await assert.rejects(ops.preview({ ...input, tags: [1] }, 's'), /tags/);
  const { token } = await ops.preview(input, 's');
  await assert.rejects(ops.apply({ token }, 'other', 'Ada'), /expired/);
  assert.equal(fleet.nodes[1]!.state.group, undefined);
  await ops.apply({ token, ids: ['a'], group: 'tampered' }, 's', 'Ada');
  assert.deepEqual(fleet.snapshot().nodes.map((n) => n.group), ['New', 'New']);
  await assert.rejects(ops.apply({ token }, 's', 'Ada'), /expired/);
  assert.deepEqual(settings.view().changes.slice(0, 2).map((r) => r.who), ['Ada', 'Ada']);
});

test('templates only carry monitoring fields, respect recovery boundaries and invalidate stale previews', async (t) => {
  const { settings, store, ops } = await setup(t);
  const save = { action: 'save', name: 'Policy', node: 'a' };
  settings.template(save, 'Ada');
  assert.throws(() => settings.template(save, 'Ada'), /exists/);
  assert.deepEqual(Object.keys(settings.templates()[0]!).sort(), ['alerts', 'deviation', 'name', 'requiredModels', 'rules']);
  assert.doesNotMatch(JSON.stringify(ops.view()), /secret|localhost/);
  const input = { ids: ['b'], operation: 'template', template: 'Policy' };
  const { token } = await ops.preview(input, 's');
  await ops.apply({ token }, 's', 'Ada');
  const b = settings.view().servers[1]!;
  assert.deepEqual(b.requiredModels, ['chat']);
  assert.equal(b.deviation, 30);
  assert.equal(b.commands, undefined);
  assert.equal(b.policy?.recovery, undefined);
  assert.equal(b.synthetic, undefined);
  assert.equal(store.setting<{ apiKey: string }[]>('servers')![1]!.apiKey, 'other-secret');
  const stale = await ops.preview(input, 's');
  settings.template({ ...save, action: 'delete' }, 'Ada');
  await assert.rejects(ops.apply(stale, 's', 'Ada'), /changed/);
  const change = await ops.preview({ ids: ['a'], operation: 'required', requiredModels: ['next'] }, 's');
  assert.match(JSON.stringify(change.rows), /recovery will be disabled/);
  await ops.apply(change, 's', 'Ada');
  assert.equal(settings.view().servers[0]!.policy?.recovery, undefined);
});

test('maintenance batches are atomic, scheduled windows survive end, previews expire', async (t) => {
  const { ops, settings } = await setup(t);
  const input = { ids: ['a', 'b'], operation: 'maintenance', action: 'start', minutes: 15 };
  settings.maintenance('a', input, 'Ada');
  await assert.rejects(ops.preview({ ...input, action: 'end' }, 's'), /Beta/);
  assert.equal(settings.view().servers[0]!.maintenance?.length, 1);
  const expired = await ops.preview(input, 's');
  const clock = t.mock.method(Date, 'now', () => expired.expires);
  await assert.rejects(ops.apply(expired, 's', 'Ada'), /expired/);
  clock.mock.restore();
  const schedule = { ...input, action: 'schedule', start: Math.ceil(Date.now() / 60000) * 60000 + 3600000, repeat: 'weekly', zone: 'Europe/Rome' };
  for (const change of [input, schedule, { ...input, action: 'end' }]) {
    const { token } = await ops.preview(change, 's');
    await ops.apply({ token }, 's', 'Ada');
  }
  for (const s of settings.view().servers) {
    assert.equal(s.maintenance?.length, 1);
    assert.equal(s.maintenance?.[0]?.repeat, 'weekly');
  }
});

test('commands require production confirmation, recheck risks and report each target separately', async (t) => {
  const { ops, fake, fleet, settings } = await setup(t);
  await fleet.nodes[0]!.poll();
  const input = { ids: ['a', 'b'], operation: 'model', action: 'unload', model: 'chat' };
  const preview = await ops.preview(input, 's');
  await assert.rejects(ops.apply({ token: preview.token }, 's', 'Ada'), /Type Alpha/);
  fake.models[0]!.busy = true;
  const changed = await ops.apply({ token: preview.token, confirm: ['Alpha'] }, 's', 'Ada');
  assert.match(changed.rows[0]!.result, /changed/);
  assert.equal(fake.orders.length, 0);
  fake.models[0]!.busy = false;
  const { token } = await ops.preview(input, 's');
  const { rows } = await ops.apply({ token, confirm: ['Alpha'] }, 's', 'Ada');
  assert.match(rows[0]!.result, /Submitted/);
  assert.match(rows[1]!.result, /Commands are off/);
  await fleet.drain();
  assert.equal(fake.orders[0]?.path, '/v1/unload');
  settings.maintenance('a', { action: 'start', minutes: 5 }, 'Ada');
  assert.match(JSON.stringify((await ops.preview(input, 's')).rows), /maintenance/);
});

test('inventory persists only changes, honors retention and excludes ephemeral or private fields', async (t) => {
  const { fake, fleet, ops, store, settings } = await setup(t);
  const poll = () => fleet.nodes[0]!.poll();
  fake.info = { model_storage: { free_bytes: 10, total_bytes: 100 }, key: 'secret' };
  await poll();
  fake.info['model_storage'] = { free_bytes: 9, total_bytes: 100 };
  fake.models.push(model('more'));
  await poll();
  assert.equal(store.inventory('a').length, 1);
  fake.broken.add('/v1/system-stats');
  fake.models.push(model('again'));
  await poll();
  assert.equal(store.inventory('a').length, 1);
  fake.broken.clear();
  fake.ramTotal = 128;
  fake.version = '2026.99.0';
  await poll();
  assert.equal(store.inventory('a').length, 2);
  assert.equal(ops.view().servers[0]!.history[0]?.data.ram, 128);
  assert.doesNotMatch(JSON.stringify(store.inventory('a')), /secret|diskFree|must-not-leak/);
  const future = Date.now() + 400 * 86_400_000;
  store.compact(future);
  assert.equal(store.inventory('a').length, 1);
  settings.remove('a');
  store.compact(future);
  assert.equal(store.inventory('a').length, 0);
});

test('daily checks are opt-in and honor the stored check time on restart', async (t) => {
  const { fleet, settings, store } = await setup(t);
  const old = process.env['LEMON_GROVE_UPDATE_CHECKS'];
  t.after(() => {
    if (old === undefined) delete process.env['LEMON_GROVE_UPDATE_CHECKS'];
    else process.env['LEMON_GROVE_UPDATE_CHECKS'] = old;
  });
  const commands = new Commands(fleet);
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ tag_name: 'v1.2.3' }));
  delete process.env['LEMON_GROVE_UPDATE_CHECKS'];
  new Management(fleet, settings, commands).start()();
  assert.equal(fetch.mock.callCount(), 0);
  process.env['LEMON_GROVE_UPDATE_CHECKS'] = '1';
  const ops = new Management(fleet, settings, commands);
  ops.start()();
  await ops.check();
  assert.equal(ops.view().release.version, '1.2.3');
  new Management(fleet, settings, commands).start()();
  assert.equal(fetch.mock.callCount(), 1);
  store.saveSettings({ lemonadeRelease: { attempted: Date.now() - 86_400_001 } }, Date.now(), []);
  ops.start()();
  await ops.check();
  assert.equal(fetch.mock.callCount(), 2);
});

test('release checks use only the upstream URL, cache successful results and retain them on failure', async (t) => {
  const { ops, store } = await setup(t);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return Response.json({ tag_name: calls.length > 1 ? 'bad' : 'v2026.10.0' });
  });
  assert.equal((await ops.check()).version, '2026.10.0');
  await ops.check();
  assert.deepEqual(calls, ['https://api.github.com/repos/lemonade-sdk/lemonade/releases/latest']);
  store.saveSettings({ lemonadeRelease: { ...ops.view().release, attempted: 1 } }, Date.now(), []);
  assert.match((await ops.check()).error!, /GitHub/);
  assert.equal(ops.view().release.version, '2026.10.0');
  assert.equal(updateStatus('2026.9.5', '2026.10.0'), 'Update available');
  assert.equal(updateStatus('v2026.10.0', '2026.10.0'), 'Current');
  assert.equal(updateStatus('dev', '2026.10.0'), 'Unknown');
});

test('the inventory ignores a disk total that drifts, and records a disk that was replaced', async (t) => {
  const { fake, fleet, store } = await setup(t);
  // A model that arrives makes the console read the system information again.
  const poll = async (total: number) => {
    fake.info = { model_storage: { free_bytes: 10, total_bytes: total } };
    fake.models.push(model('m' + total));
    await fleet.nodes[0]!.poll();
  };
  const sizes = () => store.inventory('a').map((r) => r.data.diskTotal);
  await poll(1_604_990_271_488);
  await poll(1_604_989_222_912);
  await poll(1_604_998_660_096);
  assert.deepEqual(sizes(), [1_604_990_271_488]);
  await poll(2_000_000_000_000);
  assert.deepEqual(sizes(), [2_000_000_000_000, 1_604_990_271_488]);
});
