import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { openSync, closeSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { connect, type ConnectionOptions } from 'node:tls';
import { test, type TestContext } from 'node:test';
import { nasFresh, nasProviders, nasRepoId } from '../src/nas-client.ts';
import { nasInventory, nasServer, parseNasConfig } from '../src/nas-companion.ts';

const root = { rootId:'hub', poolId:'pool-a', datasetId:'data', protocols:['NFS','SMB'], path:'/inventory/hub' };
const config = { applianceId:'nas-01', ca:'/tls/client.pem', key:'/tls/server.key', cert:'/tls/server.pem', roots:[root] };
const repo = 'models--Team--Example', revision = 'a'.repeat(40);
function folder(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'grove-nas-')));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return dir;
}

test('configuration accepts only explicit, unambiguous roots and protocol labels', () => {
  assert.equal(parseNasConfig(config).port, 9444);
  for (const roots of [[], [root, root], [{ ...root, path:'/inventory/other' }], [{ ...root, rootId:'..', path:'/inventory/..' }],
    [{ ...root, protocols:['SMB','SMB'] }], [{ ...root, protocols:['HTTP'] }], [{ ...root, write:true }],
    [root, { ...root, rootId:'b', path:'/inventory/b', poolId:'different' }]]) {
    assert.throws(() => parseNasConfig({ ...config, roots }));
  }
  assert.throws(() => parseNasConfig({ ...config, cert:'/tls/../key' }));
  assert.throws(() => nasProviders({}));
  assert.deepEqual(nasProviders(undefined), []);
});

const linux = { skip:process.platform !== 'linux' };
function fixture(t:TestContext) {
  const dir = folder(t), hub = join(dir,'hub'), table = join(dir,'mounts');
  mkdirSync(hub);
  const fd = openSync(dir,'r');
  const id = /^mnt_id:\s*(\d+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd,'utf8'))![1];
  closeSync(fd);
  function mount(options='ro', number=id) {
    writeFileSync(table,number + ' 1 0:1 / /inventory/hub ' + options + ' - tmpfs tmpfs rw\n');
  }
  mount();
  const open = fs.open;
  t.mock.method(fs,'open',(path:string, flags:number) =>
    open(path === '/proc/self/mountinfo' ? table : path === '/inventory' ? dir : path,flags));
  return { dir,hub,mount };
}

test('mount identity and read-only flags are required independently for each root', linux, async t => {
  const { hub,mount } = fixture(t);
  mkdirSync(join(hub,repo,'snapshots',revision),{ recursive:true });
  writeFileSync(join(hub,repo,'snapshots',revision,'private.gguf'),'sensitive');
  const cfg = parseNasConfig({ ...config,roots:[root,{ ...root,rootId:'other',path:'/inventory/other' }] });
  const result = await nasInventory(cfg);
  assert.deepEqual(result.pools,[{ poolId:'pool-a',total:null,free:null }]);
  assert.equal(result.partial,true);
  assert.equal(result.roots[1]?.error,'unsafe');
  const first = result.roots[0]!;
  assert.equal(first.partial,false);
  assert(first.total && first.total > 0);
  assert.deepEqual(first.repositories,[{ repoId:createHash('sha256').update(repo).digest('hex'),revision }]);
  assert.notEqual(nasRepoId(repo),nasRepoId(repo.toLowerCase()));
  assert.doesNotMatch(JSON.stringify(result),/models--|sensitive|private|inventory|\/proc/);
  mount('rw');
  assert.equal((await nasInventory(cfg)).roots[0]?.error,'unsafe');
  mount('ro','999999999');
  assert.equal((await nasInventory(cfg)).roots[0]?.error,'unsafe');
});

test('metadata stays bounded and ambiguous revisions and links never imply a resolved snapshot', linux, async t => {
  const { dir,hub } = fixture(t);
  const cfg = parseNasConfig(config), snapshots = join(hub,repo,'snapshots');
  mkdirSync(join(snapshots,revision),{ recursive:true });
  mkdirSync(join(snapshots,'b'.repeat(40)));
  symlinkSync(dir,join(hub,'models--escape'));
  symlinkSync(dir,join(snapshots,'c'.repeat(40)));
  const result = (await nasInventory(cfg)).roots[0]!;
  assert.equal(result.skippedLinks,2);
  assert.equal(result.error,'incomplete');
  assert.deepEqual(result.repositories,[{ repoId:nasRepoId(repo),revision:null }]);
  for (let i=0;i<65;i++) mkdirSync(join(snapshots,i.toString(16).padStart(40,'0')));
  assert.equal((await nasInventory(cfg)).roots[0]?.error,'limit');
  rmSync(hub,{ recursive:true });
  assert.equal((await nasInventory(cfg)).roots[0]?.error,'unavailable');
  symlinkSync(dir,hub);
  assert.equal((await nasInventory(cfg)).roots[0]?.error,'unsafe');
});
function credentials(dir: string, id: string, days = '2') {
  const cert = join(dir, id + '.crt'), key = join(dir, id + '.key');
  execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
    '-days',days,'-keyout',key,'-out',cert,'-subj','/CN=' + id,'-addext','subjectAltName=IP:127.0.0.1',
    '-addext','basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
  return { cert, key };
}

function transport(t:TestContext) {
  const dir = folder(t), peer = credentials(dir,'server'), client = credentials(dir,'console');
  const entry = { ...client, ca:peer.cert, applianceId:config.applianceId, endpoint:'https://127.0.0.1:9444' };
  const app = nasServer(parseNasConfig(config),{
    ca:readFileSync(client.cert), cert:readFileSync(peer.cert), key:readFileSync(peer.key)
  });
  t.after(() => app.closeAllConnections());
  t.mock.method(https.Agent.prototype,'createConnection',(options:ConnectionOptions) => {
    const incoming = new PassThrough(), outgoing = new PassThrough();
    const left = Duplex.from({ readable:incoming,writable:outgoing });
    app.emit('connection',Duplex.from({ readable:outgoing,writable:incoming }));
    return connect({ ...options,socket:left });
  });
  return { app, entry, client, dir };
}

test('paired streams authenticate both sides and only accept a fixed inventory endpoint', linux, async t => {
  fixture(t);
  const { app,entry,client,dir } = transport(t);
  const requests:unknown[] = [];
  app.on('request',req => requests.push([req.method,req.url]));
  const provider = nasProviders([entry])[0]!;
  assert.equal(JSON.stringify(provider),'{"applianceId":"nas-01"}');
  const data = await provider.fetch();
  assert.equal(data.partial,false);
  assert(nasFresh(data));
  assert(nasFresh(data,data.at+300000));
  assert(!nasFresh(data,data.at+300001));
  assert(!nasFresh(data,data.at-30001));
  for (const change of [{ ca:client.cert }, { endpoint:'https://other.invalid' }, credentials(dir,'other')]) {
    await assert.rejects(nasProviders([{ ...entry,...change }])[0]!.fetch(),/^Error: NAS inventory unavailable or invalid$/);
  }
  assert.deepEqual(requests,[['GET','/v1/inventory']]);
  for (const endpoint of ['http://example.org','https://user@example.org','https://example.org/other','https://example.org?x']) {
    assert.throws(() => nasProviders([{ ...entry,endpoint }]));
  }
  assert.throws(() => nasProviders([entry,{ ...entry,applianceId:'other' }]));
  assert.throws(() => nasProviders([entry,{ ...entry,endpoint:'https://other.invalid' }]));
});

test('client rejects misleading, oversize and unexpected reports without disclosing details', async t => {
  const { app,entry } = transport(t);
  const { path,...labels } = root;
  const item = { ...labels,total:100,free:50,skippedLinks:0,partial:false,error:null,repositories:[] };
  const data = { applianceId:entry.applianceId,protocol:1,version:'0.12.0',at:1,partial:false,
    pools:[{ poolId:root.poolId,total:null,free:null }],roots:[item] };
  let body = JSON.stringify(data), status = 200;
  app.removeAllListeners('request');
  app.on('request',(_,res) => res.writeHead(status,{ 'content-type':'application/json' }).end(body));
  const provider = nasProviders([entry])[0]!;
  assert(!nasFresh(await provider.fetch()));
  for (const change of [{ applianceId:'other' }, { protocol:2 }, { partial:true }, { roots:[item,item] },
    { pools:[{ poolId:root.poolId,total:100,free:50 }] },{ roots:[{ ...item,path }] },
    { roots:[{ ...item,skippedLinks:1 }] }, { roots:[{ ...item,free:110 }] },
    { roots:[{ ...item,repositories:[{ repoId:repo,revision }] }] }]) {
    body = JSON.stringify({ ...data,...change });
    await assert.rejects(provider.fetch(),/^Error: NAS inventory unavailable or invalid$/);
  }
  body = ' '.repeat(512001)+JSON.stringify(data);
  await assert.rejects(provider.fetch());
  body = JSON.stringify(data);
  status = 302;
  await assert.rejects(provider.fetch());
});

test('snapshot directory symlinks are skipped and never disclose target metadata', linux, async t => {
  const { dir,hub } = fixture(t);
  mkdirSync(join(hub,repo));
  mkdirSync(join(dir,revision));
  symlinkSync(dir,join(hub,repo,'snapshots'));
  const result = await nasInventory(parseNasConfig(config));
  assert.equal(result.roots[0]?.skippedLinks,1);
  assert.equal(result.roots[0]?.error,'incomplete');
  assert.equal(result.roots[0]?.repositories[0]?.revision,null);
});

test('server refuses parameters, request bodies and mutation methods before scanning', async t => {
  const { entry } = transport(t);
  const open = t.mock.method(fs,'open',() => { throw Error('unexpected scan'); });
  for (const [method,path,body] of [['GET','/v1/inventory?root=hub',''],['POST','/v1/inventory',''],
    ['GET','/v1/inventory','x'],['GET','/other','']] as const) {
    const status = await new Promise<number|undefined>((resolve,reject) => {
      const req = https.request(entry.endpoint + path,{ agent:false,method,ca:readFileSync(entry.ca),
        cert:readFileSync(entry.cert),key:readFileSync(entry.key),headers:{ 'Content-Length':body.length } }, res => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error',reject);
      req.end(body);
    });
    assert.equal(status,404);
  }
  assert.equal(open.mock.callCount(),0);
});

test('console reads opt-in status from the Companion over mutual TLS independently of inventory',linux,async t=>{
  fixture(t);
  const dir=folder(t), server=credentials(dir,'host'), client=credentials(dir,'observer');
  const cfg=parseNasConfig(config);
  const { asStatus,emptyObservation }=await import('../src/companion-status.ts');
  const obs=emptyObservation();
  obs.system={version:'25.10',hostname:'orchard',cores:8};
  const status=asStatus(cfg,'Orchard','hub',obs);
  const app=nasServer(cfg,{ca:readFileSync(client.cert),cert:readFileSync(server.cert),key:readFileSync(server.key)},
    {selected:()=>cfg,status:async()=>status});
  const calls:string[]=[];
  app.on('request',req=>calls.push(req.url!));
  await new Promise<void>(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(()=>{app.closeAllConnections();app.close();});
  const addr=app.address();
  assert(addr && typeof addr==='object');
  const base={applianceId:cfg.applianceId,endpoint:'https://127.0.0.1:'+addr.port,ca:server.cert,...client};
  assert.equal(nasProviders([base])[0]?.status,undefined);
  const provider=nasProviders([{...base,telemetry:true,portal:'https://nas.example.org:9445'}])[0]!;
  assert.equal(provider.portal,'https://nas.example.org:9445');
  assert.deepEqual(await provider.status!(),status);
  assert.deepEqual(calls,['/v1/status']);
  assert.equal((await provider.fetch()).roots[0]?.rootId,'hub');
  assert.deepEqual(calls,['/v1/status','/v1/inventory']);
  for (const portal of [base.endpoint,'http://nas.example.org','https://nas.example.org/path']) {
    assert.throws(()=>nasProviders([{...base,telemetry:true,portal}]));
  }
  assert.throws(()=>nasProviders([{...base,telemetry:'false'}]));
  await assert.rejects(nasProviders([{...base,telemetry:true,applianceId:'other'}])[0]!.status!(),/unavailable/);
});
