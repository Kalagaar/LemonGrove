import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import filesystem, { mkdir, mkdtemp, rm, symlink, writeFile, readFile, lstat, readlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { inventory, inspectCache, changeCache, measureReads, parseAgent, countersDelta } from '../src/agent-storage.ts';

async function fixture(t: TestContext, viewType = 0xef53) {
  const root = await mkdtemp(join(tmpdir(), 'grove-storage-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const shared = join(root, 'pool'), view = join(root, 'view'), repo = 'models--team--chat';
  const statfs = filesystem.statfs;
  t.mock.method(filesystem,'statfs',async (path: string) => {
    const result = await statfs(path);
    return path === view ? { ...result, type: viewType } : result;
  });
  const src = join(shared, repo), dst = join(view, repo);
  const revision = 'a'.repeat(40);
  const file = 'snapshots/' + revision + '/chat.gguf';
  await mkdir(join(src, 'snapshots', revision), { recursive: true });
  await mkdir(join(src, 'blobs'));
  await mkdir(join(src, 'refs'));
  await mkdir(view);
  const data = Buffer.alloc(524288, 41);
  const digest = createHash('sha256').update(data).digest('hex');
  await writeFile(join(src, 'blobs', digest), data);
  await writeFile(join(src, 'refs/main'), revision);
  await symlink('../../blobs/' + digest, join(src, file));
  await symlink(src, dst, 'dir');
  await writeFile(join(shared, '.lemon-grove-volume'), 'pool');
  await writeFile(join(view, '.lemon-grove-volume'), 'alpha');
  const config = parseAgent({ node: 'alpha', view, shared, volume: 'pool', scope: 'container',
    models: [{ model: 'chat', repo, file, sha256: digest }] });
  return { config, root, src, dst, data, file, repo };
}

test('inventory follows only allowed cache links and keeps local directory precedence', async t => {
  const { config, root, repo } = await fixture(t);
  await mkdir(join(config.view, 'models--org--local'));
  await symlink(root, join(config.view, 'models--org--foreign'), 'dir');
  await symlink(join(root, 'absent'), join(config.view, 'models--org--broken'), 'dir');
  const result = await inventory(config);
  assert.equal(result.memory.scope, 'container');
  assert.equal(result.entries.find(e => e.repo === repo)?.location, 'shared');
  assert.equal(result.entries.find(e => e.repo.endsWith('local'))?.location, 'local');
  assert.equal(result.entries.find(e => e.repo.endsWith('foreign'))?.location, 'unknown');
  assert.equal(result.entries.find(e => e.repo.endsWith('broken'))?.location, 'broken');
  assert(!JSON.stringify(result).includes(root));
});

test('verified cache promotion preserves HF refs, blobs and rollback across refreshes', async t => {
  const { config, src, dst, data, file } = await fixture(t);
  const row = config.models[0]!;
  assert.equal((await inspectCache(config, row)).location, 'shared');
  await changeCache(config, row, 'local', async () => {});
  assert((await lstat(dst)).isDirectory());
  assert.deepEqual(await readFile(join(dst, file)), data);
  assert.equal(await readFile(join(dst, 'refs/main'), 'utf8'), 'a'.repeat(40));
  await changeCache(config, row, 'shared', async () => {});
  assert.equal(await readlink(dst), src);
  assert.deepEqual(await readFile(join(src, file)), data);
  await changeCache(config, row, 'local', async () => {});
  assert.deepEqual(await readFile(join(dst, file)), data);
});

test('read benchmark is bounded and counters distinguish resets and missing samples', async t => {
  const { config } = await fixture(t);
  const result = await measureReads(config, config.models[0]!);
  assert.equal(result.sequentialBytes, 524288);
  assert(result.randomReads > 0 && result.randomReads <= 128);
  assert(result.p95ms >= 0);
  assert.deepEqual(countersDelta({ rx: 30, faults: null, disk: 10 }, { rx: 25, faults: 10, disk: 50 }),
    { rx: null, faults: null, disk: 40 });
});

test('no cache switch on failed recheck, wrong marker, escaping symlink, bad digest or unknown repo', async t => {
  const { config, src, dst, root } = await fixture(t);
  const row = config.models[0]!;
  assert.throws(() => parseAgent({ ...config, models: [{ ...row, repo: '../x' }] }));
  assert.throws(() => parseAgent({ ...config, models: [{ ...row, file: 'snapshots/../file.gguf' }] }));
  await assert.rejects(changeCache(config, { ...row, sha256: '0'.repeat(64) }, 'local', async () => {}));
  await assert.rejects(changeCache(config, row, 'local', async () => { throw Error('busy'); }));
  await symlink(root, join(src, 'escape'));
  await assert.rejects(changeCache(config, row, 'local', async () => {}));
  await writeFile(join(config.view, '.lemon-grove-volume'), 'other');
  await assert.rejects(inspectCache(config, row));
  assert.equal(await readlink(dst), src);
});

test('agent is read only by default and requires fresh, explicit approval before switching', async t => {
  const { StorageAgent } = await import('../src/agent.ts');
  const { config, src, dst } = await fixture(t);
  const plan = { node: 'alpha', action: 'plan', model: 'chat' };
  const locked = new StorageAgent(config, async () => {});
  const preview = await locked.handle(plan);
  assert(!JSON.stringify(preview).includes(src));
  const move = { ...plan, action: 'prepare', target: 'local', revision: preview.revision };
  await assert.rejects(locked.handle(move));
  await assert.rejects(locked.handle({ ...plan, action: 'read' }));
  await assert.rejects(locked.handle({ ...plan, node: 'other' }));
  let checks = 0;
  const agent = new StorageAgent(config, async () => { checks++; }, { moves: true, reads: true });
  const result = await agent.handle(move);
  await assert.rejects(agent.handle(move));
  const query = { node: 'alpha', action: 'progress', id: result.id };
  await t.waitFor(async () => assert.equal((await agent.handle(query)).status, 'prepared'));
  assert.equal(await readlink(dst), src);
  await assert.rejects(agent.handle({ ...query, action: 'commit', id: 'foreign' }));
  await agent.handle({ ...query, action: 'commit' });
  assert.equal((await agent.handle(query)).status, 'switched');
  assert(checks >= 2);
  assert((await lstat(dst)).isDirectory());
});

for (const revoke of [true,false]) test('console commits a verified switch only with current approval, revoked=' + revoke, async t => {
  const { StorageAgent } = await import('../src/agent.ts');
  const { Models } = await import('../src/models.ts');
  const { Fleet } = await import('../src/collector.ts');
  const { Store } = await import('../src/store.ts');
  const { Probes } = await import('../src/probes.ts');
  const { parseConfig } = await import('../src/config.ts');
  const { config, dst } = await fixture(t);
  const agent = new StorageAgent(config, async () => {}, { reads: true, moves: true });
  const url = 'http://localhost', node = 'alpha';
  const store = new Store(':memory:');
  const fleet = new Fleet(parseConfig({ servers: [{ id: node, name: 'Alpha', url }] }),store);
  t.after(async () => { await fleet.drain(); store.close(); });
  const n = fleet.nodes[0]!;
  let enabled = false;
  Object.defineProperties(n,{ fresh: { value: true }, modelPlacement: { get: () => enabled } });
  n.state.commands = true;
  n.downloads = async () => [];
  n.residents = async () => ({ loaded: [], places: {} });
  n.verifyModel = async name => name === 'chat';
  const service = new Models(fleet,new Probes(fleet),[],[{ node,url,repositories: [],
    call: (action,data) => agent.handle({ node, action, ...data }) as Promise<never> }]);
  const send = (action: string, extra = {}) => service.request({ node, url, confirm: 'Alpha', model: 'chat', action, ...extra },'Ada');
  const plan = await send('cachePlan') as {revision: string};
  await send('read');
  await assert.rejects(send('read'));
  const move = { revision: plan.revision, target: 'local' };
  await assert.rejects(send('switch',move));
  enabled = true;
  await send('switch',move);
  enabled = !revoke;
  await t.waitFor(() => assert(!fleet.busy.has(node)), { timeout: 5000 });
  assert.equal((await lstat(dst)).isSymbolicLink(),revoke);
  assert.equal(store.modelOperations(node)[0]?.data.status,revoke ? 'failed' : 'switched');
});

test('a direct share supports bounded reads but never a repository switch', async t => {
  const { config } = await fixture(t);
  const direct = { ...config, view: config.shared };
  const m = config.models[0]!;
  assert.equal((await inventory(direct)).local,null);
  assert.equal((await measureReads(direct,m)).location,'shared');
  await assert.rejects(changeCache(direct,m,'local',async () => {}));
});

test('reject local drift and a changed source during operator review', async t => {
  const { config, src, dst } = await fixture(t);
  const m = config.models[0]!;
  await assert.rejects(changeCache(config,m,'local',async () => {
    await writeFile(join(src,'refs/main'),'changed');
  }));
  assert.equal(await readlink(dst),src);
  await changeCache(config,m,'local',async () => {});
  await assert.rejects(changeCache(config,m,'shared',async () => {
    await writeFile(join(dst,'refs/main'),'changed again');
  }));
  assert((await lstat(dst)).isDirectory());
});

test('Lemonade must register the active view and have no residents before a switch', async t => {
  const { localCheck } = await import('../src/agent.ts');
  const { config, src, dst, file } = await fixture(t);
  const m = config.models[0]!;
  let path = join(src,file), busy = false;
  t.mock.method(globalThis,'fetch',async (url: string) => {
    if (url.endsWith('health')) return Response.json({ all_models_loaded: busy ? [{}] : [] });
    if (url.endsWith('downloads')) return Response.json([]);
    return Response.json({ data: [{ id: m.model, downloaded: true, checkpoint_status: [{ type: 'main', present: true, path }] }] });
  });
  const check = localCheck(config,13305);
  await assert.rejects(check(m,'prepare'));
  path = join(dst,file);
  await check(m,'prepare');
  busy = true;
  await assert.rejects(check(m,'commit'));
  await check(m,'sample');
});

test('reject partial files, device names, streams and case aliases before copying', async t => {
  const { config, src } = await fixture(t);
  const { cachePlan } = await import('../src/agent-storage.ts');
  for (const name of ['x.part','x.TMP','aux.txt','con .gguf','com1','data:ads','bad.','REFS','trailing ']) {
    await writeFile(join(src,name),'unsafe');
    await assert.rejects(cachePlan(config,config.models[0]!),name);
    await rm(join(src,name));
  }
});

test('reject an earlier staged file changed while later files are still copying', async t => {
  const { config, src, dst } = await fixture(t);
  const { readdirSync, writeFileSync } = await import('node:fs');
  await writeFile(join(src,'zzz'),'last');
  let changed = false;
  await assert.rejects(changeCache(config,config.models[0]!,'local',async () => {},size => {
    if (size !== 4) return;
    const stage = readdirSync(config.view).find(x => x.startsWith('.grove-stage-'))!;
    writeFileSync(join(config.view,stage,'refs/main'),'b'.repeat(40));
    changed = true;
  }));
  assert(changed);
  assert.equal(await readlink(dst),src);
});

test('approval cannot substitute a same-size inode with restored timestamps', async t => {
  const { config, src, dst } = await fixture(t);
  const { readdir, rename, utimes } = await import('node:fs/promises');
  await assert.rejects(changeCache(config,config.models[0]!,'local',async () => {
    const stage = (await readdir(config.view)).find(x => x.startsWith('.grove-stage-'))!;
    const path = join(config.view,stage,'refs/main');
    const before = await lstat(path);
    await writeFile(path + '.new','b'.repeat(40));
    await utimes(path + '.new',before.atime,before.mtime);
    await rename(path + '.new',path);
  }));
  assert.equal(await readlink(dst),src);
});

test('direct share and malformed agent grants never authorize changes', async t => {
  const { config } = await fixture(t);
  const { StorageAgent } = await import('../src/agent.ts');
  const agent = new StorageAgent({ ...config, view: config.shared },async () => {},{ moves: true, reads: 'true' as never });
  const input = { node: config.node, model: 'chat' };
  const report = await agent.handle({ ...input, action: 'inventory' });
  assert.equal(report.moves,false);
  await assert.rejects(agent.handle({ ...input, action: 'plan' }));
  await assert.rejects(agent.handle({ ...input, action: 'read' }));
});

test('a remote view cannot pose as a local destination', async t => {
  const { config } = await fixture(t,0x6969);
  assert.equal((await inventory(config)).kind,'unknown');
  await assert.rejects(inspectCache(config,config.models[0]!));
});

test('a lost commit reply blocks writers after restart until a terminal status is verified', async t => {
  const { Models } = await import('../src/models.ts');
  const { Fleet } = await import('../src/collector.ts');
  const { Store } = await import('../src/store.ts');
  const { Probes } = await import('../src/probes.ts');
  const { parseConfig } = await import('../src/config.ts');
  const { StorageAgent } = await import('../src/agent.ts');
  const { config } = await fixture(t);
  const agent = new StorageAgent(config,async () => {},{ moves: true });
  const url = 'http://localhost', node = 'alpha';
  const store = new Store(':memory:');
  const fleet = new Fleet(parseConfig({ servers: [{ id: node, name: 'Alpha', url },
    { id: 'bravo', name: 'Bravo', url: 'http://localhost:9000' }] }),store);
  t.after(async () => { await fleet.drain(); store.close(); });
  for (const n of fleet.nodes) {
    Object.defineProperties(n,{ fresh: { value: true }, modelPlacement: { value: true }, modelDownloads: { value: true } });
    n.downloads = async () => [];
    n.residents = async () => ({ loaded: [], places: {} });
    n.verifyModel = async name => name === 'chat';
    n.modelLibrary = async () => [];
  }
  let lost = false, commits = 0;
  const create = () => new Models(fleet,new Probes(fleet),[],[{ node,url,repositories: [],
    call: async (action,data) => {
      if (action === 'commit') { commits++; lost = true; }
      const result = await agent.handle({ node, action, ...data });
      if (lost) throw Error('Connection lost');
      return result as never;
    } }]);
  const service = create();
  const input = { node, url, confirm: 'Alpha', model: 'chat' };
  const plan = await service.request({ ...input, action: 'cachePlan' },'Ada') as {revision: string};
  await service.request({ ...input, action: 'switch', target: 'local', revision: plan.revision },'Ada');
  await t.waitFor(() => assert.equal(store.modelOperations(node)[0]?.data.status,'unknown'), { timeout: 8000 });
  const restarted = create();
  const pull = () => restarted.request({ node: 'bravo', url: 'http://localhost:9000', confirm: 'Bravo',
    action: 'pull', volume: null, model: 'chat' },'Ada');
  await assert.rejects(pull(),/unresolved/i);
  lost = false;
  await restarted.tick();
  assert.equal(store.modelOperations(node)[0]?.data.status,'switched');
  assert.equal(commits,1);
  await assert.rejects(pull(),/catalog/);
});

test('interrupted copy preserves the live link and never activates incomplete data', async t => {
  const { config, src, dst } = await fixture(t);
  await assert.rejects(changeCache(config,config.models[0]!,'local',async () => {},() => { throw Error('Interrupted'); }));
  assert.equal(await readlink(dst),src);
});

test('lost acknowledgement of activation preserves evidence and marks the agent uncertain', async t => {
  const { config, src, dst, repo } = await fixture(t);
  const { StorageAgent } = await import('../src/agent.ts');
  const agent = new StorageAgent(config,async () => {},{ moves: true });
  const input = { node: config.node, model: 'chat' };
  const plan = await agent.handle({ ...input, action: 'plan' });
  const { id } = await agent.handle({ ...input, action: 'prepare', target: 'local', revision: plan.revision });
  const query = { node: config.node, action: 'progress', id };
  await t.waitFor(async () => assert.equal((await agent.handle(query)).status,'prepared'),{ timeout: 5000 });
  const rename = filesystem.rename;
  t.mock.method(filesystem,'rename',async (from: string, to: string) => {
    await rename(from,to);
    if (to === dst) throw Error('Lost acknowledgement');
  });
  assert.equal((await agent.handle({ ...query, action: 'commit' })).status,'unknown');
  assert.equal(await readlink(join(config.view,'.grove-' + repo,'link')),src);
  assert((await lstat(dst)).isDirectory());
  await assert.rejects(agent.handle({ ...input, action: 'plan' }));
});
