import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import https from 'node:https';
import { Duplex, PassThrough } from 'node:stream';
import { connect, type ConnectionOptions } from 'node:tls';
import { parseNasConfig, nasServer, type Config, type NasReport } from '../src/nas-companion.ts';
import { companion } from '../src/companion-portal.ts';
import { emptyObservation, observe, asStatus } from '../src/companion-status.ts';

const portal = { bind:'0.0.0.0',port:9445,origin:'https://127.0.0.1:9445',ca:'/tls/admin.pem',
  cert:'/tls/web.pem',key:'/tls/web.key',state:'/state',initial:['hub'] };
const roots = ['hub','nested'].map(rootId => ({ rootId,poolId:'pool-a',datasetId:'cache',protocols:['NFS'],
  path:'/inventory/'+rootId,dataset:'tank/models',source:'/mnt/tank/models/cache/'+rootId }));
const api = { endpoint:'wss://nas.example.org/api/current',secret:'/secrets/api-key' };
const raw = { applianceId:'nas-01',ca:'/tls/console.pem',cert:'/tls/nas.pem',key:'/tls/nas.key',portal,roots };
const linux = { skip:process.platform !== 'linux' };
const input = { name:'Orchard',roots:['hub','nested'],primary:'nested' };

test('extension requires separate listeners, fixed TLS endpoint and exact nested roots', () => {
  for (const change of [{ ca:raw.ca },{ port:9444 },{ state:'/inventory/hub' },{ initial:['other'] },
    { origin:'http://example.org' },{ origin:'https://user@example.org' }]) {
    assert.throws(() => parseNasConfig({ ...raw,portal:{ ...portal,...change } }));
  }
  for (const source of ['/mnt/tank/models/../other','/mnt/tank/other','/mnt/tank/models//hub']) {
    assert.throws(() => parseNasConfig({ ...raw,roots:[{ ...roots[0],source }] }));
  }
  for (const endpoint of ['ws://nas.example.org/api/current','wss://user@nas.example.org/api/current','wss://nas.example.org/other']) {
    assert.throws(() => parseNasConfig({ ...raw,truenas:{ ...api,endpoint } }));
  }
  assert.deepEqual(parseNasConfig({ ...raw,truenas:api }).truenas,api);
});

function lab(t:TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(),'grove-portal-')));
  chmodSync(dir,0o700);
  t.after(() => rmSync(dir,{ recursive:true,force:true }));
  const config = parseNasConfig(raw);
  config.portal!.state = dir;
  const obs = emptyObservation();
  obs.shares.set('/mnt/tank/models',{ protocols:['NFS','SMB'],locked:false });
  obs.shares.set('/mnt/tank/archive',{ protocols:['SMB'],locked:false });
  const control = { identity:'1',partial:false,scans:0 };
  const inventory = async (cfg:Config, ids?:Map<string,string>):Promise<NasReport> => ({
    protocol:1,version:'0.13.0',at:Date.now(),applianceId:cfg.applianceId,partial:control.partial,pools:[],
    roots:cfg.roots.map(({ rootId,poolId,datasetId,protocols }) => {
      control.scans++;
      ids?.set(rootId,control.identity+rootId);
      return { rootId,poolId,datasetId,protocols,total:10,free:5,partial:control.partial,
        error:control.partial?'incomplete':null,skippedLinks:0,repositories:[{ repoId:'a'.repeat(64),revision:null }] };
    })
  });
  const start = () => companion(config,async () => obs,inventory);
  return { dir,config,obs,control,start };
}

test('discovery groups protocols without granting access, preview binds identity and apply survives restart',linux,async t => {
  const { start,obs,control,dir } = lab(t);
  const c = await start();
  const view = await c.view();
  assert.deepEqual(view.roots,['hub']);
  assert.deepEqual(view.shares[1]?.protocols,['NFS','SMB']);
  assert.equal(view.shares[2]?.issue,'Unmounted');
  const preview = async () => {
    const plan = await c.change('/api/preview',input,'client');
    assert('token' in plan);
    return { token:plan.token };
  };
  const apply = (body:unknown,client='client') => c.change('/api/apply',body,client);
  for (const change of [{ primary:'other' },{ roots:['nested','archive'] },{ name:'bad\n' },{ name:'a'.repeat(65) },{ path:'other' }]) {
    await assert.rejects(c.change('/api/preview',{ ...input,...change },'client'));
  }
  await assert.rejects(apply(await preview(),'other'));
  const plan = await preview();
  control.identity = '2';
  await assert.rejects(apply(plan));
  obs.datasets = [{ id:'tank/models',locked:true }];
  await assert.rejects(preview());
  obs.datasets = [{ id:'tank',locked:true }];
  await assert.rejects(preview());
  obs.datasets = [];
  control.partial = true;
  await assert.rejects(preview());
  control.partial = false;
  assert.equal((await c.status()).primary,'hub');
  const accepted = await preview();
  await apply(accepted);
  await assert.rejects(apply(accepted));
  const next = await start();
  assert.deepEqual(next.selected().roots.map(r => r.rootId),['nested','hub']);
  assert.equal((await next.status()).name,'Orchard');
  const file = join(dir,'selection.json');
  assert.doesNotMatch(readFileSync(file,'utf8'),/mnt|inventory|csrf|token|key.pem/);
  writeFileSync(file,'x'.repeat(4097));
  await assert.rejects(start());
});

test('TrueNAS JSON-RPC keeps partial evidence and returns only selected labels and host metrics',async t => {
  const calls:string[] = [];
  let login = true, narrow = false, access = false, missing = false;
  const datasetFilters:unknown[] = [];
  class Socket {
    onopen?:()=>void;
    onmessage?:(event:{ data:string })=>void;
    constructor(endpoint:string) {
      assert.equal(endpoint,api.endpoint);
      queueMicrotask(() => this.onopen?.());
    }
    close() {}
    send(text:string) {
      const { id,method,params } = JSON.parse(text);
      calls.push(method);
      const results:Record<string,unknown> = {
        'auth.login_with_api_key':login,'system.info':{ hostname:'store',version:'25.10',uptime_seconds:60,cores:4,serial:'private' },
        'network.configuration.config':{ hostname:'fallback' },'system.version':'25.10.1',
        'sharing.nfs.query':[{ path:'/mnt/tank/models' }],'sharing.smb.query':[{ path:'/mnt/tank/models' }],
        'pool.query':[{ name:'tank',size:200,free:100,status:'ONLINE' },{ name:'other',size:500 }],
        'core.subscribe':'sub'
      };
      const emit = (obj:object) => queueMicrotask(() => this.onmessage?.({ data:JSON.stringify({ jsonrpc:'2.0',...obj }) }));
      if (method === 'pool.dataset.query') {
        assert.deepEqual(params[1].extra,{ flat:true,retrieve_children:false });
        datasetFilters.push(params[0]);
        // TrueNAS returns only pool roots without an explicit filter in non-recursive mode.
        const ids:string[] = params[0][0]?.[2] ?? ['tank'];
        results[method] = ids.filter(name => !missing || name !== 'tank/models/cache').map(name => ({
          id:name,locked:name === 'tank/models',used:{ parsed:123 },available:{ parsed:456 },quota:{ rawvalue:'0' }
        }));
      }
      if ((method === 'pool.dataset.query' && !access) || (method === 'system.info' && narrow)) emit({ id,error:{ message:'private' } });
      else emit({ id,result:results[method] });
      if (method === 'core.subscribe') {
        assert.deepEqual(params,['reporting.realtime']);
        emit({ method:'collection_update',params:{ collection:'reporting.realtime',fields:{
          zfs:{ demand_data_hit_percentage:91 },interfaces:{ eth0:{ received_bytes_rate:10,sent_bytes_rate:2 },
          br0:{ received_bytes_rate:10,sent_bytes_rate:2 } },cpu:{ cpu:{ usage:17 } },memory:{ physical_memory_total:300,arc_size:120 },disks:{ read_ops:0,write_bytes:-1 }
        } } });
      }
    }
  }
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  globalThis.WebSocket = Socket as unknown as typeof WebSocket;
  const result = await observe(api,'fixture',parseNasConfig(raw).roots);
  assert.deepEqual(result.shares.get('/mnt/tank/models')?.protocols,['NFS','SMB']);
  assert.equal(result.permissions.datasets,false);
  const status = asStatus(parseNasConfig(raw),'Garden','hub',result);
  assert.equal(status.metrics?.cpu,17);
  assert.equal(status.metrics?.readOps,0);
  assert.equal(status.metrics?.write,null);
  assert.equal(status.metrics?.ramTotal,300);
  assert.equal(status.uptime,60);
  assert.deepEqual(status.pools,[{ poolId:'pool-a',total:200,free:100,health:'online' }]);
  assert.deepEqual(status.datasets,[{ poolId:'pool-a',datasetId:'cache',used:null,available:null,quota:null }]);
  assert.doesNotMatch(JSON.stringify(status),/tank|other|private|fixture/);
  assert.equal(status.metrics?.hit,91);
  assert.equal(status.metrics?.rx,null);
  narrow = true;
  const limited = await observe({ ...api,interface:'eth0' },'fixture');
  assert.equal(limited.system.hostname,'fallback');
  assert.equal(limited.system.version,'25.10.1');
  assert.equal(limited.metrics?.rx,10);
  assert.equal(limited.metrics?.tx,2);
  access = true;
  datasetFilters.length = 0;
  const mapped = parseNasConfig({ ...raw,roots:roots.map(r => ({ ...r,dataset:'tank/models/cache' })) });
  const nested = await observe(api,'fixture',mapped.roots);
  const dataset = asStatus(mapped,'Garden','hub',nested).datasets[0]!;
  assert.equal(dataset.used,123);
  assert.equal(dataset.available,456);
  assert.equal(dataset.quota,null);
  assert.equal(nested.permissions.datasets,true);
  assert.equal(nested.datasets.find(d => d.id === 'tank/models')?.locked,true);
  assert.deepEqual(datasetFilters,[[['id','in',['tank/models/cache','tank/models','tank']]]]);
  missing = true;
  const partial = await observe(api,'fixture',mapped.roots);
  assert.equal(partial.permissions.datasets,false);
  assert.equal(asStatus(mapped,'Garden','hub',partial).datasets[0]?.used,null);
  datasetFilters.length = 0;
  const unmapped = mapped.roots.map(r => ({ ...r,dataset:undefined,source:undefined }));
  await observe(api,'fixture',unmapped);
  assert.deepEqual(datasetFilters,[]);
  login = false;
  calls.length = 0;
  assert.equal((await observe(api,'fixture')).permissions.login,false);
  assert.deepEqual(calls,['auth.login_with_api_key']);
});
function credentials(dir: string, id: string, days = '2') {
  const cert = join(dir, id + '.crt'), key = join(dir, id + '.key');
  execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
    '-days',days,'-keyout',key,'-out',cert,'-subj','/CN=' + id,'-addext','subjectAltName=IP:127.0.0.1',
    '-addext','basicConstraints=critical,CA:FALSE'], { stdio: 'ignore' });
  return { cert, key };
}

test('admin mTLS, CSRF and console status use separate channels over paired streams',linux,async t => {
  const { config,dir,start,control } = lab(t);
  const peer = credentials(dir,'server'), admin = credentials(dir,'admin'), client = credentials(dir,'console');
  config.ca = client.cert;
  Object.assign(config.portal!,peer,{ ca:admin.cert });
  const c = await start();
  const web = c.server(), consoleServer = nasServer(config,{
    ca:readFileSync(client.cert),cert:readFileSync(peer.cert),key:readFileSync(peer.key)
  },c);
  t.after(() => { web.closeAllConnections(); consoleServer.closeAllConnections(); });
  t.mock.method(https.Agent.prototype,'createConnection',(options:ConnectionOptions) => {
    const incoming = new PassThrough(), outgoing = new PassThrough();
    const left = Duplex.from({ readable:incoming,writable:outgoing });
    const target = Number(options.port) === 9445 ? web : consoleServer;
    target.emit('connection',Duplex.from({ readable:outgoing,writable:incoming }));
    return connect({ ...options,socket:left });
  });
  function request(path:string,identity=admin,port=9445,body='',csrf='',origin=portal.origin,headers:Record<string,string> = {}) {
    return new Promise<{ code:number; text:string }>((resolve,reject) => {
      const req = https.request('https://127.0.0.1:'+port+path,{ agent:false,method:body?'POST':'GET',
        ca:readFileSync(peer.cert),cert:readFileSync(identity.cert),key:readFileSync(identity.key),
        headers:{ origin,'content-type':'application/json','content-length':body.length,'x-csrf-token':csrf,...headers }
      },async res => {
        let text = '';
        for await (const chunk of res) text += chunk;
        resolve({ code:res.statusCode!,text });
      });
      req.on('error',reject);req.end(body);
    });
  }
  await assert.rejects(request('/',client));
  await assert.rejects(request('/v1/status',admin,9444));
  assert.equal((await request('/api/view',client,9444)).code,404);
  assert.equal((await request('/v1/status',client,9444)).code,200);
  assert.equal(control.scans,0);
  assert.match((await request('/')).text,/Model storage/);
  const { csrf } = JSON.parse((await request('/api/view')).text);
  const body = JSON.stringify(input);
  assert.equal((await request('/api/preview',admin,9445,body)).code,403);
  assert.equal((await request('/api/preview',admin,9445,body,csrf,'https://other.invalid')).code,403);
  const navigation = { 'sec-fetch-site':'cross-site','sec-fetch-mode':'navigate','sec-fetch-dest':'document' };
  const landing = (headers:Record<string,string>) => request('/',admin,9445,'','','https://console.example.org',headers);
  assert.equal((await landing(navigation)).code,200);
  assert.equal((await landing({ ...navigation,host:'127.0.0.1:9446' })).code,403);
  assert.equal((await landing({ ...navigation,'sec-fetch-dest':'iframe' })).code,403);
  assert.equal((await landing({ ...navigation,'sec-fetch-mode':'cors' })).code,403);
  assert.equal((await request('/api/view',admin,9445,'','',portal.origin,navigation)).code,403);
  assert.equal((await request('/api/preview',admin,9445,body,csrf,portal.origin,navigation)).code,403);
  await assert.rejects(request('/',client,9445,'','',portal.origin,navigation));
  const plan = await request('/api/preview',admin,9445,body,csrf);
  assert.equal(plan.code,200);
  const token = JSON.parse(plan.text).token;
  assert.equal((await request('/api/apply',admin,9445,JSON.stringify({ token }),csrf)).code,200);
  const status = JSON.parse((await request('/v1/status',client,9444)).text);
  assert.equal(status.primary,'nested');
  assert.doesNotMatch(JSON.stringify(status),/csrf|mnt|inventory|token/);
});

test('selected status excludes unrelated datasets, and inventory keeps host labels private',linux,async t => {
  const { config,obs,start } = lab(t);
  config.roots[1]!.datasetId = 'other';
  config.roots[1]!.dataset = 'tank/private';
  config.roots[1]!.source = '/mnt/tank/private/nested';
  obs.datasets = [
    { id:'tank/models',used:{ parsed:23 },quota:{ rawvalue:'100' },available:{ parsed:77 } },
    { id:'tank/private',used:10,quota:20,available:10 }
  ];
  const c = await start();
  assert.deepEqual((await c.status()).datasets,[{ datasetId:'cache',poolId:'pool-a',used:23,available:77,quota:100 }]);
  const { nasInventory } = await import('../src/nas-companion.ts');
  const fs = (await import('node:fs/promises')).default;
  t.mock.method(fs,'open',async () => { throw Error('unavailable fixture'); });
  const result = await nasInventory(c.selected());
  assert.equal(result.roots.length,1);
  assert.equal(result.roots[0]?.error,'unsafe');
  assert.doesNotMatch(JSON.stringify(result),/tank|private|source|\/mnt|nested|\/inventory/);
});
