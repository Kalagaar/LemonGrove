import assert from 'node:assert/strict';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { Access } from '../src/access.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig, serverUrl } from '../src/config.ts';
import { createApp, hostAllowed } from '../src/http.ts';
import { parsePrometheus } from '../src/prometheus.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

const one = (over: object = {}): object => ({ servers: [{ id: 'a', url: 'http://192.0.2.1:13305/', ...over }] });

test('configuration: defaults, and clear refusals', () => {
  const c = parseConfig(one());
  assert.deepEqual([c.host, c.port, c.servers[0]!.name, c.servers[0]!.url], ['127.0.0.1', 13400, 'a', 'http://192.0.2.1:13305']);
  assert.equal(parseConfig(one({ apiKeyEnv: 'K' }), { K: 'v' }).servers[0]!.apiKeyEnv, 'K');
  assert.throws(() => parseConfig(one({ apiKeyEnv: 'K' }), {}), /K is not set/);
  assert.throws(() => parseConfig(one({ apikey: 'x' })), /unknown setting "apikey"/);
  assert.throws(() => parseConfig(one({ url: 'http://u:p@192.0.2.1' })), /credentials/);
  assert.throws(() => parseConfig(one({ id: 'A b' })), /only a-z/);
  assert.deepEqual(parseConfig({}).servers, [], 'they can be added from the page');
  assert.equal(serverUrl('192.0.2.7'), 'http://192.0.2.7:13305');
  assert.equal(serverUrl('192.0.2.7:9000'), 'http://192.0.2.7:9000');
  assert.equal(serverUrl('https://lemonade.example/'), 'https://lemonade.example');
  for (const bad of ['', 'ftp://192.0.2.7', 'http://u:p@192.0.2.7', 'a b']) assert.throws(() => serverUrl(bad), bad);
});

test('Prometheus text: labels, escapes, and unreadable lines', () => {
  assert.deepEqual(parsePrometheus('# HELP a b\na 1\nb{x="1,}",y="q\\"z"} 2.5\nbad line here\nc NaN\n'), [
    { name: 'a', labels: {}, value: 1 }, { name: 'b', labels: { x: '1,}', y: 'q"z' }, value: 2.5 }]);
});

test('hosts: addresses and known names pass, a rebound name does not', () => {
  for (const h of ['127.0.0.1:1', 'localhost:1', '[::1]:1', '192.0.2.4', 'fleet.example:80']) assert.equal(hostAllowed(h, ['fleet.example']), true, h);
  for (const h of [undefined, 'evil.example', 'evil.example:13400']) assert.equal(hostAllowed(h, ['fleet.example']), false, String(h));
});

test('history: spans join while polling goes on and split after a gap; minutes outlive the raw figures', () => {
  const s = new Store(':memory:');
  s.touchSpan('n', 'm', 'loaded', 0, 2000, 6000);
  s.touchSpan('n', 'm', 'loaded', 2000, 4000, 6000);
  s.touchSpan('n', 'm', 'loaded', 60_000, 62_000, 6000);
  assert.deepEqual(s.spans(0).map((x) => [x.start, x.end]), [[0, 4000], [60_000, 62_000]]);
  const m = { cpu: 10, gpu: null, npu: null, gpuMem: 1, ram: 1, tps: 0, read: null, requests: null };
  s.addMeters('n', 0, m);
  s.addMeters('n', 2000, { ...m, cpu: 30 });
  s.compact(3 * 3_600_000);
  assert.equal(s.meters('n', 0).length, 0);
  assert.deepEqual(s.minutes('n', 0).map((r) => [r.t, r.cpu, r.gpu]), [[0, 20, null]]);
  s.close();
});

test('the service answers, streams, and refuses to write', async (t) => {
  const fake = new FakeLemonade();
  fake.models = [model('emb')];
  const store = new Store(':memory:');
  const config = parseConfig({ servers: [{ id: 'a', url: await fake.start() }] });
  const fleet = new Fleet(config, store);
  const access = new Access(store);
  store.saveSettings({ openView: true }, 0, []);
  const app = createApp(fleet, [], new Settings(store, fleet, config), access);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const port = (app.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => { fleet.stop(); app.closeAllConnections(); app.close(); await fake.stop(); store.close(); });

  const stream = await fetch(`${base}/api/stream`);
  assert.deepEqual(await (await fetch(base + '/health')).json(), { status: 'ok' });
  assert.equal((await fetch(base + '/ready')).status, 503);
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  assert.match((await reader.read()).value!, /"online":false/);
  await fleet.nodes[0]!.poll();
  fleet.start();
  assert.equal((await fetch(base + '/ready', { method: 'HEAD' })).status, 200);
  assert.deepEqual(await (await fetch(base + '/ready')).json(), { status: 'ok' });
  assert.match((await reader.read()).value!, /"online":true/);
  await reader.cancel();

  const page = await fetch(base);
  assert.match(page.headers.get('content-security-policy')!, /default-src 'none'/);
  assert.match(await page.text(), /<title>Lemon Grove</);
  for (const path of ['/api/fleet', '/api/models', '/api/history', '/api/meters', '/api/requests?node=a', '/app.js', '/style.css']) assert.equal((await fetch(base + path)).status, 200, path);
  assert.equal((await fetch(`${base}/api/requests?node=zz`)).status, 404);
  assert.equal((await fetch(`${base}/api/trends?node=zz`)).status, 404);
  for (const range of ['1d', 'constructor', '0']) assert.equal((await fetch(`${base}/api/trends?node=a&range=${range}`)).status, 400);
  for (const range of ['1h', '24h', '7d', '30d']) {
    const r = await fetch(`${base}/api/trends?node=a&range=${range}`);
    assert.equal(r.status, 200);
    const data = await r.json() as { points: { cpu: number }[] };
    assert.ok(data.points.length > 0);
    assert.equal(data.points.at(-1)?.cpu, 5);
  }
  assert.equal((await fetch(`${base}/../src/main.ts`)).status, 404);
  assert.equal((await fetch(`${base}/api/fleet`, { method: 'POST' })).status, 401);
  const status = await new Promise((done) => request({ port, path: '/api/fleet', headers: { host: 'evil.example' } }, (r) => { r.resume(); done(r.statusCode); }).end());
  assert.equal(status, 403);
});

test('one model on two servers: compare measured speeds, first token, queues and required load state', async (t) => {
  const servers = [new FakeLemonade(), new FakeLemonade()];
  const store = new Store(':memory:');
  const config = parseConfig({ servers: await Promise.all(servers.map(async (server, i) => ({
    id: 's' + i, url: await server.start(), requiredModels: ['chat'],
  }))) });
  const fleet = new Fleet(config, store);
  const app = createApp(fleet, [], new Settings(store, fleet, config), new Access(store));
  t.after(async () => {
    app.closeAllConnections();
    app.close();
    for (const fake of servers) await fake.stop();
    store.close();
  });
  store.saveSettings({ openView: true }, 0, []);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const base = 'http://127.0.0.1:' + (app.address() as AddressInfo).port;
  const read = async () => Promise.all(fleet.nodes.map((n) => n.poll()));
  servers.forEach((s, i) => { s.models = [model('chat', { tps: 20 + i, outputTokens: 32, ttft: 0.3 + i, waiting: i })]; });
  await read();
  for (const s of servers) s.models[0]!.requests += 3;
  await read();
  const stats = await (await fetch(base + '/api/speeds')).json() as ReturnType<Store['speeds']>;
  assert.deepEqual(stats.map((r) => [r.node, r.model, r.typical, r.ttft, r.answers]), [['s0', 'chat', 20, 0.3, 1], ['s1', 'chat', 21, 1.3, 1]]);
  assert.deepEqual(fleet.snapshot().nodes.map((n) => n.models[0]!.waiting), [0, 1]);
  servers[1]!.models = [model('other')];
  await read();
  const state = await (await fetch(base + '/api/fleet')).json() as ReturnType<Fleet['snapshot']>;
  assert.deepEqual(state.nodes.map((n) => n.warnings.map((w) => w.model)), [[], ['chat']]);
  assert.deepEqual(await (await fetch(base + '/api/speeds')).json(), stats);
  assert.ok(servers.every((s) => s.calls.every((r) => r.method === 'GET')));
});

test('the machine type comes from the configuration, and a wrong one is refused', () => {
  const server = { id: 'a', url: 'http://192.0.2.1:13305' };
  const read = (machine?: unknown) => new Fleet(parseConfig({ servers: [{ ...server, ...(machine === undefined ? {} : { machine }) }] }), new Store(':memory:')).snapshot().nodes[0]!.machine;
  assert.equal(read('lxc'), 'lxc');
  assert.equal(read(), null, 'not written is not guessed');
  assert.throws(() => read('LXC'), /machine must be one of: bare-metal, vm, lxc, container/);
});

test('every file the page asks for is served', async (t) => {
  const config = parseConfig({});
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const access = new Access(store);
  store.saveSettings({ openView: true }, 0, []);
  const app = createApp(fleet, [], new Settings(store, fleet, config), access);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  t.after(() => { app.closeAllConnections(); app.close(); });
  const get = async (path: string): Promise<string> => {
    const r = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/${path}`);
    assert.equal(r.status, 200, path);
    return r.text();
  };
  const asked = [...(await get('')).matchAll(/(?:src|href)="([^"#]+)"/g), ...(await get('app.js')).matchAll(/from '\.\/([^']+)'/g)].map((m) => m[1]!);
  assert.ok(asked.includes('icons.js') && asked.includes('theme.js'));
  for (const path of [...asked, 'monitoring.js', 'channels.js', 'operations.js', 'performance.js', 'management.js', 'backends.js']) await get(path);
});
