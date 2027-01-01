import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, mkdirSync, openSync, readdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';
import { agentPackage, previousAgentPackage, verifyAgentPackage } from '../src/agent-package.ts';

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const release = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
function folder(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'grove-package-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('reproducible inventory archive has a closed file list and independently verifiable hashes', t => {
  const cwd = folder(t), p = agentPackage();
  assert.deepEqual(p, agentPackage());
  assert.equal(p.version, release);
  assert.equal(p.filename, 'lemon-grove-agent-' + release + '-linux-x64.tar');
  assert.equal(p.signed, false);
  assert.equal(p.sha256, digest(p.bytes));
  assert.equal(p.size, p.bytes.length);
  assert.deepEqual(verifyAgentPackage(p.bytes, p.sha256), p);
  writeFileSync(join(cwd,p.filename), p.bytes);
  execFileSync('tar', ['-xf',p.filename], { cwd, stdio: 'ignore' });
  assert.deepEqual(readdirSync(cwd).sort(), ['LICENSE.md','SHA256SUMS',p.filename,'manifest.json','package.json','src']);
  assert.deepEqual(readdirSync(join(cwd,'src')), ['agent-setup.ts','agent.ts']);
  const sums = readFileSync(join(cwd,'SHA256SUMS'),'utf8').trimEnd().split('\n');
  assert.equal(sums.length,5);
  for (const line of sums) {
    const [sha, name] = line.split('  ');
    assert(['package.json','LICENSE.md','src/agent.ts','src/agent-setup.ts','manifest.json'].includes(name!));
    assert.equal(digest(readFileSync(join(cwd,name!))),sha);
  }
  if (process.platform === 'linux') execFileSync('sha256sum', ['-c','SHA256SUMS'], { cwd, stdio: 'ignore' });
  const source = readFileSync(join(cwd,'src/agent.ts'),'utf8');
  assert.doesNotMatch(source, /changeCache|measureReads|LEMONADE_API_KEY|node:child_process|rename\(/);
});

test('extracted Linux agent runs inventory and refuses missing identity, grants and non-inventory commands',
  { skip: process.platform !== 'linux' || process.arch !== 'x64' || !process.versions.node.startsWith('24.') }, async t => {
    const cwd = folder(t), root = folder(t), p = agentPackage();
    writeFileSync(join(cwd,p.filename), p.bytes);
    execFileSync('tar', ['-xf',p.filename], { cwd, stdio: 'ignore' });
    const output = join(cwd,'output.json');
    const config = { node: 'alpha', machine: 'machine-1', scope: 'unknown', volume: 'pool', view: root, shared: root,
      models: [], reads: false, moves: false };
    const run = (patch: object, command = 'inventory') => {
      writeFileSync(join(cwd,'input.json'),JSON.stringify({ ...config, ...patch }));
      const fd = openSync(output,'w');
      try {
        const result = spawnSync(process.execPath,['src/agent.ts',command,'input.json'],
          { cwd, timeout: 5000, stdio: ['ignore',fd,'ignore'] });
        assert.ifError(result.error);
        return result.status;
      } finally { closeSync(fd); }
    };
    assert.equal(run({}),0);
    const report = JSON.parse(readFileSync(output,'utf8'));
    assert.equal(report.version,release);
    assert.equal(report.inventoryOnly,true);
    assert.equal(report.protocol,1);
    assert.equal(report.machine,config.machine);
    assert.equal(report.moves,false);
    assert.equal(report.reads,false);
    assert.deepEqual(report.models,[]);
    for (const patch of [{ machine: undefined }, { reads: true }, { moves: true }, { models: [{}] }, { grants: {} }]) {
      assert.equal(run(patch),1);
    }
    assert.equal(run({},'prepare'),1);
    const standalone={protocol:2,agentId:'1c810765-85d5-45a8-8462-d1dced91b45a',node:undefined,volume:undefined,
      view:undefined,shared:undefined,models:undefined,reads:undefined,moves:undefined};
    assert.equal(run(standalone),0);
    const sample=JSON.parse(readFileSync(output,'utf8'));
    assert.equal(sample.protocol,2);
    assert.equal(sample.version,release);
    assert.equal(sample.agentId,standalone.agentId);
    assert.equal(sample.metrics.cpu,null);
    assert.equal(run({...standalone,reads:true}),1);
    const module: typeof import('../src/agent-inventory.ts') = await import(pathToFileURL(join(cwd,'src/agent.ts')).href);
    const handle = module.inventoryHandler({ ...config, scope: 'unknown' });
    for (const action of ['read','plan','sample','prepare','progress','commit','install']) {
      await assert.rejects(handle({ action, node: config.node }));
    }
    await assert.rejects(handle({ action: 'inventory', node: 'other' }));
    assert.equal((await handle({ action: 'inventory', node: config.node })).version,release);
  });

test('verification rejects changed payloads, malformed headers, extra data and incorrect pins', () => {
  const { bytes, sha256 } = agentPackage();
  assert.throws(() => verifyAgentPackage(bytes, '0'.repeat(64)), /integrity/);
  assert.throws(() => verifyAgentPackage(bytes, sha256.toUpperCase()), /integrity/);
  for (const index of [0, 156, bytes.indexOf('Inventory agent unavailable'),bytes.indexOf('src/agent-setup.ts'), bytes.indexOf('lab only'), bytes.length-1]) {
    assert(index >= 0);
    const changed = Buffer.from(bytes);
    changed[index] = changed[index]! ^ 1;
    assert.throws(() => verifyAgentPackage(changed,digest(changed)), /integrity/);
  }
  for (const changed of [bytes.subarray(0,-512), Buffer.concat([bytes,bytes]), Buffer.alloc(1048577)]) {
    assert.throws(() => verifyAgentPackage(changed,digest(changed)), /integrity/);
  }
});

test('manual rollback requires a strictly older compatible archive and an independent exact digest', async t => {
  const cwd = folder(t), p = agentPackage();
  const file = join(cwd,'private-file.tar');
  const reject = (pin: string) => assert.throws(() => previousAgentPackage(file,pin),
    e => e instanceof Error && !e.message.includes('private-file') && /previous/.test(e.message));
  reject(p.sha256);
  writeFileSync(file,p.bytes);
  reject(p.sha256);
  // Build an isolated prior-format fixture without changing the product version.
  mkdirSync(join(cwd,'src'));
  for (const name of ['LICENSE.md','src/agent-package.ts','src/agent-inventory.ts']) {
    copyFileSync(new URL('../' + name, import.meta.url),join(cwd,name));
  }
  writeFileSync(join(cwd,'package.json'),JSON.stringify({ type: 'module', version: '0.9.9' }));
  const builder=join(cwd,'src/agent-package.ts');
  writeFileSync(builder,readFileSync(builder,'utf8').replace(", text('./agent-setup.ts')",""));
  const build: typeof import('../src/agent-package.ts') = await import(pathToFileURL(join(cwd,'src/agent-package.ts')).href);
  const old = build.agentPackage();
  assert.throws(() => build.previousAgentPackage(file,p.sha256),/previous/);
  writeFileSync(join(cwd,'package.json'),JSON.stringify({ type: 'module', version: '0.10.0' }));
  assert.equal(build.agentPackage().version, old.version);
  writeFileSync(file,old.bytes);
  reject(p.sha256);
  assert.deepEqual(previousAgentPackage(file,old.sha256),old);
  writeFileSync(file,Buffer.alloc(1048577));
  reject(old.sha256);
});

test('packaged offline preflight validates TLS and config without disclosing paths or opening a listener',
  {skip:process.platform!=='linux'||process.arch!=='x64'},t=>{
    const cwd=folder(t), p=agentPackage();
    writeFileSync(join(cwd,p.filename),p.bytes);
    execFileSync('tar',['-xf',p.filename],{cwd,stdio:'ignore'});
    const cert=join(cwd,'test.crt'),key=join(cwd,'test.key'),ca=join(cwd,'test.ca');
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
      '-days','2','-keyout',join(cwd,'ca.key'),'-out',ca,'-subj','/CN=private-ca','-addext','basicConstraints=critical,CA:TRUE'],
      {cwd,stdio:'ignore'});
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
      '-days','2','-keyout',key,'-out',cert,'-subj','/CN=private-test','-addext','basicConstraints=critical,CA:FALSE','-addext','subjectAltName=DNS:example.invalid'],
      {cwd,stdio:'ignore'});
    const config={protocol:2,machine:'guest',scope:'unknown',agentId:'1c810765-85d5-45a8-8462-d1dced91b45a',ca,cert,key};
    function run(patch:object,status:number) {
      writeFileSync(join(cwd,'agent.json'),JSON.stringify({...config,...patch}));
      const file=join(cwd,'report.json'),fd=openSync(file,'w');
      try {
        const output=spawnSync(process.execPath,['src/agent.ts','preflight','agent.json'],{cwd,timeout:6000,stdio:['ignore',fd,fd]});
        assert.ifError(output.error);
        assert.equal(output.status,status);
      } finally { closeSync(fd); }
      const text=readFileSync(file,'utf8');
      assert.doesNotMatch(text,/private-test|test.key|test.crt|BEGIN |grove-package|1c810765/);
      const data=JSON.parse(text);
      assert(Number.isSafeInteger(data.checkedAt));
      return Object.fromEntries(data.checks.map((c:{id:string;state:string})=>[c.id,c.state]));
    }
    const result=run({},0);
    assert.equal(result.scope,'warn');
    assert.equal(result.tls,'pass');
    assert.equal(run({key:cert},1).tls,'fail');
    assert.equal(run({moves:true},1).config,'fail');
    assert.equal(run({protocol:1},1).config,'fail');
  });
