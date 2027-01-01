import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,sign,randomUUID} from 'node:crypto';
import {writeFileSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {agentPackage} from '../src/agent-package.ts';
import {signedPackage, readReport, confirmDigest} from '../src/service-report.ts';

test('detached release signature covers the exact tar and exposes no key material',t=>{
  const dir=mkdtempSync(join(tmpdir(),'grove-sign-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const key=join(dir,'key'),sig=join(dir,'sig'),pkg=agentPackage();
  const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
  const signature=sign('sha256',pkg.bytes,privateKey);
  writeFileSync(key,publicKey.export({type:'spki',format:'pem'}));
  writeFileSync(sig,signature);
  assert.equal(signedPackage(pkg),pkg);
  assert.throws(()=>signedPackage(pkg,key));
  assert.throws(()=>signedPackage(pkg,undefined,sig));
  const result=signedPackage(pkg,key,sig);
  assert.equal(result.detached?.signature,signature.toString('base64'));
  assert.equal(result.detached?.signer.length,64);
  assert.equal(confirmDigest(pkg.sha256,pkg.version,[result]).source,'signed');
  assert.throws(()=>signedPackage({...pkg,bytes:Buffer.concat([pkg.bytes,Buffer.alloc(1)])},key,sig));
  writeFileSync(sig,Buffer.alloc(256));
  assert.throws(()=>signedPackage(pkg,key,sig));
  writeFileSync(key,'untrusted');
  assert.throws(()=>signedPackage(pkg,key,sig));
});

test('operator digest supports historical adoption without claiming a release signature',()=>{
  const pkg=agentPackage();
  assert.throws(()=>confirmDigest('0'.repeat(64),pkg.version,[pkg]));
  assert.throws(()=>confirmDigest('invalid','0.17.1',[]));
  assert.equal(confirmDigest('a'.repeat(64),'0.17.1',[pkg]).source,'operator');
});

test('local reports bind to the machine and identity and require a fresh boot baseline',()=>{
  const agentId=randomUUID(),at=Date.now();
  const data={schema:1,machine:'atlas',agentId,distro:'ubuntu',arch:'x64',bootId:randomUUID(),at,
    active:true,enabled:true,version:'0.18.0',digest:'1'.repeat(64),previous:null,staged:null,phase:'installed'};
  const read=(patch:object={},last?:ReturnType<typeof readReport>)=>readReport({...data,...patch},'atlas',agentId,last);
  const a=read();
  assert.equal(a.changedAt,undefined);
  assert.throws(()=>read({},a));
  for (const patch of [{secret:''},{at:at-310000},{at:at+60000},{machine:'orion'},{agentId:randomUUID()},
    {bootId:''},{digest:null},{version:null},{phase:'unknown'},{arch:'arm64'},{distro:'mint'},{active:'true'}])
    assert.throws(()=>read(patch));
  assert.throws(()=>read({at:at+1,distro:'debian'},a));
  const bootId=randomUUID(),b=read({at:at+1,bootId},a);
  assert.equal(b.changedAt,b.at);
  assert.equal(read({at:at+2,bootId},b).changedAt,b.at);
  assert.equal(read({at:at+2,bootId,enabled:false},b).changedAt,undefined);
  assert.equal(read({at:at+2,bootId,version:'0.18.1'},b).changedAt,undefined);
});
