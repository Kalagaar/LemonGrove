import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { Probes } from '../src/probes.ts';
import { compare } from '../src/performance.ts';
import { FakeLemonade, model } from './fake-lemonade.ts';

async function setup(t: TestContext, count = 1) {
  const fake = Array.from({ length: count }, () => new FakeLemonade());
  const config = parseConfig({ servers: await Promise.all(fake.map(async (f, i) => {
    f.apiKey = 'local-secret';
    f.models = [model('chat', { pinned: true })];
    return { id: 's' + i, name: 'Test ' + i, url: await f.start() };
  })) });
  for (const s of config.servers) { s.commands = true; s.apiKey = 'local-secret'; }
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  const settings = new Settings(store, fleet, config, {});
  const runner = new Probes(fleet);
  t.after(async () => {
    settings.notifications.stop();
    await fleet.drain();
    await Promise.all(fake.map((f) => f.stop()));
    store.close();
  });
  const targets = config.servers.map(({ id, name, url }) => ({ node: id, confirm: name, url }));
  const configure = (minutes = 5, deviation = 30) => settings.performance({ ...targets[0], model: 'chat', minutes, deviation }, 'Ada');
  const poll = async () => { await Promise.all(fleet.nodes.map((n) => n.poll())); fleet.changed(); };
  await poll();
  const benchmark = { kind: 'benchmark', model: 'chat', targets };
  const incidents = () => store.incidents.list(true, '', 'active', Number.MAX_SAFE_INTEGER).items;
  return { fake, fleet, store, settings, runner, targets, configure, poll, benchmark, incidents };
}

test('benchmark uses identical fixed prompts, bounded tokens and one batch, never stores generated text', async (t) => {
  const { runner, fake, store, benchmark, poll } = await setup(t, 2);
  const measured = await runner.run({ ...benchmark, prompt: 'ignored', max_tokens: 10000 }, 'Ada');
  assert.equal(measured.length, 2);
  assert.equal(measured[0]!.batch, measured[1]!.batch);
  assert.deepEqual(fake[0]!.completions, fake[1]!.completions);
  assert.equal(fake[0]!.completions[0]!['max_tokens'], 64);
  assert.doesNotMatch(JSON.stringify(fake[0]!.completions), /ignored/);
  assert.doesNotMatch(JSON.stringify(runner.view('')), /local-secret|counting|OK|messages/);
  for (const row of measured) {
    assert.equal(row.outcome, 'passed');
    assert.equal(row.tokens, 2);
    assert.ok(row.ttft !== null && row.ttft > 0 && row.ttft <= row.duration!);
  }
  assert.equal(runner.view('s1').items.length, 1);
  await assert.rejects(runner.run(benchmark, 'Ada'), /last minute/);
  const m = fake[0]!.models[0]!;
  m.requests++; m.tps = 999; m.outputTokens = 64;
  await wait(5);
  await poll();
  assert.equal(store.requests('s0', 5).length, 0);
  m.requests++; m.tps = 42;
  await poll();
  assert.equal(store.speeds()[0]?.typical, 42);
  store.compact(Date.now() + 40 * 86400000);
  assert.equal(runner.view('').items.length, 0);
});

test('rejects stale approvals, unknown models and duplicate targets before any request', async (t) => {
  const { runner, settings, targets, benchmark, configure, fake } = await setup(t);
  for (const extra of [{ model: 'other' }, { kind: 'unknown' }, { kind: 'synthetic' }, { targets: [...targets, ...targets] },
    { targets: [{ ...targets[0], url: 'https://other.invalid' }] }, { targets: [{ ...targets[0], confirm: '' }] }]) {
    await assert.rejects(runner.run({ ...benchmark, ...extra }, 'Ada'));
  }
  assert.throws(() => configure(2));
  assert.throws(() => configure(5, 2));
  configure();
  settings.update('s0', { ...settings.view().servers[0], commands: false });
  assert.equal(settings.view().servers[0]!.synthetic, undefined);
  assert.throws(() => configure());
  await assert.rejects(runner.run(benchmark, 'Ada'));
  assert.equal(fake[0]!.completions.length, 0);
});

test('fresh preflight checks resident model, maintenance, high load and queued work', async (t) => {
  const { runner, settings, fake, fleet, poll, configure } = await setup(t);
  const f = fake[0]!;
  configure();
  const due = async () => {
    await runner.tick(runner.view('').nodes[0]!.next!);
    assert.equal(runner.view('').items[0]?.outcome, 'skipped');
  };
  f.models[0]!.busy = true;
  await due();
  f.models = [];
  await due();
  f.models = [model('chat', { waiting: 1 })];
  await poll();
  await due();
  f.models[0]!.waiting = 0;
  f.stats.gpu = 95;
  await poll();
  await due();
  f.stats.gpu = 5;
  await poll();
  settings.maintenance('s0', { action: 'start', minutes: 5 }, 'Ada');
  await due();
  assert.equal(f.completions.length, 0);
  assert.equal(fleet.snapshot().nodes[0]!.warnings.length, 0);
});

test('checks open one incident on malformed or failed streams, skip missed slots and resolve on successful inference', async (t) => {
  const { runner, configure, fleet, fake, incidents } = await setup(t);
  const f = fake[0]!, good = f.stream;
  configure();
  const due = runner.view('').nodes[0]!.next!;
  await runner.tick(due - 1);
  assert.equal(f.completions.length, 0);
  f.stream = 'data: {"choices":[]}\n\ndata: [DONE]\n\n';
  await runner.tick(due);
  assert.equal(f.completions[0]!['max_tokens'], 16);
  assert.equal(incidents()[0]?.rule, 'synthetic');
  const again = new Probes(fleet);
  await again.tick(due + 1);
  assert.equal(f.completions.length, 1);
  f.broken.add('/v1/chat/completions');
  await again.tick(due + 30 * 60000);
  assert.equal(incidents().length, 1);
  assert.equal(again.view('').items.length, 2);
  assert.equal(again.view('').items[0]!.reason, 'HTTP 500');
  f.broken.clear(); f.stream = good;
  await again.tick(due + 35 * 60000);
  assert.equal(incidents().length, 0);
  assert.equal(again.view('').items[0]!.outcome, 'passed');
});

test('an in-flight check holds the command lock and maintenance cancels it without opening an incident', async (t) => {
  const { runner, settings, fleet, configure, fake, benchmark, incidents } = await setup(t);
  configure();
  fake[0]!.completionDelay = 300;
  const job = runner.run({ ...benchmark, kind: 'synthetic' }, 'Ada');
  assert.ok(fleet.busy.has('s0'));
  await assert.rejects(runner.run(benchmark, 'Ada'));
  for (let i = 0; i < 100 && !fake[0]!.completions.length; i++) await wait(5);
  assert.equal(fake[0]!.completions.length, 1);
  settings.maintenance('s0', { action: 'start', minutes: 5 }, 'Ada');
  assert.equal((await job)[0]?.outcome, 'skipped');
  assert.ok(!fleet.busy.size);
  assert.equal(incidents().length, 0);
});

test('only three concurrent checks run and an overdue server gets priority on the next tick', async (t) => {
  const { runner, fake, targets, settings } = await setup(t, 4);
  for (const target of targets) settings.performance({ ...target, minutes: 5, model: 'chat', deviation: 0 }, 'Ada');
  const start = Date.now() + 300001;
  await runner.tick(start);
  assert.deepEqual(fake.map((f) => f.completions.length), [1, 1, 1, 0]);
  await runner.tick(start + 300001);
  assert.deepEqual(fake.map((f) => f.completions.length), [2, 2, 1, 1]);
});

test('no recorded stream content or invented token counts, even with missing usage or excessive data', async (t) => {
  const { runner, fake, benchmark } = await setup(t, 2);
  fake[0]!.stream = 'data: {"choices":[{"delta":{"content":"private text"},"finish_reason":"stop"}]}\r\n\r\ndata: [DONE]';
  fake[1]!.stream = 'x'.repeat(262145);
  const items = await runner.run(benchmark, 'Ada');
  assert.deepEqual(items.map((r) => [r.outcome, r.tokens]), [['passed', null], ['failed', null]]);
  assert.equal(items[1]!.reason, 'Response too large');
  assert.doesNotMatch(JSON.stringify(runner.view('')), /private text|xxxx/);
});

test('separate anomaly and synthetic settings, model signal retention and retirement on disabling', async (t) => {
  const { runner, fake, benchmark, configure, incidents, fleet } = await setup(t);
  configure();
  fake[0]!.broken.add('/v1/chat/completions');
  await runner.run({ ...benchmark, kind: 'synthetic' }, 'Ada');
  configure(5, 0);
  assert.equal(fleet.snapshot().nodes[0]!.warnings[0]!.rule, 'synthetic');
  assert.equal(incidents().length, 1);
  configure(0, 0);
  assert.equal(incidents().length, 0);
  assert.equal(fleet.store.incidents.list(true, '', 'closed', Number.MAX_SAFE_INTEGER).items[0]?.status, 'retired');
});

test('anomalies require evidence and keep their original reference through a sustained slowdown', async (t) => {
  const { store, fake, incidents, poll, configure } = await setup(t);
  assert.equal(compare(Array(24).fill(10)), null);
  assert.equal(compare(Array(25).fill(0)), null);
  assert.equal(compare([null, ...Array(24).fill(10)]), null);
  configure(0, 30);
  const m = fake[0]!.models[0]!;
  for (let i = 0; i < 20; i++) store.addRequest({ node: 's0', model: 'chat', t: i, count: 1, promptTokens: 10, outputTokens: 20, tps: 100, ttft: 1 });
  async function answer(speed: number, latency: number) {
    m.tps = speed; m.ttft = latency; m.outputTokens = 20; m.requests++;
    await poll();
  }
  for (let i = 0; i < 4; i++) await answer(50, 2);
  assert.equal(incidents().length, 0);
  await answer(50, 2);
  assert.deepEqual(incidents().map((r) => r.rule).sort(), ['latency','slowdown']);
  assert.deepEqual(store.speeds()[0]!.trend.speed, { recent: 50, baseline: 100, percent: -50 });
  for (let i = 0; i < 25; i++) await answer(50, 2);
  assert.equal(incidents().length, 2);
  for (let i = 0; i < 3; i++) await answer(95, 1.1);
  assert.equal(incidents().length, 0);
});
