import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Store } from '../src/store.ts';

const tails = (tps: number, ttft: number | null) => ({
  tpsP95: tps, tpsP99: tps, ttftP95: ttft, ttftP99: ttft, trend: { speed: null, latency: null },
});

test('opens a database made before the work meters, keeps its history and averages the new ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'fleet-'));
  try {
    const path = join(dir, 'fleet.db');
    const old = new DatabaseSync(path);
    for (const t of ['sample', 'minute']) old.exec(`CREATE TABLE ${t} (node TEXT, t INTEGER, cpu REAL, gpu REAL, npu REAL, gpuMem REAL, ram REAL, tps REAL, PRIMARY KEY (node, t)) WITHOUT ROWID`);
    old.exec(`INSERT INTO sample VALUES ('n', 1000, 1, 2, NULL, 4, 5, 6)`);
    old.close();
    for (let i = 0; i < 2; i++) new Store(path).close();
    const store = new Store(path);
    const meters = { cpu: 1, gpu: 2, npu: null, gpuMem: 4, ram: 5, tps: 6 };
    assert.deepEqual({ ...store.meters('n', 0)[0] }, { t: 1000, ...meters, read: null, requests: null });
    store.addMeters('n', 60_000, { ...meters, read: 100, requests: 1 });
    store.addMeters('n', 62_000, { ...meters, read: 300, requests: 3 });
    store.compact(120_000);
    assert.deepEqual({ ...store.minutes('n', 60_000)[0] }, { t: 60_000, ...meters, read: 200, requests: 2 });
    store.close();
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('a poll finishing after compaction contributes to the previous minute', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const sample = { gpu: null, npu: null, gpuMem: null, ram: null, tps: null, read: null, requests: null };
  store.addMeters('n', 55_000, { ...sample, cpu: 20 });
  store.compact(60_000);
  store.addMeters('n', 59_900, { ...sample, cpu: 80 });
  store.compact(120_000);
  assert.equal(store.minutes('n', 0)[0]!.cpu, 50);
});

test('comparison uses one measurement per reading, separates models and refreshes after inserts and expiry', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const day = 86_400_000;
  const add = (node: string, model: string, tps: number, ttft: number | null, time = day, outputTokens = 50) =>
    store.addRequest({ node, model, tps, ttft, t: time, outputTokens, count: 8, promptTokens: 10 });
  assert.deepEqual(store.speeds(), []);
  add('a', 'chat', 20, 2);
  add('a', 'chat', 60, 0.4);
  add('a', 'chat', 50, null);
  add('a', 'chat', 100, 8, day, 15);
  add('b', 'chat', 70, 0.5);
  add('a', 'other', 2, 0);
  const original = store.speeds();
  assert.equal(original.length, 3);
  assert.deepEqual(original[0], { node: 'a', model: 'chat', typical: 50, best: 60, answers: 3, ttft: 1.2, ttftAnswers: 2, ...tails(60, 2), last: day });
  assert.equal(original[2]!.ttft, 0);
  add('a', 'chat', 30, 0.6, day * 2);
  const updated = store.speeds();
  assert.deepEqual([updated[0]!.typical, updated[0]!.ttft, updated[0]!.last], [40, 0.6, day * 2]);
  assert.equal(updated[1]!.typical, 70);
  store.historyDays = 1;
  store.compact(3 * day);
  assert.deepEqual(store.speeds(), [{ node: 'a', model: 'chat', typical: 30, best: 30, answers: 1, ttft: 0.6, ttftAnswers: 1, ...tails(30, 0.6), last: 2 * day }]);
});

test('indexed medians match independently sorted values including ties, missing latency and short replies', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const rates: number[] = [], times: number[] = [];
  for (let i = 1; i <= 5000; i++) {
    const tps = 1 + (i * 31) % 99, ttft = i % 3 ? (i * 17) % 233 / 10 : null;
    const outputTokens = i % 4 ? 25 : 4;
    store.addRequest({ node: 'a', model: 'chat', t: i, count: 1, promptTokens: 10, outputTokens, tps, ttft });
    if (outputTokens >= 16) { rates.push(tps); if (ttft != null) times.push(ttft); }
  }
  const median = (a: number[]) => {
    a.sort((x, y) => x - y);
    return (a[Math.floor((a.length - 1) / 2)]! + a[Math.floor(a.length / 2)]!) / 2;
  };
  const speed = store.speeds()[0]!;
  assert.deepEqual([speed.typical, speed.ttft, speed.answers, speed.ttftAnswers], [median(rates), median(times), rates.length, times.length]);
  const rank = (v: number[], p: number) => v[Math.ceil(v.length * p / 100) - 1];
  assert.deepEqual([speed.tpsP95, speed.tpsP99, speed.ttftP95, speed.ttftP99],
    [rank(rates, 95), rank(rates, 99), rank(times, 95), rank(times, 99)]);
});

test('the speed of a model is the median of its real answers on one server', () => {
  const store = new Store(':memory:');
  const answer = (node: string, model: string, tps: number | null, outputTokens: number | null): void => store.addRequest({ t: 1, node, model, count: 1, promptTokens: 5, outputTokens, tps, ttft: null });
  for (const tps of [50, 40, 90]) answer('a', 'chat', tps, 100);
  answer('a', 'chat', 500, 3);
  answer('a', 'chat', null, 100);
  answer('a', 'emb', null, null);
  answer('b', 'chat', 10, 16);
  answer('b', 'chat', 20, 100);
  assert.deepEqual(store.speeds(), [
    { node: 'a', model: 'chat', typical: 50, best: 90, answers: 3, ttft: null, ttftAnswers: 0, ...tails(90, null), last: 1 },
    { node: 'b', model: 'chat', typical: 15, best: 20, answers: 2, ttft: null, ttftAnswers: 0, ...tails(20, null), last: 1 },
  ]);
  store.close();
});
