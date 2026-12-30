import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { agentPackage } from '../src/agent-package.ts';
import { enrollments, type Evidence } from '../src/enrollment.ts';

test('the extracted inventory service completes a real loopback mTLS enrollment check',
  {skip:process.platform!=='linux'||process.arch!=='x64'||!process.versions.node.startsWith('24.'),timeout:20000},async t=>{
  const cwd=realpathSync(mkdtempSync(join(tmpdir(),'grove-loopback-')));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const pkg=agentPackage();
  writeFileSync(join(cwd,pkg.filename),pkg.bytes);
  execFileSync('tar',['-xf',pkg.filename],{cwd});
  function certificate(id:string) {
    const key=join(cwd,id+'.key'),cert=join(cwd,id+'.crt');
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
      '-days','1','-keyout',key,'-out',cert,'-subj','/CN='+id,'-addext','subjectAltName=IP:127.0.0.1',
      '-addext','basicConstraints=critical,CA:FALSE'],{stdio:'ignore'});
    return {key,cert};
  }
  const client=certificate('console'),peer=certificate('agent');
  const probe=createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const port=(probe.address() as AddressInfo).port;
  const closed=once(probe,'close');
  probe.close();
  await closed;
  const root=join(cwd,'cache');
  mkdirSync(join(root,'models--team--example'),{recursive:true});
  const machine='studio',node='alpha';
  writeFileSync(join(cwd,'agent.json'),JSON.stringify({machine,node,scope:'host',volume:'pool',
    view:root,shared:root,models:[],ca:client.cert,...peer,port,bind:'127.0.0.1'}));
  const service=spawn(process.execPath,['src/agent.ts','serve','agent.json'],{cwd,stdio:'ignore'});
  try {
    const candidate=enrollments([{machine,node,url:'http://127.0.0.1:13305',
      endpoint:'https://127.0.0.1:'+port,ca:peer.cert,...client}])[0]!;
    let proof:Evidence|undefined;
    for (let i=0;i<60;i++) {
      assert.equal(service.exitCode,null);
      proof=await candidate.verify();
      if (proof.ok || proof.reason!=='Agent unavailable') break;
      await delay(80);
    }
    assert(proof?.ok,JSON.stringify(proof));
    assert.equal(proof.version,pkg.version);
    assert.equal(proof.count,1);
    assert(proof.clientFingerprint && proof.clientFingerprint===candidate.tls?.clientFingerprint);
    assert(proof.clientExpires && proof.clientExpires>Date.now());
  } finally {
    if (service.exitCode===null && !service.signalCode) {
      const stopped=once(service,'exit');
      service.kill();
      await stopped;
    }
  }
});
