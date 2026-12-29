import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store, ranges } from '../src/store.ts';

const sample = { cpu: 20, ram: 8, gpu: null, gpuMem: null, npu: null, tps: 0, read: null, requests: 0 };
const day = 86_400_000;
const now = 40 * day + 11_000;
test('hourly view uses raw samples, ignores other servers and keeps gaps, zeroes and nulls distinct', (t) => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  db.addMeters('a', now - 3600_001, sample);
  db.addMeters('a', now + 1, sample);
  db.addMeters('a', now - 10_000, sample);
  db.addMeters('a', now - 9_000, { ...sample, cpu: 60 });
  db.addMeters('b', now - 9_000, { ...sample, cpu: 100 });
  db.addMeters('a', now - 50_000, sample);
  const { points, step } = db.trends('a', '1h', now);
  assert.equal(step, 10_000);
  assert.deepEqual(points.map((p) => [p.t, p.cpu, p.tps, p.gpu]), [[now - 51_000, 20, 0, null], [now - 11_000, 40, 0, null]]);
});

test('long views combine stored minutes and the live tail without double counting raw samples', (t) => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  const base = 40 * day;
  db.addMeters('a', base - 4 * day, sample);
  db.addMeters('a', base, sample);
  db.addMeters('a', base + 1000, { ...sample, cpu: 40 });
  db.compact(base + 61_000);
  db.addMeters('a', base + 62_000, { ...sample, cpu: 70 });
  assert.equal(db.trends('a', '24h', base + 65_000).points[0]?.cpu, 50);
  db.compact(base + 125_000);
  assert.deepEqual(db.trends('a', '7d', base + 125_000).points.map((r) => r.cpu), [20, 50]);
  db.historyDays = 1;
  const limited = db.trends('a', '30d', base + 125_000);
  assert.equal(limited.now - limited.since, day);
  assert.deepEqual(limited.points.map((r) => r.cpu), [50]);
});

test('events are filtered before limiting and readings stay bounded at every resolution', (t) => {
  const db = new Store(':memory:');
  t.after(() => db.close());
  for (let i = 0; i < 130; i++) {
    db.addEvent(now - 1000 - i, 'a', 'loaded', 'model-' + i);
    db.addEvent(now - i, 'b', 'online');
  }
  for (let i = 0; i < 3600; i++) db.addMeters('a', now - i * 1000, sample);
  for (const range of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const data = db.trends('a', range, now);
    assert.ok(data.points.length > 0 && data.points.length <= 721);
    assert.ok(data.moreEvents);
    assert.equal(data.events.length, 100);
    assert.equal(data.events[0]!['model'], 'model-0');
    assert.equal(data.events[99]!['model'], 'model-99');
    assert.deepEqual(db.trends('absent', range, now).points, []);
  }
});
