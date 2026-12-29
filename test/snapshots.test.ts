import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Snapshots, nextBackup } from '../src/snapshots.ts';
import { Store } from '../src/store.ts';

const sunday = Date.UTC(2026, 11, 27, 2);
const day = 86400_000;
const options = { frequency: 'daily', time: '02:00', weekday: 0, keep: 2 } as const;

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'grove-schedule-'));
  const store = new Store(join(dir, 'fleet.db'));
  store.saveSettings({ servers: [] }, 1, []);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const snapshots = new Snapshots(store);
  return { dir, store, snapshots };
}

test('daily and weekly UTC slots handle week and year boundaries, invalid settings and disabled schedules', (t) => {
  const { snapshots } = setup(t);
  assert.equal(nextBackup(options, sunday - 1), sunday);
  assert.equal(nextBackup(options, sunday), sunday + day);
  assert.equal(nextBackup({ ...options, frequency: 'weekly' }, sunday), sunday + day * 7);
  assert.equal(nextBackup({ ...options, frequency: 'weekly', weekday: 4 }, sunday), sunday + day * 4);
  for (const bad of [{ frequency: 'hourly' }, { time: '24:00' }, { time: '11:60' }, { weekday: -1 }, { keep: 0 }, { keep: 31 }, { keep: 1.1 }]) {
    assert.throws(() => snapshots.configure({ ...options, ...bad }, 'Ada'));
  }
  snapshots.configure({ ...options, frequency: 'off' }, 'Ada');
  assert.equal(snapshots.status().schedule.next, null);
});

test('restart catches up once, rotation protects manual and foreign files and restore disables scheduling', async (t) => {
  const { snapshots, store, dir } = setup(t);
  snapshots.configure(options, 'Ada', sunday - 1);
  const manual = await snapshots.create('backup', null, 'Ada');
  const unrelated = join(dir, 'backups', 'auto-11111111-2222-3333-4444-555555555555-1700000000000.db');
  writeFileSync(unrelated, 'other');
  await snapshots.tick(sunday - 1);
  assert.equal(snapshots.list()?.length, 1);
  await Promise.all([snapshots.tick(sunday), snapshots.tick(sunday)]);
  const auto = (s: Snapshots) => s.list()!.filter((n) => n.startsWith('auto-'));
  assert.equal(auto(snapshots).length, 1);
  const first = auto(snapshots)[0]!;
  const again = new Snapshots(store);
  await again.tick(sunday + day * 5);
  await again.tick(sunday + day * 5);
  assert.equal(auto(again).length, 2);
  assert.equal(again.status().schedule.next, sunday + day * 6);
  await again.tick(sunday + day * 6);
  assert.equal(auto(again).length, 2);
  assert.ok(!existsSync(join(dir, 'backups', first)));
  assert.ok(existsSync(unrelated) && existsSync(manual));
  const destination = await again.create('restore', auto(again)[0]!, 'Ada');
  const restored = new Store(destination);
  try {
    assert.equal(new Snapshots(restored).status().schedule.frequency, 'off');
    assert.equal(restored.setting('backupOwner'), null);
    assert.ok(restored.ready());
  } finally { restored.close(); }
});

test('a failed verification keeps earlier snapshots and the retry delay survives restart', async (t) => {
  const { snapshots, store } = setup(t);
  snapshots.configure({ ...options, keep: 1 }, 'Ada', sunday - 1);
  await snapshots.tick(sunday);
  const files = snapshots.list();
  store.saveSettings({ servers: 'invalid' }, 1, []);
  const due = sunday + day;
  await snapshots.tick(due);
  assert.equal(snapshots.status().lastRun?.ok, false);
  assert.deepEqual(snapshots.list(), files);
  const again = new Snapshots(store);
  store.saveSettings({ servers: [] }, 1, []);
  await again.tick(due + 899999);
  assert.deepEqual(again.list(), files);
  await again.tick(due + 900000);
  assert.equal(again.status().lastRun?.ok, true);
  assert.notDeepEqual(again.list(), files);
});
