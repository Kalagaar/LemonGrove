import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'incidents-'));
  const server = new FakeLemonade();
  const config = parseConfig({ servers: [{ id: 'a', name: 'Alfa', url: await server.start(), requiredModels: ['chat'] }] });
  const open = () => {
    const store = new Store(join(dir, 'test.db'));
    const fleet = new Fleet(config, store);
    const settings = new Settings(store, fleet, config, {});
    const center = store.incidents;
    const entries = (admin = true) => center.list(admin, '', 'all', Number.MAX_SAFE_INTEGER).items;
    const poll = async () => { await fleet.nodes[0]!.poll(); fleet.changed(); };
    const close = () => { settings.notifications.stop(); store.close(); };
    return { center, poll, settings, entries, close, store };
  };
  let target = open();
  t.after(async () => { target.close(); await server.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { ...target, server, restart() { target.close(); target = open(); return target; } };
}

test('incidents survive a restart without delivery, preserve private notes and auto-resolve on observed recovery', async (t) => {
  const s = await setup(t);
  await s.poll(); await s.poll();
  assert.equal(s.entries().length, 1);
  const { id } = s.entries()[0]!;
  const act = (input: object) => s.center.update({ id, ...input }, 'Ada', ['Ada','Bob']);
  assert.throws(() => act({ action: 'assign', assignee: 'Nobody' }));
  assert.throws(() => act({ action: 'comment', text: ' ' }));
  act({ action: 'acknowledge' });
  assert.throws(() => act({ action: 'acknowledge' }));
  act({ action: 'assign', assignee: 'Bob' });
  act({ action: 'comment', text: 'private admin note' });
  assert.doesNotMatch(JSON.stringify(s.entries(false)), /Ada|Bob|private admin note/);
  const again = s.restart();
  await again.poll();
  assert.deepEqual(again.entries().map((i) => [i.id, i.status, i.assignee]), [[id,'acknowledged','Bob']]);
  assert.match(again.center.history(id)[0]!.text, /private admin note/);
  s.server.models = [model('chat')];
  again.settings.maintenance('a', { action: 'start', minutes: 5 }, 'Ada');
  await again.poll();
  assert.equal(again.entries()[0]?.closed, null);
  again.settings.maintenance('a', { action: 'end' }, 'Ada');
  assert.equal(again.entries()[0]?.closed, null);
  await again.poll();
  assert.equal(again.entries()[0]?.status, 'resolved');
  assert.equal(again.center.history(id).length, 5);
  assert.throws(() => again.center.update({ id, action: 'comment', text: 'later' }, 'Ada', ['Ada']));
  s.server.models = [];
  await again.poll();
  assert.equal(again.entries().length, 2);
  assert.notEqual(again.entries()[0]?.id, id);
});

test('server removal retires incidents, pagination is stable and retention purges only closed entries', async (t) => {
  const s = await setup(t);
  s.settings.update('a', { ...s.settings.view().servers[0], requiredModels: Array.from({ length: 50 }, (_, i) => 'm' + i), alerts: ['empty'] });
  await s.poll();
  const first = s.center.list(true, 'a', 'active', Number.MAX_SAFE_INTEGER);
  assert.equal(first.active, 51);
  assert.ok(first.more);
  assert.equal(s.center.list(true, 'a', 'active', first.items.at(-1)!.id).items.length, 1);
  s.store.compact(Date.now() + 40 * 86400000);
  assert.equal(s.entries().length, 50);
  s.settings.remove('a');
  assert.equal(s.entries()[0]?.status, 'retired');
  assert.equal(s.center.list(true, '', 'active', Number.MAX_SAFE_INTEGER).items.length, 0);
  s.store.compact(Date.now() + 40 * 86400000);
  assert.equal(s.entries().length, 0);
  assert.equal(s.center.history(1).length, 0);
});
