import assert from 'node:assert/strict';
import { test } from 'node:test';
import { accepts, destinations, parseRoute } from '../src/channels.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Notifications } from '../src/notifications.ts';
import { Store } from '../src/store.ts';

test('channel configuration rejects insecure endpoints, malformed entries and duplicate or reserved ids', () => {
  const valid = { type: 'webhook', id: 'ops', url: 'https://example.org/hook' };
  const entries = [valid, valid, { ...valid, id: 'default' }, { ...valid, id: 'b', url: 'http://example.org' },
    { ...valid, id: 'c', url: 'https://user:pass@example.org' }, null, { id: 'd', type: 'telegram' }, { ...valid, id: 'bad id' }];
  const { channels, invalid } = destinations(undefined, JSON.stringify(entries));
  assert.deepEqual(channels.map((c) => c.id), ['ops']);
  assert.equal(invalid, entries.length - 1);
  assert.equal(destinations(undefined, '[').invalid, 1);
  assert.equal(destinations(undefined, JSON.stringify(Array(13).fill(valid))).channels.length, 0);
});

test('server filters and minimum severity apply together, including default levels', () => {
  const route = parseRoute({ enabled: true, nodes: ['a'], minimum: 'critical', afterMinutes: 0 }, ['a', 'b']);
  const incident = { node: 'a', rule: 'offline' as const, opened: 1, name: 'A', message: 'down' };
  assert.ok(accepts(route, incident));
  assert.ok(!accepts(route, { ...incident, node: 'b' }));
  assert.ok(!accepts(route, { ...incident, rule: 'required' }));
  assert.ok(accepts(route, { ...incident, rule: 'cpu', severity: 'critical' }));
  assert.ok(!accepts({ ...route, enabled: false }, incident));
  for (const bad of [{ nodes: ['x'] }, { minimum: 'low' }, { afterMinutes: -1 }, { afterMinutes: 0.1 }]) {
    assert.throws(() => parseRoute({ ...route, ...bad }, ['a']));
  }
});

test('all six transports send provider-specific JSON and expose only public settings', async (t) => {
  const store = new Store(':memory:');
  const fleet = new Fleet(parseConfig({ servers: [] }), store);
  const raw = JSON.stringify([
    ...['slack','teams','discord','webhook'].map((type) => ({ id: type, type, url: 'https://example.org/secret' })),
    { id: 'telegram', type: 'telegram', token: '123:secret', chatId: 'privatechat' },
    { id: 'email', type: 'email', from: 'a@example.org', to: 'b@example.org', apiKey: 'secret' },
  ]);
  const service = new Notifications(fleet, undefined, raw);
  t.after(() => { service.stop(); store.close(); });
  const calls: { url: string; body: Record<string, unknown>; headers: Headers; redirect: string | undefined }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    calls.push({ url: String(url), body: JSON.parse(String(init.body)), headers: new Headers(init.headers), redirect: init.redirect });
    return new Response(null, { status: 204 });
  });
  assert.equal(service.view().channels.length, 6);
  for (const c of service.view().channels) {
    assert.equal(c.enabled, false);
    assert.ok(await service.test(c.id));
  }
  assert.equal(await service.test('unknown'), false);
  assert.equal(calls.length, 6);
  assert.ok(calls.every((c) => c.redirect === 'error' && c.headers.get('content-type') === 'application/json'));
  assert.match(String(calls[0]!.body['text']), /TEST/);
  assert.match(JSON.stringify(calls[1]!.body['attachments']), /AdaptiveCard/);
  assert.deepEqual(calls[2]!.body['allowed_mentions'], { parse: [] });
  assert.equal(calls[3]!.body['event'], 'test');
  assert.equal(calls[4]!.url, 'https://api.telegram.org/bot123:secret/sendMessage');
  assert.equal(calls[4]!.body['chat_id'], 'privatechat');
  assert.equal(calls[5]!.url, 'https://api.resend.com/emails');
  assert.deepEqual(calls[5]!.body['to'], ['b@example.org']);
  assert.equal(calls[5]!.headers.get('authorization'), 'Bearer secret');
  assert.doesNotMatch(JSON.stringify(service.view()), /secret|example.org|privatechat/);
});
