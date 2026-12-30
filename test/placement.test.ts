import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readlink, symlink, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { parseRoutes, relocate, inspectRoute } from '../src/placement.ts';

test('verified relocation switches only the managed link and preserves the source and other mounts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'placement-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const shared = join(dir, 'shared.gguf'), local = join(dir, 'disk', 'local.gguf'), link = join(dir, 'route.gguf');
  const bytes = Buffer.from('GGUF fixture');
  const route = { node: 'alpha', url: 'http://localhost', model: 'chat', shared, local, link,
    volume: 'orchard', sha256: createHash('sha256').update(bytes).digest('hex') };
  assert.throws(() => parseRoutes([route, { ...route, node: 'beta' }]));
  assert.throws(() => parseRoutes([{ ...route, link: shared }]));
  await mkdir(join(dir, 'disk'));
  await writeFile(join(dir, '.lemon-grove-volume'), 'orchard');
  await writeFile(shared, bytes);
  await symlink(shared, link);
  const check = async () => {};
  await assert.rejects(inspectRoute(route));
  await writeFile(join(dir, 'disk', '.lemon-grove-volume'), 'alpha');
  assert.equal((await inspectRoute(route)).current, 'shared');
  await assert.rejects(relocate({ ...route, sha256: '0'.repeat(64) }, 'local', check));
  await assert.rejects(readFile(local));
  await relocate(route, 'local', check);
  assert.equal(await readlink(link), local);
  assert.deepEqual(await readFile(local), bytes);
  assert.deepEqual(await readFile(shared), bytes);
  await assert.rejects(relocate(route, 'shared', async () => { throw Error('busy'); }));
  assert.equal(await readlink(link), local);
  await relocate(route, 'shared', check);
  await writeFile(local, 'unrelated');
  await assert.rejects(relocate(route, 'local', check));
  assert.equal(await readlink(link), shared);
  assert.equal(await readFile(local, 'utf8'), 'unrelated');
});

test('distribution refuses missing permission and loaded models, then verifies a multi-chunk transfer and rollback', async t => {
  const { Fleet } = await import('../src/collector.ts');
  const { Store } = await import('../src/store.ts');
  const { parseConfig } = await import('../src/config.ts');
  const { Models } = await import('../src/models.ts');
  const { Probes } = await import('../src/probes.ts');
  const dir = await mkdtemp(join(tmpdir(), 'placement-'));
  const config = parseConfig({ servers: [{ id: 'alpha', name: 'Alpha', url: 'http://localhost' }] });
  const store = new Store(':memory:');
  const fleet = new Fleet(config, store);
  t.after(async () => { await fleet.drain(); store.close(); await rm(dir, { recursive: true, force: true }); });
  const n = fleet.nodes[0]!;
  let loaded = true, matches = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/v1/system-info')) return Response.json({ recipes: { llamacpp: { backends: { cpu: { state: 'installed' } } } } });
    if (url.endsWith('/v1/models')) return Response.json({ data: [{ id: 'chat', downloaded: true, recipe: 'llamacpp' }] });
    if (url.endsWith('/v1/models?include_paths=true')) return Response.json({ data: [
      { id: 'chat', downloaded: true, checkpoint_status: [
        { type: 'main', present: true, path: matches ? join(dir, 'route.gguf') : join(dir, 'other.gguf') },
      ] },
    ] });
    if (url.endsWith('/v1/health')) return Response.json({ all_models_loaded: loaded ? [{ model_name: 'chat' }] : [] });
    return Response.json({});
  });
  await n.poll();
  const bytes = Buffer.alloc(350000, 12);
  const route = { node: 'alpha', url: 'http://localhost', model: 'chat', shared: join(dir, 'shared.gguf'),
    local: join(dir, 'disk', 'local.gguf'), link: join(dir, 'route.gguf'), volume: 'pool',
    sha256: createHash('sha256').update(bytes).digest('hex') };
  await mkdir(join(dir, 'disk'));
  await writeFile(join(dir, '.lemon-grove-volume'), 'pool');
  await writeFile(join(dir, 'disk', '.lemon-grove-volume'), 'alpha');
  await writeFile(route.shared, bytes);
  await symlink(route.shared, route.link);
  const service = new Models(fleet, new Probes(fleet), [route]);
  const input = { action: 'move', node: 'alpha', url: route.url, model: 'chat', target: 'local',
    bytes: bytes.length, existing: null, confirm: 'Alpha' };
  const move = () => service.request(input, 'Ada');
  await assert.rejects(move());
  n.reconfigure({ ...config.servers[0]!, modelPlacement: true }, 2);
  await assert.rejects(move());
  loaded = false;
  await assert.rejects(move(), /checkpoint/);
  matches = true;
  await move();
  await t.waitFor(() => assert(!fleet.busy.has('alpha')));
  assert.equal(await readlink(route.link), route.local);
  assert.deepEqual(await readFile(route.local), bytes);
  assert.equal(store.modelOperations('alpha')[0]?.data.status, 'switched');
  const info = await service.request({ ...input, action: 'inspect' }, 'Ada');
  assert(!JSON.stringify(info).includes(dir));
  await assert.rejects(move());
  await service.request({ ...input, target: 'shared', existing: bytes.length }, 'Ada');
  await t.waitFor(() => assert(!fleet.busy.has('alpha')));
  assert.equal(await readlink(route.link), route.shared);
});
