import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request as plainRequest, type IncomingHttpHeaders } from 'node:http';
import { request as secureRequest } from 'node:https';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Access } from '../src/access.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { readTls } from '../src/tls.ts';

function certificate(dir: string, name: string): { cert: string; key: string } {
  const files = { cert: join(dir, `${name}.crt`), key: join(dir, `${name}.key`) };
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-keyout', files.key, '-out', files.cert,
    '-subj', '/CN=test', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
  return files;
}

test('configuration: the certificate needs its key, and the right one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-tls-'));
  t.after(() => rmSync(dir, { recursive: true }));
  assert.equal(parseConfig({}).tls, undefined);
  assert.deepEqual(parseConfig({ tls: { cert: 'a', key: 'b' } }).tls, { cert: 'a', key: 'b' });
  assert.throws(() => parseConfig({ tls: { cert: 'a' } }), /tls\.key/);
  assert.throws(() => parseConfig({ tls: { cert: 'a', key: 'b', ca: 'c' } }), /unknown setting "ca"/);
  const a = certificate(dir, 'a'), b = certificate(dir, 'b');
  assert.ok(readTls(a).until.getTime() > Date.now());
  assert.throws(() => readTls({ cert: a.cert, key: b.key }), /do not work together/);
  writeFileSync(b.key, 'not a key');
  assert.throws(() => readTls(b), /do not work together/);
});

test('HTTPS: the login works encrypted, and plain HTTP only leads there', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-tls-'));
  const store = new Store(':memory:');
  const config = parseConfig({});
  const fleet = new Fleet(config, store);
  const access = new Access(store);
  const tls = readTls(certificate(dir, 'a'));
  const app = createApp(fleet, [], new Settings(store, fleet, config), access, tls);
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  const port = (app.address() as AddressInfo).port;
  t.after(() => { fleet.stop(); app.closeAllConnections(); app.close(); store.close(); rmSync(dir, { recursive: true }); });

  type Answer = { status: number; headers: IncomingHttpHeaders; body: string };
  const ask = (secure: boolean, method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<Answer> => new Promise((done, fail) => {
    const options = { host: '127.0.0.1', port, method, path, ca: tls.cert, agent: false as const, headers: { ...(body && { 'content-type': 'application/json' }), ...headers } };
    const req = (secure ? secureRequest : plainRequest)(options, (res) => {
      let text = '';
      res.on('data', (part) => { text += part; }).on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', fail).end(body && JSON.stringify(body));
  });

  const first = { code: access.setupCode, name: 'ada', password: 'a long password' };
  const refused = await ask(false, 'POST', '/api/setup', first);
  assert.equal(refused.status, 403);
  assert.ok(access.setupCode, 'a password sent in the clear is not accepted');

  const made = await ask(true, 'POST', '/api/setup', first, { origin: `https://127.0.0.1:${port}` });
  assert.equal(made.status, 200, made.body);
  const cookie = made.headers['set-cookie']![0]!;
  assert.match(cookie, /; Secure$/);
  const session = { cookie: cookie.split(';')[0]! };
  assert.equal((await ask(true, 'GET', '/api/fleet', undefined, session)).status, 200);

  const moved = await ask(false, 'GET', '/api/fleet?x=1', undefined, session);
  assert.deepEqual([moved.status, moved.headers.location, moved.body], [307, `https://127.0.0.1:${port}/api/fleet?x=1`, '']);
  assert.equal((await ask(false, 'GET', '/', undefined, { host: 'evil.example' })).status, 403, 'no redirect to a name that is not ours');
  assert.equal((await ask(false, 'GET', '/live')).status, 200);
  assert.equal((await ask(false, 'GET', '/health')).status, 200);
  assert.equal((await ask(false, 'GET', '/ready')).status, 503);

  // Who breaks off or sends nonsense must not stop the console.
  for (const bytes of [Buffer.from([22, 3, 1, 0, 1, 0]), Buffer.from('nonsense\r\n\r\n')]) {
    await new Promise<void>((done) => { const s = connect(port, '127.0.0.1', () => s.end(bytes)); s.on('error', () => {}).on('close', () => done()).resume(); });
  }
  await new Promise<void>((done) => { const s = connect(port, '127.0.0.1', () => setTimeout(() => s.resetAndDestroy(), 50)); s.on('error', () => {}).on('close', () => setTimeout(done, 50)); });
  assert.equal((await ask(true, 'GET', '/live')).status, 200);
});
