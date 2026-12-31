import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { copyDatabase } from '../src/backup.ts';
import { Store } from '../src/store.ts';
import { Access } from '../src/access.ts';
import type { ServerConfig } from '../src/config.ts';

test('live backup includes WAL and credentials, excludes sessions, restore is isolated and passive', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'grove-copy-'));
  let restored: Store | undefined;
  const db = join(dir, 'fleet.db'), copy = join(dir, 'snapshot.db'), destination = join(dir, 'new.db');
  const source = new Store(db);
  t.after(() => { restored?.close(); source.close(); rmSync(dir, { recursive: true, force: true }); });
  const access = new Access(source);
  const session = await access.setup({ name: 'Ada', password: 'testing only', code: access.setupCode }, '', '');
  source.saveSettings({ servers: [{ id: 'a', name: 'A', url: 'http://localhost', apiKey: 'example', commands: true, alerts: [],
    requiredModels: ['chat'], backendCommands: true, modelDownloads: true, modelPlacement: true, synthetic: { model: 'chat', minutes: 5, since: 1 },
    policy: { rules: [], recovery: { mode: 'pin', delay: 30, attempts: 2, shared: false } } }],
    setupDrafts:[{owner:'old'}],nasSetupDrafts:[{owner:'old'}],
    notify: true, openView: true, historyDays: 23, 'notified:slack:ops': [1],
    'notificationRetries:email:oncall': [2], 'notificationCooldowns:teams:a': [3] }, 1, []);
  source.addEvent(123, 'a', 'offline');
  await copyDatabase('backup', db, copy);
  assert.ok(access.visitor(session));
  source.addEvent(456, 'a', 'online');
  await copyDatabase('restore', copy, destination);
  restored = new Store(destination);
  assert.equal(restored.events(0).length, 1);
  assert.equal(source.events(0).length, 2);
  assert.equal(restored.setting('historyDays'), 23);
  assert.equal(restored.setting('notify'), null);
  assert.equal(typeof restored.setting('restoreReview'),'number');
  assert.equal(restored.setting('setupDrafts'),null);
  assert.equal(restored.setting('nasSetupDrafts'),null);
  assert.ok(source.setting('setupDrafts'));
  for (const key of ['notified:slack:ops', 'notificationRetries:email:oncall', 'notificationCooldowns:teams:a']) {
    assert.equal(restored.setting(key), null);
  }
  const account = new Access(restored);
  assert.equal(account.openView, false);
  assert.equal(account.visitor(session), null);
  assert.ok(await account.login({ name: 'Ada', password: 'testing only' }, '', ''));
  const server = restored.setting<ServerConfig[]>('servers')![0]!;
  assert.equal(server.apiKey, 'example');
  assert.deepEqual(server.requiredModels, ['chat']);
  assert.ok(!server.commands && !server.modelDownloads && !server.modelPlacement && !server.backendCommands && !server.policy?.recovery && !server.synthetic);
  if (process.platform !== 'win32') assert.equal(statSync(destination).mode & 0o777, 0o600);
  await assert.rejects(copyDatabase('restore', copy, db), /new file/);
  assert.ok(access.visitor(session));
});

test('reject a broken or unrelated snapshot and refuse orphan WAL files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'grove-broken-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, 'bad.db'), destination = join(dir, 'copy.db');
  writeFileSync(source, 'not a database');
  await assert.rejects(copyDatabase('restore', source, destination));
  assert.equal(existsSync(destination), false);
  writeFileSync(source, '');
  await assert.rejects(copyDatabase('restore', source, destination), /Lemon Grove/);
  writeFileSync(destination + '-wal', 'sidecar');
  await assert.rejects(copyDatabase('restore', source, destination), /new file/);
  assert.equal(existsSync(destination), false);
});
