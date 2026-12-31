import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Access } from '../src/access.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

const env = { ALFA_KEY: 'from-env' };
let dir: string;
let stop: (() => void)[];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fleet-')); stop = []; });
afterEach(async () => { for (const f of stop.reverse()) await f(); rmSync(dir, { recursive: true }); });

const file = { servers: [{ id: 'alfa', name: 'Alfa', url: 'http://192.0.2.1:13305', production: 'Search', apiKeyEnv: 'ALFA_KEY' }, { id: 'bravo', name: 'Bravo', url: 'http://192.0.2.2:13305' }] };
function open(raw: object = file): { store: Store; fleet: Fleet; settings: Settings } {
  const config = parseConfig(raw, env);
  const store = new Store(join(dir, 'fleet.db'));
  const fleet = new Fleet(config, store);
  return { store, fleet, settings: new Settings(store, fleet, config, env) };
}
async function lemonade(): Promise<[FakeLemonade, string]> {
  const f = new FakeLemonade();
  const url = await f.start();
  stop.push(() => f.stop());
  return [f, url];
}

test('a window expiring while the console is down ends at its scheduled time', (t) => {
  const now = Date.parse('2026-03-28T10:00Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const first = open();
  first.settings.maintenance('alfa', { action: 'start', minutes: 1 }, 'Ada');
  first.store.close();
  t.mock.timers.tick(120000);
  const again = open();
  assert.deepEqual(again.settings.view().servers[0]!.maintenance, []);
  assert.deepEqual(again.store.events(0).map((e) => [e.kind, e.t]), [['maintenance-end', now + 60000], ['maintenance-start', now]]);
  again.store.close();
});

test('maintenance is saved per server, audited, private and independent of regular server edits', () => {
  const first = open();
  first.settings.maintenance('alfa', { action: 'start', minutes: 30, note: 'Private ticket' }, 'Ada');
  const window = first.settings.view().servers[0]!.maintenance![0]!;
  assert.ok(first.settings.view().asOf >= window.start);
  assert.ok(window.id);
  assert.equal(first.settings.view().changes[0]!.who, 'Ada');
  assert.match(first.settings.view().changes[0]!.what, /Private ticket/);
  first.settings.update('alfa', { ...first.settings.view().servers[0], name: 'Updated', maintenance: [] });
  first.store.close();
  const again = open();
  assert.deepEqual(again.settings.view().servers[0]!.maintenance, [window]);
  assert.deepEqual(again.store.events(0).map((e) => e.kind), ['maintenance-start']);
  assert.deepEqual(again.fleet.snapshot().nodes.map((n) => n.maintenanceUntil), [window.start + 1800000, null]);
  assert.doesNotMatch(JSON.stringify(again.fleet.snapshot()), /Private ticket/);
  assert.throws(() => again.settings.maintenance('bravo', { action: 'remove', id: window.id }, 'Bob'));
  again.settings.maintenance('alfa', { action: 'end' }, 'Ada');
  assert.equal(again.fleet.snapshot().nodes[0]!.maintenanceUntil, null);
  again.store.close();
});

test('the file fills the settings once; after that they live in the database', () => {
  const first = open();
  assert.deepEqual(first.settings.view().servers.map((s) => [s.id, s.key, s.alerts]), [['alfa', 'environment', ['offline', 'unpinned', 'empty']], ['bravo', 'none', []]]);
  first.settings.update('bravo', { name: 'Beta', url: '192.0.2.9', machine: 'vm' });
  first.settings.console({ pollSeconds: 5, historyDays: 7 });
  first.store.close();
  // Windows uses ACLs. The POSIX mode reported by stat cannot describe them.
  if (process.platform !== 'win32') assert.equal(statSync(join(dir, 'fleet.db')).mode & 0o777, 0o600, 'the database can hold keys');
  const again = open();
  const v = again.settings.view();
  assert.deepEqual([v.servers[1]!.name, v.servers[1]!.url, v.servers[1]!.machine, v.pollSeconds, v.historyDays], ['Beta', 'http://192.0.2.9:13305', 'vm', 5, 7]);
  assert.deepEqual(again.fleet.snapshot().nodes.map((n) => n.name), ['Alfa', 'Beta']);
  assert.match(v.changes[1]!.what, /^Changed Bravo: name from Bravo to Beta; address from http:\/\/192\.0\.2\.2:13305 to http:\/\/192\.0\.2\.9:13305; machine from none to vm$/);
  again.store.close();
});

test('required models are per server, validated, preserved on edits and replaceable after a restart', () => {
  const first = open({ servers: [{ ...file.servers[0], requiredModels: [' Chat ', 'Chat', 'emb'] }, file.servers[1]] });
  assert.deepEqual(first.fleet.snapshot().nodes.map((n) => n.requiredModels), [['Chat', 'emb'], []]);
  first.settings.update('alfa', { name: 'Alfa', url: file.servers[0]!.url, requiredModels: ['new', 'new'] }, 'Ada');
  assert.match(first.settings.view().changes[0]!.what, /required models/);
  first.settings.update('alfa', { name: 'A', url: file.servers[0]!.url });
  first.store.close();
  const { store, fleet, settings } = open();
  stop.push(() => store.close());
  assert.deepEqual(fleet.nodes[0]!.state.requiredModels, ['new']);
  const change = (requiredModels: unknown) => settings.update('alfa', { ...settings.view().servers[0], requiredModels });
  for (const invalid of [null, 'x', [false], [' '], ['a\nb'], ['a'.repeat(257)], Array(51).fill('x')]) {
    assert.throws(() => change(invalid), /required model/);
    assert.throws(() => parseConfig({ servers: [{ id: 'a', url: 'a', requiredModels: invalid }] }), /required model/);
  }
  change([]);
  assert.deepEqual(fleet.nodes[0]!.state.requiredModels, []);
});

test('a new server with the same name does not inherit command history', () => {
  const { store, settings } = open();
  stop.push(() => store.close());
  const id = store.startCommand({ node: 'alfa', t: Date.now(), action: 'pin', model: 'old', who: 'demo' });
  store.endCommand(id, Date.now(), null);
  settings.remove('alfa');
  settings.add({ name: 'Alfa', url: 'http://127.0.0.1:12345' });
  const added = settings.view().servers.find((s) => s.name === 'Alfa')!;
  assert.notEqual(added.id, 'alfa');
  assert.deepEqual(store.commands(added.id, 10), []);
  assert.equal(store.commands('alfa', 10).length, 1);
});

test('a key is used but never shown, and never follows its server to another address', async () => {
  const { store, settings, fleet } = open({});
  stop.push(() => store.close());
  const [one, url] = await lemonade();
  const [other, otherUrl] = await lemonade();
  one.apiKey = 'top-secret';
  settings.add({ name: 'One', url, apiKey: 'top-secret' });
  await fleet.nodes[0]!.poll();
  assert.equal(fleet.nodes[0]!.state.online, true);
  assert.equal((await settings.probe({ id: 'one', url })).version, '2026.47.1');
  settings.update('one', { name: 'Uno', url });
  assert.equal(settings.view().servers[0]!.key, 'saved', 'an empty field keeps it');
  assert.ok(!JSON.stringify([settings.view(), fleet.snapshot()]).includes('top-secret'));

  let sent: unknown = 'nothing';
  const plain = globalThis.fetch;
  globalThis.fetch = (u, o) => { sent = (o?.headers as Record<string, string>)['authorization']; return plain(u, o); };
  try { await settings.probe({ id: 'one', url: otherUrl }); } finally { globalThis.fetch = plain; }
  assert.equal(sent, undefined, 'a trial at another address does not carry it');
  assert.ok(other.calls.length > 0);
  settings.update('one', { name: 'Uno', url: otherUrl });
  assert.equal(settings.view().servers[0]!.key, 'none');
  assert.ok(!JSON.stringify(settings.view().changes).includes('top-secret'));
});

test('a change touches only its own server', async () => {
  const { store, settings, fleet } = open({});
  stop.push(() => store.close(), () => fleet.stop());
  const [a, urlA] = await lemonade();
  const [, urlB] = await lemonade();
  a.models = [model('emb')];
  settings.add({ name: 'A', url: urlA });
  settings.add({ name: 'B', url: urlB });
  const [, urlC] = await lemonade();
  settings.add({ name: 'b!', url: urlC });
  assert.deepEqual(settings.view().servers.map((s) => s.id), ['a', 'b', 'b-2']);
  const [first, second] = fleet.nodes;
  await first!.poll();
  settings.update('a', { name: 'Alfa', url: urlA, production: 'Search' });
  assert.equal(fleet.nodes[0], first, 'a new name does not lose what was read');
  assert.deepEqual([fleet.nodes[0]!.state.name, fleet.nodes[0]!.state.production, fleet.nodes[0]!.state.models.length], ['Alfa', 'Search', 1]);
  assert.throws(() => settings.update('b', { name: 'B', url: urlA }), /already registered/);
  const [, replacement] = await lemonade();
  settings.update('b', { name: 'B', url: replacement });
  assert.notEqual(fleet.nodes[1], second, 'another address is another server');
  settings.order(['b-2', 'a', 'b']);
  assert.deepEqual(fleet.snapshot().nodes.map((n) => n.id), ['b-2', 'a', 'b']);
  assert.throws(() => settings.order(['a', 'a', 'b']), /every server once/);

  // Removed while a reading is under way: that reading writes nothing.
  const before = store.meters('a', 0).length;
  const reading = first!.poll();
  settings.remove('a');
  await reading;
  assert.equal(store.meters('a', 0).length, before);
  assert.deepEqual(fleet.snapshot().nodes.map((n) => n.id), ['b-2', 'b']);
});

test('a server added to a running console is read without a restart, and one removed is left alone', async () => {
  const { store, settings, fleet } = open({});
  stop.push(() => store.close(), () => fleet.stop());
  const [fake, url] = await lemonade();
  fleet.start();
  const online = new Promise<void>((done) => fleet.onChange(() => { if (fleet.nodes[0]?.state.online) done(); }));
  settings.console({ pollSeconds: 1 });
  settings.add({ name: 'New', url });
  await online;
  settings.remove('new');
  const calls = fake.calls.length;
  await new Promise((done) => setTimeout(done, 1300));
  assert.equal(fake.calls.length, calls);
});

test('refuses what cannot work, in words', async () => {
  const { store, settings } = open();
  stop.push(() => store.close());
  const add = (over: object) => () => settings.add({ name: 'New', url: '192.0.2.3', ...over });
  assert.throws(add({ name: ' ' }), /needs a name/);
  assert.throws(add({ name: 'alfa' }), /already a server called alfa/);
  assert.throws(add({ url: 'ftp://x' }), /http or https/);
  assert.throws(add({ machine: 'cloud' }), /machine must be one of/);
  assert.throws(add({ alerts: ['nope'] }), /Unknown alert/);
  assert.throws(add({ apiKey: 'a b' }), /cannot be sent/);
  assert.throws(() => settings.update('gone', { name: 'x', url: 'x' }), /no longer in the list/);
  for (const v of [0, 1.5, 61, '2', null]) assert.throws(() => settings.console({ pollSeconds: v }), /whole number from 1 to 60/);
  assert.equal(settings.view().servers.length, 2);
  await assert.rejects(settings.probe({ url: 'http://127.0.0.1:9999' }), /Cannot reach it/);
});

test('history follows the days chosen', () => {
  const { store, settings } = open();
  stop.push(() => store.close());
  const day = 86_400_000;
  const now = 100 * day;
  store.addEvent(now - 5 * day, 'alfa', 'online');
  store.compact(now);
  assert.equal(store.events(0).length, 1);
  settings.console({ historyDays: 3 });
  store.compact(now);
  assert.equal(store.events(0).length, 0);
});

test('changes over HTTP: accepted from the page, refused from another site', async () => {
  const { store, settings, fleet } = open();
  const access = new Access(store);
  const cookie = `fleet_session=${await access.setup({ code: access.setupCode, name: 'Ada', password: 'correct horse' }, '', '')}`;
  const app = createApp(fleet, [], settings, access);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  stop.push(() => store.close(), () => { app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const send = (method: string, path: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method, headers: { 'content-type': 'application/json', cookie, origin: base, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const add = { name: 'Charlie', url: '192.0.2.3' };
  assert.equal((await send('GET', '/api/availability?days=0', undefined)).status, 400);
  assert.equal((await send('GET', '/api/incidents?status=other', undefined)).status, 400);
  assert.equal((await send('POST', '/api/incidents', { id: -1, action: 'acknowledge' })).status, 400);
  assert.equal((await send('PUT', '/api/settings/channels', { id: 'unknown' })).status, 400);
  assert.equal((await send('GET', '/api/settings/deliveries?before=-1', undefined)).status, 400);
  assert.equal((await send('POST', '/api/settings/deliveries/retry', { id: 100 })).status, 400);
  assert.equal((await send('PUT', '/api/settings/backups', { frequency: 'weekly' })).status, 400);
  const diagnostics = await send('GET', '/api/settings/health', undefined);
  assert.equal(diagnostics.status, 200);
  const info = await diagnostics.json() as { storage: { bytes: number }; database: boolean; collectors: unknown[] };
  assert.ok(info.database && info.storage.bytes > 0);
  assert.equal(info.collectors.length, 2);
  assert.equal((await send('PUT', '/api/v1/settings/policy', { node: 'alfa', rules: [{ metric: 'cpu', threshold: 88, seconds: 5, severity: 'warning' }] })).status, 200);
  const copy = await send('POST', '/api/v1/settings/backups', { action: 'backup' });
  assert.equal(copy.status, 200);
  const files = (await copy.json() as { files: string[] }).files;
  assert.equal(files.length, 1);
  const restore = (name: string) => send('POST', '/api/settings/backups', { action: 'restore', name });
  assert.equal((await restore('../fleet.db')).status, 400);
  assert.equal((await restore(files[0]!)).status, 200);
  assert.equal((await restore(files[0]!)).status, 400);
  for (const headers of [{ origin: 'http://evil.example' }, { origin: 'null' }]) assert.equal((await send('POST', '/api/settings/servers', add, headers)).status, 403);
  assert.equal((await send('POST', '/api/settings/servers', add, { 'content-type': 'text/plain' })).status, 400);
  assert.match(await (await send('POST', '/api/settings/servers', { ...add, production: 'x'.repeat(70_000) })).text(), /Too much data/);
  assert.equal(settings.view().servers.length, 2);
  const r = await send('POST', '/api/settings/servers', add);
  assert.deepEqual([r.status, (await r.json() as { servers: unknown[] }).servers.length], [200, 3]);
  assert.equal((await send('PUT', '/api/settings/servers/charlie', { ...add, name: 'C' })).status, 200);
  const maintenance = (value: object) => send('POST', '/api/settings/maintenance', { node: 'charlie', ...value });
  assert.equal((await maintenance({ action: 'schedule', start: 1, minutes: 15 })).status, 400);
  assert.equal((await maintenance({ action: 'start', minutes: 15 })).status, 200);
  assert.equal((await maintenance({ action: 'end' })).status, 200);
  assert.equal((await send('PUT', '/api/settings/order', { ids: ['charlie', 'alfa', 'bravo'] })).status, 200);
  assert.equal((await send('DELETE', '/api/settings/servers/alfa', undefined)).status, 200);
  assert.equal((await send('PUT', '/api/settings/console', { historyDays: 0 })).status, 400);
  assert.equal((await send('POST', '/api/settings/unknown', {})).status, 405);
  assert.deepEqual((await (await fetch(`${base}/api/settings`, { headers: { cookie } })).json() as { servers: { id: string; name: string }[] }).servers.map((s) => [s.id, s.name]), [['charlie', 'C'], ['bravo', 'Bravo']]);
});

test('model permissions are opt-in, survive unrelated edits and are revoked when the endpoint changes', () => {
  const { settings, store } = open();
  stop.push(() => { settings.notifications.stop(); store.close(); });
  const server = () => settings.view().servers.find(s => s.id === 'bravo')!;
  assert(!server().modelDownloads && !server().modelPlacement);
  settings.update('bravo', { ...server(), modelVolume: 'pool', modelDownloads: true, modelPlacement: true });
  settings.update('bravo', { ...server(), group: 'Test' });
  assert.equal(server().modelVolume, 'pool');
  assert(server().modelDownloads && server().modelPlacement);
  assert.throws(() => settings.update('bravo', { ...server(), modelVolume: '../folder' }));
  settings.update('bravo', { ...server(), url: 'http://192.0.2.3:13305' });
  assert(!server().modelDownloads && !server().modelPlacement);
});
