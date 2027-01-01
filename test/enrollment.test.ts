import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough, Readable } from 'node:stream';
import { connect, type ConnectionOptions } from 'node:tls';
import { test, type TestContext } from 'node:test';
import { Machines } from '../src/machines.ts';
import { Fleet } from '../src/collector.ts';
import { Store } from '../src/store.ts';
import { parseConfig } from '../src/config.ts';
import { StorageAgent } from '../src/agent.ts';
import { parseAgent } from '../src/agent-storage.ts';
import { windowsConfig, windowsServer } from '../src/agent-windows.ts';
import { enrollments } from '../src/enrollment.ts';
import { telemetryHandler, emptyMetrics } from '../src/agent-inventory.ts';

const node = 'alpha', machine = 'machine-1', url = 'http://192.0.2.10:13305';
const endpoint = 'https://127.0.0.1:9443';
function folder(t: TestContext) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'grove-pair-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function credentials(dir: string, id: string, days = '2') {
  const cert = join(dir, id + '.crt'), key = join(dir, id + '.key');
  execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
    '-days',days,'-keyout',key,'-out',cert,'-subj','/CN=' + id,'-addext','subjectAltName=IP:127.0.0.1',
    '-addext','basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
  return { cert, key };
}
function agent(t: TestContext) {
  const root = folder(t);
  mkdirSync(join(root, 'models--team--example'));
  const config = parseAgent({ node, volume: 'pool', view: root, shared: root, scope: 'container', models: [] });
  const denied = async () => assert.fail('No workload checks');
  return { config, denied, server: new StorageAgent(config, denied, {}, machine) };
}

test('explicit identity is inventory-only, legacy inventory is unchanged', async t => {
  const { config, denied, server } = agent(t);
  const input = { node, action: 'inventory' };
  const old = await new StorageAgent(config, denied).handle(input);
  for (const key of ['machine','protocol','version','inventoryOnly']) assert(!Object.hasOwn(old,key));
  const result = await server.handle(input);
  assert.equal(result.machine, machine);
  assert.equal(result.version, JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version);
  assert.equal(result.protocol, 1);
  assert.equal(result.inventoryOnly, true);
  for (const action of ['read','plan','prepare','progress','commit','sample']) {
    await assert.rejects(server.handle({ node, action }));
  }
  assert.throws(() => new StorageAgent(config, denied, { moves: true }, machine));
  assert.throws(() => new StorageAgent(config, denied, { reads: true }, machine));
  assert.throws(() => new StorageAgent(config, denied, {}, '../bad'));
  assert.throws(() => new StorageAgent({ ...config, models: [{} as never] }, denied, {}, machine));
});

test('enrollment accepts only fixed operator-provisioned destinations and hides TLS files', t => {
  const tls = credentials(folder(t),'client');
  const raw = { node, url, machine, endpoint, ...tls, ca: tls.cert };
  assert.deepEqual(enrollments([]), []);
  const [candidate] = enrollments([raw]);
  assert.deepEqual(Object.keys(candidate!).sort(), ['machine','node','tls','url','verify']);
  for (const bad of [null, {}, [null], [raw,raw], ...[
    { endpoint: 'http://localhost' }, { endpoint: endpoint + '/path' }, { endpoint: endpoint + '?x' },
    { endpoint: 'https://user@localhost' }, { machine: '' }, { machine: null }, { node: 'invalid id' },
    { url: url + '/' }, { cert: '/missing/private-file' }, { key: '' }, { reads: false }, { repositories: [] },
  ].map(patch => [{ ...raw, ...patch }])]) {
    assert.throws(() => enrollments(bad), e => e instanceof Error && !/private-file|https?:|grove-pair/.test(e.message));
  }
});

test('local trust metadata uses the earliest configured CA expiry even when the agent is unavailable', async t => {
  const dir = folder(t), client = credentials(dir,'client'), a = credentials(dir,'first'), b = credentials(dir,'second','1');
  const bundle = join(dir,'bundle.pem');
  writeFileSync(bundle,Buffer.concat([readFileSync(a.cert),readFileSync(b.cert)]));
  const candidate = enrollments([{ node, url, machine, endpoint, ...client, ca: bundle }])[0]!;
  assert.equal(candidate.tls?.caExpires,new X509Certificate(readFileSync(b.cert)).validToDate.getTime());
  assert(Object.isFrozen(candidate.tls));
  t.mock.method(https,'request', () => { throw Error('private-file'); });
  assert.deepEqual(await candidate.verify(), { ok: false, reason: 'Agent unavailable' });
  assert.deepEqual(Object.keys(candidate.tls!).sort(), ['caExpires','clientExpires','clientFingerprint']);
});

test('verification binds the TLS leaf to the inventory and ignores caller overrides', async t => {
  const { server } = agent(t);
  const original = await server.handle({ node, action: 'inventory' });
  const dir = folder(t), tls = credentials(dir,'client'), peer = credentials(dir,'peer');
  const leaf = new X509Certificate(readFileSync(peer.cert));
  const raw = { node, machine, url, endpoint, ...tls, ca: peer.cert };
  const candidate = enrollments([raw])[0]!;
  raw.endpoint = 'https://other.invalid';
  let response = JSON.stringify(original), authorized = true, statusCode = 200, failure = '';
  const requests: unknown[] = [];
  t.mock.method(https, 'request', (dest: URL, options: https.RequestOptions, done: (res: Readable) => void) => {
    const req = Object.assign(new EventEmitter(), { end(body: string) {
      requests.push([dest.href, options.method, options.rejectUnauthorized, options.agent, JSON.parse(body)]);
      if (failure) return req.emit('error', Object.assign(Error('private-file'), { code: failure }));
      done(Object.assign(Readable.from([Buffer.from(response)]), {
        statusCode, socket: { authorized, getPeerX509Certificate: () => leaf },
      }));
    } });
    return req;
  });
  const client = new X509Certificate(readFileSync(tls.cert));
  const metadata = { clientExpires: client.validToDate.getTime(), caExpires: leaf.validToDate.getTime(),
    clientFingerprint: createHash('sha256').update(client.raw).digest('hex') };
  assert.deepEqual(candidate.tls, metadata);
  const verify = candidate.verify;
  const result = await Reflect.apply(verify, null, [{ action: 'prepare', endpoint: raw.endpoint }]);
  assert.deepEqual(requests, [[endpoint + '/v1/storage','POST',true,false,{ node, action: 'inventory' }]]);
  assert.deepEqual(result, { ...metadata, ok: true, fingerprint: createHash('sha256').update(leaf.raw).digest('hex'),
    version: original.version, expires: leaf.validToDate.getTime(), at: original.at, scope: 'container', volume: 'pool', count: 1 });
  const refused = async (reason: RegExp) => {
    const r = await verify();
    assert(!r.ok);
    assert.match(r.reason, reason);
    assert.doesNotMatch(JSON.stringify(r), /private-file|https?:|example|other-node|grove-pair/);
  };
  const cases: [object, RegExp][] = [
    [{ node: 'other-node' }, /node/], [{ machine: undefined }, /Legacy/], [{ machine: 'other-node' }, /machine/],
    [{ protocol: '1' }, /protocol/], [{ protocol: 2 }, /protocol/], [{ version: 'private-file' }, /version/],
    [{ inventoryOnly: undefined }, /permissions/], [{ moves: true }, /permissions/], [{ moves: 0 }, /permissions/],
    [{ reads: true }, /permissions/], [{ reads: undefined }, /permissions/], [{ models: [{}] }, /permissions/],
    [{ truncated: true }, /truncated/], [{ at: Date.now() - 301000 }, /Stale/], [{ at: Date.now() + 60000 }, /ahead/],
    [{ grants: { moves: true } }, /permissions/], [{ repositories: ['team/example'] }, /permissions/],
    [{ entries: [{}] }, /Invalid/], [{ shared: null }, /Incomplete/], [{ memory: null }, /Invalid/],
  ];
  for (const [patch, reason] of cases) {
    response = JSON.stringify({ ...original, ...patch });
    await refused(reason);
  }
  response = JSON.stringify({ ...original, platform: 'win32', memory: { scope: 'host', total: 999 },
    extra: 'private-file', local: null, kind: 'direct' });
  const windows = await verify();
  assert(windows.ok && windows.scope === 'host');
  assert.doesNotMatch(JSON.stringify(windows), /private-file|total|memory/);
  response = JSON.stringify({ ...original, memory:{scope:'host',total:4096,free:2048} });
  const host = await verify();
  assert(host.ok && host.memoryTotal === 4096);
  response = 'private-file';
  await refused(/Invalid/);
  response = 'x'.repeat(512001);
  await refused(/large/);
  response = JSON.stringify(original);
  authorized = false;
  await refused(/TLS/);
  authorized = true;
  statusCode = 302;
  await refused(/refused/);
  failure = 'CERT_HAS_EXPIRED';
  await refused(/expired/);
  failure = 'ERR_TLS_CERT_ALTNAME_INVALID';
  await refused(/name mismatch/);
  failure = 'ABORT_ERR';
  await refused(/timed out/);
  failure = 'ECONNREFUSED';
  await refused(/unavailable/);
  assert.deepEqual(candidate.tls, metadata);
});

test('in-memory mTLS inventory uses a real client certificate and rejects an untrusted leaf', async t => {
  const { server } = agent(t);
  const dir = folder(t), client = credentials(dir,'client'), peer = credentials(dir,'peer');
  const requests: unknown[] = [];
  const app = https.createServer({ cert: readFileSync(peer.cert), key: readFileSync(peer.key),
    ca: readFileSync(client.cert), requestCert: true, rejectUnauthorized: true }, async (req,res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push([req.method,req.url,input]);
    res.end(JSON.stringify(await server.handle(input)));
  });
  // Real TLS and HTTP on two paired streams. No socket is bound or dialled.
  t.after(() => app.closeAllConnections());
  t.mock.method(https.Agent.prototype, 'createConnection', (options: ConnectionOptions) => {
    const incoming = new PassThrough(), outgoing = new PassThrough();
    const left = Duplex.from({ readable: incoming, writable: outgoing });
    const right = Duplex.from({ readable: outgoing, writable: incoming });
    app.emit('connection', right);
    return connect({ ...options, socket: left });
  });
  const entry = { node, url, machine, endpoint, ...client, ca: peer.cert };
  const result = await enrollments([entry])[0]!.verify();
  assert(result.ok, JSON.stringify(result));
  assert.equal(result.fingerprint, createHash('sha256').update(new X509Certificate(readFileSync(peer.cert)).raw).digest('hex'));
  assert.equal((await enrollments([{ ...entry, ca: client.cert }])[0]!.verify()).ok, false);
  const wrongName = { ...entry, endpoint: 'https://other.invalid:9443' };
  const mismatch = await enrollments([wrongName])[0]!.verify();
  assert(!mismatch.ok && /name mismatch/.test(mismatch.reason));
  const stranger = credentials(dir, 'stranger');
  assert.equal((await enrollments([{ ...entry, ...stranger }])[0]!.verify()).ok, false);
  assert.deepEqual(requests, [['POST','/v1/storage',{ action: 'inventory', node }]]);
});

test('machine-only mTLS binds the provisioned UUID and rejects extra rights, invalid metrics and stale results',async t=>{
  const dir=folder(t), client=credentials(dir,'client'), peer=credentials(dir,'peer');
  const agentId='1c810765-85d5-45a8-8462-d1dced91b45a';
  const entry={machine,agentId,endpoint,...client,ca:peer.cert};
  const candidate=enrollments([entry])[0]!;
  assert.equal(candidate.node,'@machine');
  assert.equal(candidate.url,'');
  for(const patch of [{agentId:'bad'},{endpoint:'http://localhost'},{node},{url},{moves:true}])
    assert.throws(()=>enrollments([{...entry,...patch}]));
  assert.throws(()=>enrollments([entry,{...entry,machine:'other',endpoint:'https://other.invalid'}]));
  assert.throws(()=>enrollments([entry,{...entry,machine:'other',agentId:'2'+agentId.slice(1)}]));
  const handle=telemetryHandler({protocol:2,machine,agentId,scope:'vm'},async()=> '');
  let patch:Record<string,unknown>={};
  const app=https.createServer({cert:readFileSync(peer.cert),key:readFileSync(peer.key),
    ca:readFileSync(client.cert),requestCert:true,rejectUnauthorized:true},async(req,res)=>{
    let body='';
    for await(const part of req) body+=part;
    assert.equal(req.url,'/v1/storage');
    assert.deepEqual(JSON.parse(body),{machine,action:'telemetry'});
    res.end(JSON.stringify({...await handle(JSON.parse(body)),...patch}));
  });
  t.after(()=>app.closeAllConnections());
  t.mock.method(https.Agent.prototype,'createConnection',(options:ConnectionOptions)=>{
    const incoming=new PassThrough(),outgoing=new PassThrough();
    app.emit('connection',Duplex.from({readable:outgoing,writable:incoming}));
    return connect({...options,socket:Duplex.from({readable:incoming,writable:outgoing})});
  });
  const result=await candidate.verify();
  assert(result.ok && result.agentId===agentId && result.protocol===2);
  assert.deepEqual(result.metrics,emptyMetrics());
  assert.doesNotMatch(JSON.stringify(result),/grove-pair|https:|\.key/);
  const store=new Store(':memory:');
  t.after(()=>store.close());
  const registry=new Machines(new Fleet(parseConfig({servers:[]}),store),[],[candidate]);
  const request=(action:string,revision:number,data:Record<string,unknown>={})=>
    registry.request({action,revision,id:machine,node:candidate.node,...data},'session','admin');
  await request('add',0,{name:'Guest',kind:'vm',os:'Linux',links:[]});
  const diagnostic=await registry.request({action:'diagnose',id:machine,revision:1},'session','admin');
  assert('checks' in diagnostic && diagnostic.checks.some(c=>c.id==='tls' && c.state==='pass'));
  assert.equal(store.setting('machineLatest:'+machine),null);
  const check=await request('verify',1);
  assert('ticket' in check);
  const pin=(file:string)=>new X509Certificate(readFileSync(file)).fingerprint256;
  const paired=await request('confirm',1,{ticket:check.ticket,inventoryOnly:true,
    fingerprint:pin(peer.cert),clientFingerprint:pin(client.cert)});
  assert('rows' in paired && paired.rows[0]?.pair?.agentId===agentId);
  patch={metrics:{...emptyMetrics(),cpu:28},at:Date.now()+1000};
  await registry.poll();
  const data=await request('telemetry',2);
  assert('samples' in data && data.samples.at(-1)?.cpu===28);
  assert.equal(store.setting('servers'),null);
  patch={target:'win32-x64',networkConfigured:false};
  const windows=await candidate.verify();
  assert(windows.ok && windows.target==='win32-x64' && windows.networkConfigured===false);
  await assert.rejects(request('inspect',2),/platform/);
  const validWindows=patch;
  for(patch of [{target:'linux-x64'},{target:'win32-x64'},{...validWindows,scope:'container'},
    {...validWindows,networkConfigured:'false'},{...validWindows,metrics:{...emptyMetrics(),rx:1}},
    {...validWindows,metrics:{...emptyMetrics(),read:1}},{...validWindows,extra:true},{agentId:'unknown'},{machine:'wrong'},{protocol:1},{reads:true},{moves:true},{grants:{}},
    {models:['other']},{at:Date.now()-91000},{at:Date.now()+60000},{metrics:{...emptyMetrics(),cpu:101}},
    {metrics:{...emptyMetrics(),gpuUsed:20,gpuTotal:10}},{metrics:{...emptyMetrics(),internal:'path'}},
    {scope:'container',metrics:{...emptyMetrics(),read:1}},{metrics:{}}]) {
    assert.equal((await candidate.verify()).ok,false,JSON.stringify(patch));
  }
});

test('Windows listener and console interoperate over in-memory mutual TLS with no network or disk sensors',async t=>{
  const dir=folder(t),client=credentials(dir,'client'),peer=credentials(dir,'peer'),other=credentials(dir,'other');
  const agentId='1c810765-85d5-45a8-8462-d1dced91b45a';
  const config=windowsConfig({protocol:2,machine,agentId,scope:'host',volume:'D',bind:'127.0.0.1',port:9443,
    ca:'C:\\Test\\ca.pem',cert:'C:\\Test\\server.pem',key:'C:\\Test\\key.pem'});
  let samples=0;
  const app=windowsServer(config,{ca:readFileSync(client.cert),cert:readFileSync(peer.cert),key:readFileSync(peer.key)},
    async()=>({time:30000*++samples,cpu:{busy:5*samples,total:20*samples,cores:2},ramTotal:1024,free:256,
      disk:{total:8192,free:1024},network:null}));
  t.after(()=>app.closeAllConnections());
  t.mock.method(https.Agent.prototype,'createConnection',(options:ConnectionOptions)=>{
    const incoming=new PassThrough(),outgoing=new PassThrough();
    app.emit('connection',Duplex.from({readable:outgoing,writable:incoming}));
    return connect({...options,socket:Duplex.from({readable:incoming,writable:outgoing})});
  });
  const entry={machine,agentId,endpoint,...client,ca:peer.cert};
  const candidate=enrollments([entry])[0]!;
  const first=await candidate.verify();
  assert(first.ok && first.target==='win32-x64' && first.metrics?.cpu===null && first.networkConfigured===false);
  const next=await candidate.verify();
  assert(next.ok && next.metrics?.cpu===25 && next.metrics?.diskUsed===7168 && next.scope==='host');
  assert.equal((await enrollments([{...entry,...other}])[0]!.verify()).ok,false);
  assert.equal(samples,2);
});
