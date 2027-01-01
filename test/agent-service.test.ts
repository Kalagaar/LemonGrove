import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { service, type Platform } from '../src/agent-service.ts';

const {publicKey,privateKey}=generateKeyPairSync('rsa',{modulusLength:2048});
function fixture(t:TestContext) {
  const root=mkdtempSync(join(tmpdir(),'grove-service-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  for(const name of ['opt','etc/grove','etc/systemd/system']) mkdirSync(join(root,name),{recursive:true});
  const config=join(root,'etc/grove/machine.json');
  const unit=join(root,'etc/systemd/system/lemon-grove-agent.service');
  const identity={protocol:2,machine:'test-vm',agentId:randomUUID(),scope:'vm',key:'/key',cert:'/cert',ca:'/ca'};
  writeFileSync(config,JSON.stringify(identity));
  writeFileSync(join(root,'etc/grove/release-public.pem'),publicKey.export({format:'pem',type:'spki'}));
  const live={active:false,enabled:false};
  const calls:string[]=[];
  let interrupt='';
  const ops:Platform={root,distro:'debian',bootId:randomUUID(),node:'/usr/bin/node',
    inspect:()=>({...live,loaded:existsSync(unit)}),
    control(cmd){
      calls.push(cmd);
      if(cmd==='enable'||cmd==='disable') live.enabled=cmd==='enable';
      if(cmd==='start'||cmd==='restart'||cmd==='stop') live.active=cmd!=='stop';
      if(interrupt===cmd) throw Error('interrupted');
    }};
  async function archive(version:string,legacy=false){
    const dir=join(root,version);
    mkdirSync(join(dir,'src'),{recursive:true});
    for(const name of ['LICENSE.md','src/agent-package.ts','src/agent-inventory.ts','src/agent-setup.ts'])
      copyFileSync(new URL('../'+name,import.meta.url),join(dir,name));
    const file=join(dir,'src/agent-package.ts');
    if(legacy) writeFileSync(file,readFileSync(file,'utf8').replace(", text('./agent-setup.ts')",""));
    writeFileSync(join(dir,'package.json'),JSON.stringify({type:'module',version}));
    const build:typeof import('../src/agent-package.ts')=await import(pathToFileURL(file).href);
    const bytes=build.agentPackage().bytes;
    const tar=join(dir,'archive.tar');
    writeFileSync(tar,bytes);
    writeFileSync(tar+'.sig',sign('sha256',bytes,privateKey));
    return [tar,tar+'.sig'] as const;
  }
  const run=(...args:string[])=>service(args,ops);
  const apply=(cmd:string,...args:string[])=>run(cmd,...args,'--apply');
  return {run,apply,archive,ops,unit,config,identity,root,calls,live,fail:(cmd:string)=>{interrupt=cmd;}};
}

test('preview is read-only, activation requires explicit apply and emits bounded evidence',async t=>{
  const {run,apply,archive,ops,unit,root,calls}=fixture(t);
  const files=await archive('0.18.0');
  assert.equal(run('status').phase,'absent');
  assert.equal(run('plan',...files).version,'0.18.0');
  assert.throws(()=>run('stage',...files));
  assert.equal(existsSync(join(root,'opt/lemon-grove-agent')),false);
  apply('stage',...files);
  assert.deepEqual(calls,[]);
  assert.equal(run('status').phase,'staged');
  apply('activate');
  const status=run('status');
  assert.deepEqual(Object.keys(status).sort(),'schema machine agentId distro arch bootId at active enabled version digest previous staged phase'.split(' ').sort());
  assert.equal(status.phase,'installed');
  assert.equal(status.active,true);
  assert.equal(status.enabled,true);
  assert.match(status.digest!,/^[0-9a-f]{64}$/);
  assert.match(readFileSync(unit,'utf8'),/User=lemon-grove-agent.*ExecStartPre=.* preflight .*ExecStart=.* serve /s);
  ops.bootId=randomUUID();
  assert.equal(run('status').bootId,ops.bootId);
});

test('Ubuntu recovery restores the committed unit, enabled and runtime state across both switch directions',async t=>{
  const {run,apply,archive,ops,unit,config,fail}=fixture(t);
  ops.distro='ubuntu';
  const original=readFileSync(config), first=await archive('0.18.0'), second=await archive('0.18.1');
  apply('stage',...first);
  apply('activate');
  const old=readFileSync(unit);
  apply('stop'); apply('disable');
  apply('stage',...second);
  fail('restart');
  assert.throws(()=>apply('activate'));
  assert.equal(run('status').phase,'activating');
  assert.equal(run('status').version,'0.18.0');
  assert.throws(()=>apply('start'));
  fail('');
  const restored=apply('recover');
  assert.equal(restored.active,false);
  assert.equal(restored.enabled,false);
  assert.deepEqual(readFileSync(unit),old);
  assert.equal(restored.staged,'0.18.1');
  apply('activate');
  assert.equal(run('status').previous,'0.18.0');
  assert.throws(()=>apply('stage',...first));
  fail('daemon-reload');
  assert.throws(()=>apply('rollback'));
  assert.equal(run('status').phase,'rolling-back');
  fail('');
  assert.equal(apply('recover').version,'0.18.1');
  assert.equal(apply('rollback').version,'0.18.0');
  assert.deepEqual(readFileSync(unit),old);
  assert.equal(apply('disable').active,true);
  assert.equal(apply('stop').enabled,false);
  assert.equal(apply('start').active,true);
  fail('daemon-reload');
  assert.throws(()=>apply('remove'));
  assert.equal(run('status').phase,'removing');
  fail('');
  assert.equal(apply('recover').phase,'removed');
  assert.equal(existsSync(unit),false);
  assert.deepEqual(readFileSync(config),original);
  assert.throws(()=>apply('stage',...first));
  assert.equal(apply('stage',...second).staged,'0.18.1');
});

test('first activation can be undone after interruption and retried with the same signed release',async t=>{
  const {run,apply,archive,unit,fail}=fixture(t);
  apply('stage',...await archive('0.18.0'));
  fail('enable');
  assert.throws(()=>apply('activate'));
  assert.equal(run('status').version,null);
  fail('');
  assert.equal(apply('recover').phase,'staged');
  assert.equal(existsSync(unit),false);
  assert.equal(apply('activate').active,true);
  assert.throws(()=>apply('recover'));
});

test('rejects wrong signatures, signed legacy archives, traversal headers, nonzero padding and trailing data',async t=>{
  const {apply,archive,calls}=fixture(t);
  const files=await archive('0.18.0');
  const old=await archive('0.17.1'), five=await archive('0.18.2',true);
  assert.throws(()=>apply('stage',files[0],old[1]),/signature/);
  assert.throws(()=>apply('stage',...old));
  assert.throws(()=>apply('stage',...five));
  const bytes=readFileSync(files[0]);
  const traversal=Buffer.from(bytes), padding=Buffer.from(bytes), modified=Buffer.from(bytes);
  traversal.write('../');
  padding[1023]=1;
  modified[2048]=0;
  for(const bad of [traversal,padding,modified,Buffer.concat([bytes,Buffer.alloc(1)])]){
    writeFileSync(files[0],bad);
    writeFileSync(files[1],sign('sha256',bad,privateKey));
    assert.throws(()=>apply('stage',...files));
  }
  assert.deepEqual(calls,[]);
});

test('refuses unmanaged units, changed identities, grants, races and modified staged code',async t=>{
  const {run,apply,archive,calls,config,identity,unit,root}=fixture(t);
  const files=await archive('0.18.0');
  writeFileSync(unit,'other service');
  assert.throws(()=>apply('stage',...files));
  assert.equal(readFileSync(unit,'utf8'),'other service');
  rmSync(unit);
  apply('stage',...files);
  for(const patch of [{agentId:randomUUID()},{protocol:1},{grants:{}},{machine:'unregistered'}]){
    writeFileSync(config,JSON.stringify({...identity,...patch}));
    assert.throws(()=>apply('activate'));
  }
  writeFileSync(config,JSON.stringify(identity));
  const lock=join(root,'opt/lemon-grove-agent/busy');
  writeFileSync(lock,'busy');
  assert.throws(()=>apply('activate'),/Busy/);
  rmSync(lock);
  writeFileSync(join(root,'opt/lemon-grove-agent/0.18.0/src/agent.ts'),'changed');
  assert.throws(()=>apply('activate'),/contents/);
  assert.throws(()=>run('status'));
  assert.deepEqual(calls,[]);
});

test('never commits a restart without runtime confirmation and refuses stale unit evidence',async t=>{
  const {run,apply,archive,ops}=fixture(t);
  apply('stage',...await archive('0.18.0'));
  const ctl=ops.control;
  ops.control=cmd=>{if(cmd!=='restart') ctl(cmd);};
  assert.throws(()=>apply('activate'),/incomplete/);
  assert.equal(run('status').phase,'activating');
  ops.control=ctl;
  apply('recover');
  apply('activate');
  apply('disable');
  assert.equal(apply('enable').enabled,true);
  const inspect=ops.inspect;
  ops.inspect=()=>({...inspect(),stale:true});
  assert.throws(()=>run('status'));
});

test('cancel staging preserves the enabled selection without restarting it',async t=>{
  const {run,apply,archive,calls}=fixture(t);
  apply('stage',...await archive('0.18.0'));
  apply('activate');
  const next=await archive('0.18.1');
  apply('stage',...next);
  const count=calls.length;
  assert.throws(()=>run('unstage'));
  const r=apply('unstage');
  assert.equal(r.staged,null);
  assert.equal(r.active,true);
  assert.equal(r.enabled,true);
  assert.equal(r.version,'0.18.0');
  assert.equal(calls.length,count);
  assert.equal(apply('stage',...next).staged,'0.18.1');
});

test('rejects invalid distro and journal corruption, including an empty state',async t=>{
  const {run,apply,archive,ops,root}=fixture(t);
  ops.distro='other' as Platform['distro'];
  assert.throws(()=>run('status'));
  ops.distro='ubuntu';
  apply('stage',...await archive('0.18.0'));
  const file=join(root,'opt/lemon-grove-agent/state.json');
  const state=JSON.parse(readFileSync(file,'utf8'));
  delete state.staged;
  writeFileSync(file,JSON.stringify(state));
  assert.throws(()=>run('status'));
});
