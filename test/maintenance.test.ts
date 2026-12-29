import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { changeWindows, maintenanceState, occurrence, type MaintenanceWindow } from '../src/maintenance.ts';
import { Store } from '../src/store.ts';

const minute = 60_000;
const start = Date.parse('2026-03-28T09:00Z');
const daily: MaintenanceWindow = { id: 'a', start, minutes: 30, zone: 'Europe/Rome', repeat: 'daily', note: '' };

test('recurrences keep local time across summer time changes, skip gaps and run only once in a fold', () => {
  assert.equal(occurrence(daily, start + 30 * minute)?.start, Date.parse('2026-03-29T08:00Z'));
  const early = { ...daily, start: Date.parse('2026-03-28T01:30Z') };
  assert.equal(occurrence(early, start)?.start, Date.parse('2026-03-30T00:30Z'));
  const weekly = { ...daily, repeat: 'weekly' as const, start: Date.parse('2026-10-18T00:30Z') };
  assert.equal(occurrence(weekly, Date.parse('2026-10-24T05:00Z'))?.start, Date.parse('2026-10-25T00:30Z'));
  assert.equal(occurrence(weekly, Date.parse('2026-10-25T01:30Z'))?.start, Date.parse('2026-11-01T01:30Z'));
});

test('overlapping windows include their start and exclude their end, ending early preserves future runs', () => {
  const longer = { ...daily, id: 'b', start: start + minute, minutes: 40, repeat: 'once' as const };
  const future = { ...longer, id: 'c', start: start + 50 * minute };
  const windows = [longer, daily, future];
  assert.deepEqual(maintenanceState(windows, start - 1), { until: null, next: start });
  assert.deepEqual(maintenanceState(windows, start), { until: start + 30 * minute, next: longer.start });
  assert.equal(maintenanceState(windows, longer.start).until, start + 41 * minute);
  assert.deepEqual(maintenanceState(windows, start + 41 * minute), { until: null, next: future.start });
  const result = changeWindows(windows, { action: 'end' }, longer.start);
  assert.deepEqual(result.windows.map((w) => w.start), [Date.parse('2026-03-29T08:00Z'), future.start]);
  assert.deepEqual(changeWindows(result.windows, { action: 'remove', id: 'a' }, longer.start).windows, [future]);
});

test('reject invalid or excessive windows and clean up expired one-offs', () => {
  const schedule = { action: 'schedule', start, minutes: 60 };
  for (const extra of [{ start: start - minute }, { start: start + 1 }, { minutes: 0 }, { minutes: 1.5 },
    { minutes: 10081 }, { minutes: 1440, repeat: 'daily' }, { zone: 'Unknown/Zone' }, { note: 'x'.repeat(121) },
    { repeat: 'monthly' }, { action: 'remove', id: 'missing' }, { action: 'end' }, { action: 'invalid' }]) {
    assert.throws(() => changeWindows([], { ...schedule, ...extra }, start - 1));
  }
  assert.throws(() => changeWindows(Array(50).fill(daily), schedule, start - 1));
  const once = changeWindows([], schedule, start - 1);
  assert.equal(changeWindows(once.windows, { action: 'start', minutes: 10 }, start + 60 * minute).windows.length, 1);
});

test('the running fleet changes state on time even when no poll completes at a boundary', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start - minute });
  const config = parseConfig({ servers: [{ id: 'a', url: 'http://192.0.2.1' }] });
  config.servers[0]!.maintenance = [daily, { ...daily, id: 'b', start: start + minute }];
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(() => { fleet.stop(); store.close(); });
  fleet.nodes[0]!.poll = async () => 60000;
  const states: (number | null)[] = [];
  fleet.onChange(() => states.push(fleet.snapshot().nodes[0]!.maintenanceUntil));
  fleet.start();
  t.mock.timers.tick(minute);
  t.mock.timers.tick(minute);
  t.mock.timers.tick(29 * minute);
  t.mock.timers.tick(minute);
  assert.deepEqual(states, [start + 30 * minute, start + 31 * minute, start + 31 * minute, null]);
  assert.deepEqual(store.events(0).map((e) => e.kind), ['maintenance-end', 'maintenance-start']);
  fleet.stop();
  t.mock.timers.tick(86400000);
  assert.equal(states.length, 4);
});
