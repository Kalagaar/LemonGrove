import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, test } from 'node:test';
import { Access, TooMany } from '../src/access.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';

const PASSWORD = 'correct horse';
let store: Store;
let access: Access;
let clock: number;
let stop: (() => void)[];
beforeEach(() => { store = new Store(':memory:'); clock = 1_800_000_000_000; access = new Access(store, () => clock); stop = [() => store.close()]; });
afterEach(() => { for (const f of stop.reverse()) f(); });

const setup = () => access.setup({ code: access.setupCode, name: 'Ada', password: PASSWORD }, '192.0.2.50', 'test');
const login = (name: string, password: string, address = '192.0.2.50') => access.login({ name, password }, address, 'test');
const idOf = (name: string) => access.view().users.find((u) => u.name === name)!.id;

test('the first user needs the code of the log, and only one can be first', async () => {
  await assert.rejects(access.setup({ code: 'aaaa-aaaa', name: 'Eve', password: PASSWORD }, 'x', ''), /not the code/);
  const code = access.setupCode;
  const both = await Promise.allSettled([setup(), access.setup({ code, name: 'Eve', password: PASSWORD }, 'y', '')]);
  assert.deepEqual(both.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.deepEqual([access.setupCode, access.view().users.map((u) => [u.name, u.role])], [null, [['Ada', 'admin']]]);
  assert.equal(new Access(store).setupCode, null, 'not after a restart either');
  await assert.rejects(access.setup({ code, name: 'Eve', password: PASSWORD }, 'x', ''), /already exists/);
});

test('login: a session that lasts 30 days; neither passwords nor tokens are kept', async () => {
  await setup();
  const token = await login('ADA', PASSWORD);
  assert.equal(access.visitor(token)?.name, 'Ada');
  assert.equal(access.visitor(`${token}x`), null);
  const kept = JSON.stringify([store.setting('users'), store.sessions(0)]);
  assert.ok(!kept.includes(PASSWORD) && !kept.includes(token));
  await assert.rejects(login('Ada', 'wrong password'), /Wrong name or password/);
  await assert.rejects(login('Nobody', PASSWORD), /Wrong name or password/);
  clock += 31 * 86_400_000;
  assert.equal(access.visitor(token), null);
});

test('after five wrong passwords it makes the visitor wait, even when they come together', async () => {
  await setup();
  const tries = await Promise.allSettled(Array.from({ length: 8 }, () => login('Ada', 'wrong password')));
  assert.equal(tries.filter((r) => r.status === 'rejected' && r.reason instanceof TooMany).length, 3);
  await assert.rejects(login('Ada', PASSWORD), TooMany);
  assert.ok(await login('Ada', PASSWORD, '192.0.2.51'), 'someone elsewhere is not shut out');
  clock += 61_000;
  assert.ok(await login('Ada', PASSWORD));
});

test('users: a given password must be replaced, a change of rights holds at once, an admin always remains', async () => {
  const ada = access.visitor(await setup())!;
  await access.add({ name: 'Bob', role: 'viewer', password: 'given-by-ada' }, ada);
  await assert.rejects(access.add({ name: 'bob', role: 'viewer', password: 'given-by-ada' }, ada), /already a user/);
  await assert.rejects(access.add({ name: 'Carl', role: 'viewer', password: 'short' }, ada), /from 10 to 200/);
  await assert.rejects(access.add({ name: '<b>', role: 'viewer', password: PASSWORD }, ada), /letters, digits/);
  await assert.rejects(access.add({ name: 'Carl', role: 'king', password: PASSWORD }, ada), /what this user can do/);

  const token = await login('Bob', 'given-by-ada');
  const other = await login('Bob', 'given-by-ada');
  const bob = access.visitor(token)!;
  assert.equal(bob.mustChange, true);
  await assert.rejects(access.changePassword(bob, { current: 'not-this-one', password: 'my own words' }, 'x'), /current password is wrong/);
  await assert.rejects(access.changePassword(bob, { current: 'given-by-ada', password: 'given-by-ada' }, 'x'), /different/);
  await access.changePassword(bob, { current: 'given-by-ada', password: 'my own words' }, 'x');
  assert.equal(access.visitor(token)?.mustChange, false);
  assert.equal(access.visitor(other), null, 'the other devices are logged out');

  await access.update(bob.id, { role: 'admin' }, ada);
  assert.equal(access.visitor(token)?.role, 'admin');
  assert.throws(() => access.remove(ada.id, ada), /cannot remove yourself/);
  // The two take the right away from each other at the same moment: one of them stays.
  await Promise.allSettled([access.update(bob.id, { role: 'viewer' }, ada), access.update(ada.id, { role: 'viewer' }, bob)]);
  assert.equal(access.view().users.filter((u) => u.role === 'admin').length, 1);
  await assert.rejects(access.update(ada.id, { role: 'viewer' }, ada), /At least one administrator/);

  await access.update(bob.id, { role: 'viewer', password: 'given-again' }, ada);
  assert.equal(access.visitor(token), null, 'a new password ends the sessions');
  const last = await login('Bob', 'given-again');
  access.remove(bob.id, ada);
  assert.equal(access.visitor(last), null);
  assert.equal(store.changes(1)[0]!.who, 'Ada');
});

test('a lost password is recovered from the command line', async () => {
  const old = await setup();
  await assert.rejects(access.recover('Eve'), /No user is called Eve. Users: Ada \(admin\)/);
  const password = await access.recover('ada');
  assert.equal(access.visitor(old), null);
  await assert.rejects(login('Ada', PASSWORD), /Wrong/);
  assert.equal(access.visitor(await login('Ada', password))?.mustChange, true);
});

test('over HTTP: what each visitor may see and change', async () => {
  const config = parseConfig({ servers: [{ id: 'a', url: 'http://192.0.2.1:13305' }] });
  const fleet = new Fleet(config, store);
  const app = createApp(fleet, [], new Settings(store, fleet, config), access);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  stop.push(() => { fleet.stop(); app.closeAllConnections(); app.close(); });
  const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
  const send = (method: string, path: string, cookie = '', body?: unknown, headers: Record<string, string> = {}) => fetch(base + path, { method, headers: { cookie, 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const status = async (...a: Parameters<typeof send>) => { const r = await send(...a); await r.body?.cancel(); return r.status; };
  const LOOK = ['/api/fleet', '/api/models', '/api/history', '/api/trends?node=a', '/api/meters', '/api/speeds', '/api/requests?node=a', '/api/stream'];
  const ADMIN = ['/api/settings', '/api/users', '/api/settings/backups', '/api/v1/settings/backups'];
  LOOK.push('/api/incidents', '/api/v1/availability?days=30');
  ADMIN.push('/api/incidents?id=1', '/api/v1/settings/profiles');
  ADMIN.push('/api/settings/health', '/api/v1/settings/deliveries');
  ADMIN.push('/api/settings/probes', '/api/settings/management', '/api/settings/backends');
  const CHANGES: [string, string, object?][] = [['POST', '/api/settings/servers', { name: 'N', url: 'x' }], ['PUT', '/api/settings/servers/a', {}], ['DELETE', '/api/settings/servers/a'], ['PUT', '/api/settings/order', { ids: ['a'] }], ['PUT', '/api/settings/console', { pollSeconds: 9 }], ['POST', '/api/settings/test', { url: 'x' }],
    ['POST', '/api/users', { name: 'Eve' }], ['PUT', '/api/users/00000000-0000-0000-0000-000000000000', {}], ['DELETE', '/api/users/00000000-0000-0000-0000-000000000000'], ['PUT', '/api/access', { openView: true }], ['POST', '/api/anything', {}]];

  for (const path of ['templates', 'preview', 'apply', 'updates', 'backends/control']) CHANGES.push(['POST', '/api/settings/' + path, {}]);
  CHANGES.push(['PUT', '/api/settings/notifications', { enabled: true }], ['POST', '/api/settings/notifications/test', {}]);
  CHANGES.push(['POST', '/api/settings/nas/dashboard', { action: 'show' }]);
  CHANGES.push(['PUT', '/api/settings/backups', {}], ['POST', '/api/settings/deliveries/retry', { id: 1 }]);
  CHANGES.push(['POST', '/api/settings/probes', {}], ['PUT', '/api/v1/settings/performance', {}]);
  CHANGES.push(['POST', '/api/v1/settings/storage', {}], ['PUT', '/api/settings/storage', { revision: 0, rows: [] }]);
  CHANGES.push(['POST', '/api/v1/settings/machines', {action:'list'}], ['POST', '/api/settings/machines', {action:'verify'}],
    ['POST', '/api/settings/machines', {action:'package'}], ['POST', '/api/settings/machines', {action:'approve'}]);
  CHANGES.push(['POST', '/api/settings/maintenance', { node: 'a', action: 'start', minutes: 60 }]);
  CHANGES.push(['POST', '/api/incidents', { action: 'acknowledge', id: 1 }], ['PUT', '/api/settings/channels', {}]);
  CHANGES.push(['PUT', '/api/settings/policy', { node: 'a', rules: [] }], ['POST', '/api/settings/backups', { action: 'backup' }],
    ['POST', '/api/v1/settings/backups', { action: 'restore', name: 'copy.db' }]);
  for (const p of [...LOOK, ...ADMIN, '/api/account']) assert.equal(await status('GET', p), 401, p);
  for (const [m, p, b] of CHANGES) assert.equal(await status(m, p, '', b), 401, p);
  for (const p of ['/', '/login.js', '/live', '/api/session']) assert.equal(await status('GET', p), 200, p);
  assert.deepEqual(await (await send('GET', '/api/session')).json(), { setup: true, openView: false, user: null }, 'the code itself is not told');

  const first = await send('POST', '/api/setup', '', { code: access.setupCode, name: 'Ada', password: PASSWORD });
  const given = first.headers.get('set-cookie')!;
  assert.match(given, /^fleet_session=[\w-]{43}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=2592000$/);
  const ada = given.split(';')[0]!;
  for (const p of [...LOOK, ...ADMIN, '/api/account']) assert.equal(await status('GET', p, ada), 200, p);
  assert.equal(await status('POST', '/api/anything', ada, {}), 405);
  assert.equal(await status('POST', '/api/login', '', { name: 'Ada', password: PASSWORD }, { origin: 'http://evil.example' }), 403);
  assert.match((await send('POST', '/api/login', '', { name: 'Ada', password: PASSWORD }, { 'x-forwarded-proto': 'https' })).headers.get('set-cookie')!, /; Secure$/);

  assert.equal(await status('POST', '/api/users', ada, { name: 'Bob', role: 'viewer', password: 'given-by-ada' }), 200);
  const bob = (await send('POST', '/api/login', '', { name: 'Bob', password: 'given-by-ada' })).headers.get('set-cookie')!.split(';')[0]!;
  for (const p of [...LOOK, ...ADMIN]) assert.equal(await status('GET', p, bob), 403, `${p} before choosing a password`);
  assert.equal(await status('PUT', '/api/account/password', bob, { current: 'given-by-ada', password: 'my own words' }), 200);
  for (const p of LOOK) assert.equal(await status('GET', p, bob), 200, p);
  for (const p of ADMIN) assert.equal(await status('GET', p, bob), 403, p);
  for (const [m, p, b] of CHANGES) assert.equal(await status(m, p, bob, b), 403, p);
  assert.deepEqual([fleet.nodes.length, access.openView, access.view().users.length], [1, false, 2]);

  // An administrator who still has a given password cannot use the rights yet.
  assert.equal(await status('POST', '/api/users', ada, { name: 'Cleo', role: 'admin', password: 'given-by-ada' }), 200);
  const cleo = (await send('POST', '/api/login', '', { name: 'Cleo', password: 'given-by-ada' })).headers.get('set-cookie')!.split(';')[0]!;
  for (const p of ADMIN) assert.equal(await status('GET', p, cleo), 403, p);
  for (const [m, p, b] of CHANGES) assert.equal(await status(m, p, cleo, b), 403, p);

  // A stream already open closes when its user is removed.
  const reader = (await send('GET', '/api/stream', bob)).body!.getReader();
  await reader.read();
  assert.equal(await status('DELETE', `/api/users/${idOf('Bob')}`, ada), 200);
  fleet.configure(config.servers, 2);
  while (!(await reader.read()).done);

  assert.equal(await status('PUT', '/api/access', ada, { openView: true }), 200);
  for (const p of LOOK) assert.equal(await status('GET', p), 200, p);
  for (const p of ADMIN) assert.equal(await status('GET', p), 401, p);
  for (const [m, p, b] of CHANGES) assert.equal(await status(m, p, '', b), 401, p);
  assert.equal(await status('POST', '/api/logout', ada), 200);
  assert.equal(await status('GET', '/api/settings', ada), 401, 'the old cookie is worth nothing');
});
