import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !done(); i++) await wait(10);
  assert.ok(done(), 'notification not delivered in time');
}

async function setup(t: TestContext) {
  const messages: { event: string; incident?: { id?: number; rule: string; model?: string; opened: number } }[] = [];
  const receiver = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    messages.push(JSON.parse(text));
    const rejected = req.url === '/reject' || (req.url === '/reject-first' && messages.length === 1);
    res.writeHead(rejected ? 503 : req.url === '/redirect' ? 307 : 204, { location: '/elsewhere' }).end();
  });
  await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
  const url = 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port;
  const fake = new FakeLemonade();
  const config = parseConfig({ servers: [{ id: 'a', url: await fake.start(), production: 'Search' }] });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const open = (address = url + '/private-token', channels?: string) => new Settings(store, fleet, config,
    { LEMON_GROVE_WEBHOOK: address, LEMON_GROVE_CHANNELS: channels });
  const settings = open();
  t.after(async () => {
    settings.notifications.stop();
    await fleet.drain();
    receiver.closeAllConnections();
    receiver.close();
    await fake.stop();
    store.close();
  });
  const read = async () => { await fleet.nodes[0]!.poll(); fleet.changed(); };
  return { messages, fake, settings, fleet, store, read, open, url };
}

test('maintenance holds incidents until a fresh reading and leaves other servers monitored', async (t) => {
  const { messages, fake, settings, fleet, store, read } = await setup(t);
  settings.notify({ enabled: true }, 'Ada');
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  settings.maintenance('a', { action: 'start', minutes: 30 }, 'Ada');
  fake.models = [model('chat')];
  await read();
  assert.equal(fleet.snapshot().nodes[0]!.models[0]!.name, 'chat');
  assert.deepEqual(fleet.snapshot().nodes[0]!.warnings, []);
  const second = new FakeLemonade();
  t.after(() => second.stop());
  second.models = [model('chat', { pinned: true })];
  settings.add({ name: 'B', url: await second.start(), requiredModels: ['Other'] });
  await fleet.nodes[1]!.poll();
  fleet.changed();
  await until(() => store.setting<unknown[]>('notified')?.length === 2);
  assert.deepEqual(messages.map((m) => m.incident?.rule), ['empty', 'required']);
  const during = fleet.nodes[0]!.poll();
  settings.maintenance('a', { action: 'end' }, 'Ada');
  await during;
  assert.deepEqual(fleet.snapshot().nodes[0]!.warnings, [], 'an in-flight reading cannot trigger a stale alert');
  fake.models = [model('chat', { pinned: true })];
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  assert.deepEqual(messages.map((m) => [m.event, m.incident?.rule]), [['opened', 'empty'], ['opened', 'required'], ['resolved', 'empty']]);
  settings.maintenance('a', { action: 'start', minutes: 30 }, 'Ada');
  fake.models = [];
  await read();
  settings.maintenance('a', { action: 'end' }, 'Ada');
  assert.equal(messages.length, 3);
  await read();
  await until(() => messages.length === 4);
  assert.equal(messages[3]!.event, 'opened');
  assert.deepEqual(fake.orders, []);
});

test('required models alert separately and resolve only when the exact model returns', async (t) => {
  const { messages, fake, settings, fleet, store, read } = await setup(t);
  fake.models = [model('other'), model('chat')];
  fake.onDisk = [{ id: 'Chat', labels: ['chat'], size: 2 }];
  const requireModels = (requiredModels: string[]) => settings.update('a', { ...settings.view().servers[0], alerts: [], requiredModels });
  requireModels(['Chat', 'emb']);
  settings.notify({ enabled: true }, 'Ada');
  assert.deepEqual(fleet.snapshot().nodes[0]!.warnings, []);
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 2);
  assert.deepEqual(messages.map((m) => [m.event, m.incident?.rule, m.incident?.model]), [['opened', 'required', 'Chat'], ['opened', 'required', 'emb']]);
  await read();
  fake.broken.add('/v1/health');
  await read();
  await read();
  assert.deepEqual(fleet.snapshot().nodes[0]!.warnings, []);
  assert.equal(messages.length, 2);
  fake.broken.clear();
  fake.models.push(model('emb'));
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  assert.deepEqual(messages.slice(2).map((m) => [m.event, m.incident?.model]), [['resolved', 'emb']]);
  requireModels(['emb']);
  await until(() => store.setting<unknown[]>('notified')?.length === 0);
  assert.equal(messages.length, 3, 'removing a requirement is not a recovery');
  assert.deepEqual(fake.orders, []);
});

test('delivery is opt-in, deduplicated across polls and restarts, and resolves once', async (t) => {
  const { messages, fake, settings, store, read, open, fleet } = await setup(t);
  await read();
  assert.equal(messages.length, 0);
  settings.notify({ enabled: true }, 'Ada');
  await until(() => settings.view().notifications.last?.ok === true);
  assert.equal(messages[0]?.incident?.rule, 'empty');
  settings.notifications.stop();
  const again = open();
  assert.equal(again.view().notifications.last?.ok, true, 'last outcome is persistent');
  await read();
  assert.equal(messages.length, 1);
  fake.models = [model('chat', { pinned: true })];
  await read();
  await until(() => store.deliveries.list(Number.MAX_SAFE_INTEGER).items[0]?.event === 'resolved');
  assert.equal(again.view().notifications.last?.ok, true);
  assert.deepEqual(messages.map((m) => m.event), ['opened', 'resolved']);
  assert.equal(messages[0]?.incident?.opened, messages[1]?.incident?.opened);
  assert.doesNotMatch(JSON.stringify([messages, fleet.snapshot(), again.view(), store.changes(10)]), /private-token/);
  again.notifications.stop();
});

test('no startup alarm, no false recovery offline and no repeats as the idle clock changes', async (t) => {
  const { messages, fake, settings, store, read, fleet } = await setup(t);
  settings.notify({ enabled: true }, 'Ada');
  assert.deepEqual(fleet.snapshot().nodes[0]!.warnings, []);
  fake.models = [model('chat')];
  await read();
  await until(() => settings.view().notifications.last?.ok === true);
  fake.models[0]!.lastUse++;
  await read();
  fake.broken.add('/v1/health');
  await read();
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 2);
  assert.deepEqual(messages.map((m) => [m.event, m.incident?.rule]), [['opened', 'unpinned'], ['opened', 'offline']]);
  fake.broken.clear();
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  assert.equal(messages[2]?.event, 'resolved');
  assert.equal(messages[2]?.incident?.rule, 'offline');
});

test('pause covers automatic delivery, explicit tests work, redirect targets are never followed', async (t) => {
  const { messages, settings, read, open, url } = await setup(t);
  settings.notify({ enabled: true, muteMinutes: 60 }, 'Ada');
  await read();
  assert.ok(settings.view().notifications.muteUntil > Date.now());
  assert.equal(await settings.notifications.test(), true);
  assert.deepEqual(messages.map((m) => m.event), ['test']);
  settings.notify({ enabled: true }, 'Ada');
  await until(() => messages.length === 2);
  assert.equal(messages[1]?.event, 'opened');
  settings.notifications.stop();
  const other = open(url + '/redirect');
  assert.equal(await other.notifications.test(), false);
  assert.equal(messages.length, 3);
  other.notifications.stop();
});

test('one rejected notification does not block other models or retry on every poll', async (t) => {
  const { open, url, messages, fake, read, store, settings } = await setup(t);
  settings.notifications.stop();
  const other = open(url + '/reject-first');
  fake.models = [model('one'), model('two')];
  other.notify({ enabled: true }, 'Ada');
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  await read();
  assert.deepEqual(messages.map((m) => m.incident?.model), ['one', 'two']);
  other.notifications.stop();
});

test('failed threshold deliveries keep their retry deadline on restart and resolve only with a real reading', async (t) => {
  const { open, url, messages, fake, read, store, settings } = await setup(t);
  settings.notifications.stop();
  const receiver = url + '/reject-first';
  const first = open(receiver);
  first.policy('a', { rules: [{ metric: 'cpu', threshold: 80, clear: 70, seconds: 0, severity: 'critical' }] }, 'Ada');
  fake.models = [model('m', { pinned: true })];
  fake.stats.cpu = 91;
  first.notify({ enabled: true }, 'Ada');
  await read();
  await until(() => store.setting<unknown[]>('notificationRetries')?.length === 1);
  first.notifications.stop();
  const second = open(receiver);
  await read();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.incident?.rule, 'cpu');
  second.notify({ enabled: true }, 'Ada');
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  fake.stats.cpu = null;
  await read();
  fake.stats.cpu = 73;
  await read();
  assert.equal(messages.length, 2);
  fake.stats.cpu = 68;
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 0);
  assert.equal(messages[2]?.event, 'resolved');
  second.notifications.stop();
});

test('a rule cooldown holds only new webhook openings, including after a restart', async (t) => {
  const { settings, messages, fake, read, store, open, fleet } = await setup(t);
  settings.policy('a', { rules: [{ metric: 'cpu', threshold: 80, seconds: 0, cooldown: 300, severity: 'info' }] }, 'Ada');
  fake.models = [model('m', { pinned: true })];
  fake.stats.cpu = 91;
  settings.notify({ enabled: true }, 'Ada');
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 1);
  fake.stats.cpu = 60;
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 0);
  settings.notifications.stop();
  const again = open();
  fake.stats.cpu = 91;
  await read();
  assert.equal(fleet.snapshot().nodes[0]?.warnings[0]?.rule, 'cpu');
  await fleet.drain();
  assert.deepEqual(messages.map((m) => m.event), ['opened', 'resolved']);
  again.notifications.stop();
});

test('the receiver must be configured outside the page and use HTTPS outside loopback', async (t) => {
  const { open, settings } = await setup(t);
  assert.throws(() => settings.notify({ enabled: true, muteMinutes: -1 }, 'Ada'));
  for (const url of ['', 'http://example.org', 'ftp://example.org', 'https://user:pass@example.org']) {
    const bad = open(url);
    assert.equal(bad.view().notifications.configured, false);
    assert.throws(() => bad.notify({ enabled: true }, 'Ada'), /HTTPS/);
    bad.notifications.stop();
  }
});

test('channels deliver independently, isolate retries and only resolve successful notifications', async (t) => {
  const { open, url, settings, read, messages, store, fake } = await setup(t);
  settings.notifications.stop();
  const extra = JSON.stringify([{ type: 'webhook', id: 'ops', url: url + '/reject' }]);
  const next = open(undefined, extra);
  t.after(() => next.notifications.stop());
  next.notifications.route({ id: 'ops', enabled: true, nodes: ['a'], minimum: 'warning', afterMinutes: 0 }, 'Ada');
  next.notify({ enabled: true }, 'Ada');
  await read();
  await until(() => next.notifications.view().channels.every((c) => c.last));
  assert.deepEqual(next.notifications.view().channels.map((c) => c.last?.status), [204, 503]);
  await read();
  assert.equal(messages.length, 2);
  fake.models = [model('chat', { pinned: true })];
  await read();
  await until(() => store.setting<unknown[]>('notified')?.length === 0);
  assert.deepEqual(messages.map((m) => m.event), ['opened', 'opened', 'resolved']);
  assert.deepEqual(store.setting('notificationRetries:webhook:ops'), []);
});

test('delayed channel skips acknowledged faults, escalates the next incident and remembers delivery', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const { open, url, settings, read, messages, store, fake, fleet } = await setup(t);
  settings.notifications.stop();
  const raw = JSON.stringify([{ type: 'webhook', id: 'ops', url }]);
  const next = open('', raw);
  next.notifications.route({ id: 'ops', enabled: true, nodes: [], minimum: 'warning', afterMinutes: 1 }, 'Ada');
  next.notify({ enabled: true }, 'Ada');
  await read();
  const { id } = store.incidents.list(true, '', 'active', Number.MAX_SAFE_INTEGER).items[0]!;
  store.incidents.update({ id, action: 'acknowledge' }, 'Ada', ['Ada']);
  t.mock.timers.tick(61000);
  await read();
  fake.models = [model('chat')];
  await read();
  fake.models = [];
  await read();
  assert.equal(messages.length, 0);
  t.mock.timers.tick(61000);
  fleet.changed();
  await until(() => store.setting<unknown[]>('notified:webhook:ops')?.length === 1);
  assert.doesNotMatch(JSON.stringify(messages), /Ada|assignee/);
  next.notifications.stop();
  const again = open('', raw);
  t.after(() => again.notifications.stop());
  await read();
  fake.models = [model('chat')];
  await read();
  await until(() => store.setting<unknown[]>('notified:webhook:ops')?.length === 0);
  assert.deepEqual(messages.map((m) => m.event), ['escalated', 'resolved']);
});

test('a recurrence during a pause gets its own notification and incident number', async (t) => {
  const { settings, read, messages, store, fake, fleet } = await setup(t);
  settings.notify({ enabled: true }, 'Ada');
  await read();
  await fleet.drain();
  settings.notify({ enabled: true, muteMinutes: 30 }, 'Ada');
  fake.models = [model('chat', { pinned: true })];
  await read();
  fake.models = [];
  await read();
  settings.notify({ enabled: true }, 'Ada');
  await fleet.drain();
  assert.deepEqual(messages.map((m) => m.event), ['opened', 'opened']);
  const all = store.incidents.list(true, '', 'all', Number.MAX_SAFE_INTEGER);
  assert.deepEqual(all.items.map((row) => row.status), ['open', 'resolved']);
  assert.deepEqual(messages.map((m) => m.incident?.id), all.items.map((row) => row.id).reverse());
});

test('manual retry is logged with its operator, cancels automatic retry and cannot repeat a success', async (t) => {
  const { settings, open, store, read, messages, url } = await setup(t);
  settings.notifications.stop();
  const next = open(url + '/reject-first');
  t.after(() => next.notifications.stop());
  next.notify({ enabled: true }, 'Ada');
  await read();
  const log = () => store.deliveries.list(Number.MAX_SAFE_INTEGER);
  await until(() => log().items.length === 1);
  const first = log().items[0]!;
  assert.equal(first.status, 503);
  assert.equal(first.latestFailure, 1);
  assert.ok(await next.notifications.retry(first.id, 'Ada'));
  await read();
  assert.equal(messages.length, 2);
  assert.deepEqual(log().items.map((r) => [r.status, r.attempt, r.who]), [[204, 2, 'Ada'], [503, 1, null]]);
  assert.doesNotMatch(JSON.stringify(log()), /reject-first|127\.0\.0\.1|No model is loaded/);
  assert.deepEqual(store.deliveries.list(Number.MAX_SAFE_INTEGER, 'default', true).items, [{ ...first, latestFailure: 0 }]);
  assert.deepEqual(store.deliveries.list(log().items[0]!.id).items, [{ ...first, latestFailure: 0 }]);
  assert.equal(store.deliveries.list(Number.MAX_SAFE_INTEGER, 'other').items.length, 0);
  await assert.rejects(next.notifications.retry(first.id, 'Ada'), /latest failed/);
  store.compact(Date.now() + 40 * 86400000);
  assert.equal(log().items.length, 0);
});

test('manual retry respects maintenance, pauses, and confirmed recovery', async (t) => {
  const { settings, open, store, read, fake, messages, url } = await setup(t);
  settings.notifications.stop();
  const next = open(url + '/reject');
  t.after(() => next.notifications.stop());
  next.notify({ enabled: true }, 'Ada');
  await read();
  const row = () => store.deliveries.list(Number.MAX_SAFE_INTEGER).items[0];
  await until(() => !!row());
  const retry = () => next.notifications.retry(row()!.id, 'Ada');
  next.maintenance('a', { action: 'start', minutes: 5 }, 'Ada');
  await assert.rejects(retry());
  next.notify({ enabled: true, muteMinutes: 30 }, 'Ada');
  await assert.rejects(retry());
  next.maintenance('a', { action: 'end' }, 'Ada');
  fake.models = [model('chat', { pinned: true })];
  await read();
  next.notify({ enabled: true }, 'Ada');
  await assert.rejects(retry());
  assert.equal(messages.length, 1);
});
