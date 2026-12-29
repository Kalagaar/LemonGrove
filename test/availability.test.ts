import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.ts';
import { NodeCollector } from '../src/collector.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

test('polling distinguishes transient failure, confirmed downtime, missing model and maintenance', async (t) => {
  const store = new Store(':memory:');
  const fake = new FakeLemonade();
  t.after(async () => { await fake.stop(); store.close(); });
  let now = 100000;
  const node = new NodeCollector({ id: 'a', name: 'Alfa', url: await fake.start(), alerts: [], requiredModels: ['chat'], maintenance: [] },
    store, 2, () => now);
  const poll = async (delta: number) => { now += delta; await node.poll(); };
  await poll(0);
  fake.models = [model('chat')];
  await poll(2000);
  fake.broken.add('/v1/health');
  await poll(2000);
  await poll(2000);
  assert.equal(node.readings.consecutive, 2);
  fake.broken.clear();
  await poll(10000);
  assert.equal(node.readings.consecutive, 0);
  assert.equal(node.readings.failures, 2);
  now += 2000;
  node.transition(now, now + 8000);
  await poll(4000);
  now += 4000;
  node.transition(now, null);
  await poll(2000);
  await poll(2000);
  const report = store.availability('a', 100000, now);
  assert.deepEqual([report.up, report.down, report.maintenance, report.unknown], [10000, 10000, 8000, 2000]);
  assert.deepEqual([report.mttr, report.outages, report.models[0]?.down], [10000, 1, 12000]);
});

test('availability excludes maintenance and gaps, separates missing models and splits UTC days', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const a = store.observe('a');
  const start = Date.UTC(2026, 10, 5) - 10000;
  const report = () => store.availability('a', start, start + 50000);
  assert.equal(report().uptime, null);
  const names = ['llm', 'embed'];
  a.record(start, 'up', 12000, names, ['embed']);
  a.record(start + 5000, 'up', 12000, names);
  a.record(start + 8000, 'down', 12000, names);
  a.record(start + 12000, 'up', 12000, names);
  a.record(start + 16000, 'maintenance', 12000);
  a.record(start + 21000, null, 12000);
  a.record(start + 25000, 'up', 12000);
  a.record(start + 40000, 'down', 12000, names);
  a.record(start + 42000, 'down', 12000, names);
  const r = report();
  assert.deepEqual([r.up, r.down, r.maintenance, r.unknown], [12000, 6000, 5000, 27000]);
  assert.deepEqual([r.outages, r.repaired, r.mttr], [2, 1, 4000]);
  assert.equal(r.uptime, 12000 / 18000 * 100);
  assert.deepEqual(r.calendar.map((d) => d.down), [2000, 4000]);
  assert.deepEqual(r.models.map((m) => [m.model, m.up, m.down]), [['llm', 12000, 6000], ['embed', 7000, 11000]]);
  assert.equal(store.availability('b', start, start + 100).uptime, null);
});

test('restart, partial outage, no telemetry and retention never invent downtime or a repair', (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const a = store.observe('a');
  a.record(0, 'up', 100);
  a.record(10, 'down', 100);
  a.record(30, 'down', 100);
  const b = store.observe('a');
  b.record(50, 'up', 100);
  b.record(70, 'up', 100);
  const report = store.availability('a', 20, 100);
  assert.deepEqual([report.down, report.up, report.unknown, report.mttr], [10, 20, 50, null]);
  store.historyDays = 1;
  store.compact(2 * 86400000);
  assert.equal(store.availability('a', 0, 100).uptime, null);
});
