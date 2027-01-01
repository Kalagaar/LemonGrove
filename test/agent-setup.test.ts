import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, unlinkSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { Duplex, PassThrough } from 'node:stream';
import { connect, type ConnectionOptions } from 'node:tls';
import { telemetryHandler } from '../src/agent-inventory.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { agentPackage } from '../src/agent-package.ts';
import { enrollments } from '../src/enrollment.ts';

const linux={skip:process.platform!=='linux'||process.arch!=='x64'};
function fixture(t:TestContext) {
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'grove-stage-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  writeFileSync(join(cwd,'agent.tar'),agentPackage().bytes);
  execFileSync('tar',['-xf','agent.tar'],{cwd,stdio:'ignore'});
  const file=join(cwd,'output');
  function run(args:string[],ok=true,cli='src/agent-setup.ts') {
    const fd=openSync(file,'w');
    try {
      const result=spawnSync(process.execPath,[cli,...args],{cwd,timeout:15000,stdio:['ignore',fd,fd]});
      assert.ifError(result.error);
      const text=readFileSync(file,'utf8');
      assert(!/BEGIN |PRIVATE KEY|grove-stage|node:internal|Error:/.test(text));
      assert.equal(result.status,ok?0:1,ok?text:'Unexpected setup success');
      if(ok) return JSON.parse(text);
    } finally { closeSync(fd); }
  }
  return {cwd,run,agent:join(cwd,'server'),consoleDir:join(cwd,'client')};
}

test('extracted setup stages independent roles, pins public trust, resumes and leaves active files alone',linux,async t=>{
  const {run,agent,consoleDir,cwd}=fixture(t);
  const init=['init',agent,'agent','guided','192.0.2.1'];
  const server=run(init);
  assert.equal(server.state,'issued');
  assert.match(server.local.fingerprint,/^[a-f0-9]{64}$/);
  assert(server.local.expires>Date.now());
  assert.equal(statSync(join(agent,'identity.key')).mode&0o777,0o600);
  assert.deepEqual(run(init),server);
  run([...init.slice(0,-1),'other.invalid'],false);
  const client=run(['init',consoleDir,'console','guided','192.0.2.1']);
  assert.notEqual(server.local.issuerFingerprint,client.local.issuerFingerprint);
  const exchange=['trust',agent,join(consoleDir,'identity.pem'),join(consoleDir,'issuer.pem')];
  run([...exchange,'0'.repeat(64)],false);
  run(['trust',agent,join(agent,'identity.pem'),join(agent,'issuer.pem'),server.local.issuerFingerprint],false);
  assert(!existsSync(join(agent,'peer-ca.pem')));
  const trust=[...exchange,client.local.issuerFingerprint];
  const ready=run(trust);
  assert.equal(ready.state,'ready');
  assert.deepEqual(ready.peer,client.local);
  assert.deepEqual(run(trust),ready);
  assert.deepEqual(run(['status',agent]),ready);
  const peer=run(['trust',consoleDir,join(agent,'identity.pem'),join(agent,'issuer.pem'),server.local.issuerFingerprint]);
  assert.deepEqual(peer.peer,server.local);
  const config=(dir:string)=>({key:join(dir,'identity.key'),cert:join(dir,'identity.pem'),ca:join(dir,'peer-ca.pem')});
  const machine='guest',agentId='1c810765-85d5-45a8-8462-d1dced91b45a';
  const candidate=enrollments([{...config(consoleDir),machine,agentId,endpoint:'https://192.0.2.1:9443'}])[0]!;
  assert.equal(candidate.tls?.clientFingerprint,client.local.fingerprint);
  // Real Node TLS over in-memory streams. No socket is opened.
  const credentials=config(agent);
  const handle=telemetryHandler({protocol:2,machine,agentId,scope:'unknown'},async()=>assert.fail());
  const app=https.createServer({cert:readFileSync(credentials.cert),key:readFileSync(credentials.key),
    ca:readFileSync(credentials.ca),requestCert:true,rejectUnauthorized:true},async(req,res)=>{
    let body='';
    for await(const part of req) body+=part;
    res.end(JSON.stringify(await handle(JSON.parse(body))));
  });
  t.after(()=>app.closeAllConnections());
  t.mock.method(https.Agent.prototype,'createConnection',(options:ConnectionOptions)=>{
    const incoming=new PassThrough(),outgoing=new PassThrough();
    app.emit('connection',Duplex.from({readable:outgoing,writable:incoming}));
    return connect({...options,socket:Duplex.from({readable:incoming,writable:outgoing})});
  });
  const result=await candidate.verify();
  assert(result.ok && result.fingerprint===server.local.fingerprint && result.clientFingerprint===client.local.fingerprint);
  const file=join(cwd,'test.json');
  writeFileSync(file,JSON.stringify({...config(agent),protocol:2,machine,agentId,scope:'unknown'}));
  const report=run(['preflight',file],true,'src/agent.ts');
  assert(report.checks.some((c:{id:string;state:string})=>c.id==='tls' && c.state==='pass'));
  const next=join(cwd,'renewal');
  const renewal=run(['init',next,'agent','guided','192.0.2.1']);
  assert.notEqual(renewal.local.fingerprint,server.local.fingerprint);
  run(['trust',consoleDir,join(next,'identity.pem'),join(next,'issuer.pem'),renewal.local.issuerFingerprint],false);
  const replacement=join(cwd,'new-trust');
  const update=['trust',consoleDir,join(next,'identity.pem'),join(next,'issuer.pem'),renewal.local.issuerFingerprint,replacement];
  const rotated=run(update);
  assert.deepEqual(rotated.peer,renewal.local);
  assert.deepEqual(rotated.local,client.local);
  assert.deepEqual(run(update),rotated);
  assert(!existsSync(join(replacement,'identity.key')));
  assert.deepEqual(run(['status',consoleDir]),peer);
  assert.deepEqual(run(['status',agent]),ready);
  const resumed=run(['trust',next,join(consoleDir,'identity.pem'),join(consoleDir,'issuer.pem'),client.local.issuerFingerprint]);
  assert.deepEqual(resumed.peer,client.local);
  unlinkSync(join(next,'peer-ca.pem'));
  run(['status',next],false);
  assert.deepEqual(run(['trust',next,join(consoleDir,'identity.pem'),join(consoleDir,'issuer.pem'),client.local.issuerFingerprint]),resumed);
  symlinkSync(agent,join(cwd,'link'));
  run(['status',join(cwd,'link')],false);
});

test('enterprise CSR import requires the local key, a dedicated root, exact role and SAN',linux,t=>{
  const {run,agent,cwd}=fixture(t);
  const init=['init',agent,'agent','enterprise','guest.invalid'];
  const csr=run(init);
  assert.equal(csr.state,'csr');
  assert.deepEqual(run(init),csr);
  const ssl=(args:string[])=>execFileSync('/usr/bin/openssl',args,{cwd,stdio:'ignore'});
  ssl(['req','-new','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
    '-keyout','root.key','-out','root.pem','-subj','/CN=Test','-addext','basicConstraints=critical,CA:TRUE']);
  function sign(usage:string,host:string) {
    writeFileSync(join(cwd,'ext'),'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage='+usage+'\nsubjectAltName=DNS:'+host+'\n');
    ssl(['x509','-req','-in',join(agent,'request.csr'),'-CA','root.pem','-CAkey','root.key','-set_serial','42','-out','leaf.pem','-extfile','ext']);
  }
  const issue=['issue',agent,'leaf.pem','root.pem'];
  sign('clientAuth','guest.invalid');
  run(issue,false);
  sign('serverAuth','wrong.invalid');
  run(issue,false);
  assert.equal(run(['status',agent]).state,'csr');
  sign('serverAuth','guest.invalid');
  const other=join(cwd,'next');
  run(['init',other,...init.slice(2)]);
  run(['issue',other,...issue.slice(2)],false);
  const issued=run(issue);
  assert.equal(issued.state,'issued');
  assert.deepEqual(run(issue),issued);
  run(['init',join(cwd,'unsafe'),'agent','guided','*.invalid'],false);
});

test('staging rejects public parents, existing directories, unsafe keys, private imports and host changes',linux,t=>{
  const {run,agent,cwd,consoleDir}=fixture(t);
  const init=['init',agent,'agent','guided','guest.invalid'];
  chmodSync(cwd,0o755);
  run(init,false);
  chmodSync(cwd,0o700);
  mkdirSync(join(cwd,'existing'),{mode:0o700});
  run(['init',join(cwd,'existing'),...init.slice(2)],false);
  const server=run(init);
  run(['init',consoleDir,'console','guided','another.invalid']);
  const trust=['trust',consoleDir,join(agent,'identity.pem'),join(agent,'issuer.pem'),server.local.issuerFingerprint];
  run(trust,false);
  run(['trust',consoleDir,join(agent,'identity.key'),...trust.slice(3)],false);
  assert(!existsSync(join(consoleDir,'peer-ca.pem')));
  chmodSync(join(agent,'identity.key'),0o644);
  run(['status',agent],false);
});
