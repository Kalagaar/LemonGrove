// Standalone operator tool. Never load code from an archive in this process.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, readlinkSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const account='lemon-grove-agent', unit=account+'.service';
const base='/opt/'+account, fragment='/etc/systemd/system/'+unit, config='/etc/grove/machine.json';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const versionPattern=/^(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})\.(?:0|[1-9]\d{0,4})$/;
const names=['package.json','LICENSE.md','src/agent.ts','src/agent-setup.ts','manifest.json','SHA256SUMS'];
const hash=(data:Buffer)=>createHash('sha256').update(data).digest('hex');
const exists=(path:string)=>!!lstatSync(path,{throwIfNoEntry:false});
class Refusal extends Error {}
function check(ok:unknown,message='Invalid signed package'):asserts ok {
  if(!ok) throw new Refusal(message);
}
function rank(v:string){
  check(typeof v==='string' && versionPattern.test(v));
  return v.split('.').reduce((n,x)=>n*100000+Number(x),0);
}
function owned(stats:import('node:fs').Stats){
  check(process.platform==='win32'||(stats.uid===process.getuid!() && !(stats.mode&0o022)),'Unsafe ownership or permissions');
}
function directory(path:string){
  const stats=lstatSync(path);
  check(stats.isDirectory(),'Expected a real directory');
  owned(stats);
}
// Linux normally resolves process.execPath already. Also accept the one
// supported direct launcher link and pin its real target in the unit.
function trustedNode(root:string,node:string):string {
  const local='/usr/local/bin/node',opt='/opt/node24/bin/node';
  check(['/usr/bin/node',local,opt].includes(node),'Unsupported Node executable');
  let parent=root;
  for(const name of node.split('/').slice(1,-1)){
    parent=join(parent,name);
    directory(parent);
  }
  const file=join(root,node),stats=lstatSync(file);
  if(node===local && stats.isSymbolicLink()){
    check(stats.uid===process.getuid!() && readlinkSync(file)===opt,'Unsupported Node executable link');
    return trustedNode(root,opt);
  }
  check(stats.isFile() && (process.platform==='win32' || (stats.mode&0o111)===0o111),
    'Expected an executable Node binary');
  owned(stats);
  return node;
}
function read(path:string,max=1048576,trusted=true){
  check(lstatSync(path).isFile(),'Expected a regular file');
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=fstatSync(fd);
    if(trusted) owned(s);
    check(s.isFile() && s.size>0 && s.size<=max,'Invalid file size or type');
    const data=Buffer.alloc(s.size);
    let at=0;
    while(at<data.length){
      const size=readSync(fd,data,at,data.length-at,null);
      check(size>0,'Incomplete file');
      at+=size;
    }
    check(fstatSync(fd).ctimeMs===s.ctimeMs,'File changed');
    return data;
  }finally{closeSync(fd);}
}
function syncDir(path:string){
  if(process.platform==='win32') return; // Portable fixture only. CLI requires Linux.
  const fd=openSync(path,'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function atomic(path:string,data:string|Buffer,mode=0o644){
  const temp=path+'.'+randomUUID();
  writeFileSync(temp,data,{flag:'wx',mode,flush:true});
  renameSync(temp,path);
  syncDir(dirname(path));
}

// Match the deterministic six-member ustar format, including all unused bytes.
function header(name:string,size:number){
  const b=Buffer.alloc(512);
  b.write(name);
  b.write('0000644',100); b.write('0000000',108); b.write('0000000',116);
  b.write(size.toString(8).padStart(11,'0'),124);
  b.write('00000000000',136);
  b.fill(32,148,156);
  b.write('0',156);
  b.write('ustar',257);
  b.write('00',263);
  b.write(b.reduce((n,x)=>n+x,0).toString(8).padStart(6,'0')+'\0 ',148);
  return b;
}
type Release={version:string;digest:string};
function unpack(bytes:Buffer,signature:Buffer,pem:string){
  check(/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----\r?\n?$/.test(pem),'Expected one pinned public key');
  const key=createPublicKey(pem);
  check(key.asymmetricKeyType==='rsa' && (key.asymmetricKeyDetails?.modulusLength??0)>=2048 &&
    verify('sha256',bytes,key,signature),'Release signature rejected');
  let offset=0;
  const files=names.map(name=>{
    const block=bytes.subarray(offset,offset+512);
    const size=parseInt(block.toString('ascii',124,135),8);
    check(size>0 && size<=bytes.length && block.equals(header(name,size)));
    const start=offset+512, end=start+size;
    offset=Math.ceil(end/512)*512;
    check(offset<=bytes.length && bytes.subarray(end,offset).every(x=>x===0));
    return bytes.subarray(start,end);
  });
  check(bytes.subarray(offset).equals(Buffer.alloc(1024)));
  const version:string=JSON.parse(files[0]!.toString()).version;
  check(rank(version)>=rank('0.18.0'),'Unsupported legacy package');
  const json=(value:unknown)=>Buffer.from(JSON.stringify(value,null,2)+'\n');
  check(files[0]!.equals(json({name:account,version,private:true,type:'module',engines:{node:'24.x'}})));
  check(files[4]!.equals(json({format:1,version,target:'linux-x64',protocol:1,inventoryOnly:true,signed:false,
    distribution:'Unsigned · lab only',files:files.slice(0,4).map((b,i)=>({name:names[i],size:b.length,sha256:hash(b)}))})));
  check(files[5]!.equals(Buffer.from(files.slice(0,5).map((b,i)=>hash(b)+'  '+names[i]+'\n').join(''))));
  return {release:{version,digest:hash(bytes)},files:[...files,bytes,signature]};
}
const members=[...names,'release.tar','release.sig'];
type Command='daemon-reload'|'enable'|'disable'|'start'|'stop'|'restart';
type Live={stale?:boolean;active:boolean;enabled:boolean;loaded:boolean};
export interface Platform {
  root:string; distro:'ubuntu'|'debian'; bootId:string; node:string;
  inspect:()=>Live; control:(cmd:Command)=>void;
}
type Pending={phase:'activating'|'rolling-back'|'removing';before:Live};
type State={machine:string;agentId:string;current:Release|null;previous:Release|null;staged:Release|null;
  highest:Release|null;pending:Pending|null};
function unitText(node:string,r:Release){
  const exec=node+' '+base+'/'+r.version+'/src/agent.ts ';
  return [
    '[Unit]','Description=Lemon Grove machine telemetry','After=network-online.target','Wants=network-online.target',
    '[Service]','Type=exec','User='+account,'Group='+account,'NoNewPrivileges=yes','CapabilityBoundingSet=',
    'ProtectSystem=strict','ProtectHome=yes','PrivateTmp=yes','ProtectKernelTunables=yes','ProtectControlGroups=yes',
    'UMask=0077','WorkingDirectory='+base+'/'+r.version,
    'ExecStartPre=/usr/bin/sha256sum --strict --status --check SHA256SUMS',
    'ExecStartPre='+exec+'preflight '+config,'ExecStart='+exec+'serve '+config,
    'Restart=on-failure','RestartSec=15s','[Install]','WantedBy=multi-user.target',''
  ].join('\n');
}

export function service(args:string[],p:Platform){
  const cmd=args[0], pkg=cmd==='plan'||cmd==='stage';
  const write=cmd!=='plan' && cmd!=='status';
  check(cmd && ['plan','stage','status','activate','unstage','rollback','recover','remove','start','stop','enable','disable'].includes(cmd)
    && args.length===(pkg?3:1)+Number(write) && (!write||args.at(-1)==='--apply'),'Check command and explicit --apply');
  check(['debian','ubuntu'].includes(p.distro) && uuid.test(p.bootId),'Unsupported host');
  const path=(name:string)=>join(p.root,name);
  for(const name of ['/','/opt','/etc','/etc/grove','/etc/systemd','/etc/systemd/system']) directory(path(name));
  const node=trustedNode(p.root,p.node);
  const home=path(base), journal=join(home,'state.json'), lock=join(home,'busy'), file=path(fragment);
  const c=JSON.parse(read(path(config),65536).toString());
  check(c.protocol===2 && typeof c.machine==='string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(c.machine)
    && typeof c.agentId==='string' && uuid.test(c.agentId) && ['host','vm','container','unknown'].includes(c.scope)
    && [c.ca,c.cert,c.key].every(v=>typeof v==='string' && v.startsWith('/'))
    && Object.keys(c).every(k=>['protocol','machine','agentId','scope','device','interface','diskPath','gpu','npu',
      'ca','cert','key','bind','port'].includes(k)),'Expected a read-only protocol 2 configuration');
  const pem=read(path('/etc/grove/release-public.pem'),16384).toString();
  const candidate=pkg?unpack(read(args[1]!,1048576,false),read(args[2]!,2048,false),pem):null;
  if(!exists(home) && write){
    check(cmd==='stage','Stage a release first');
    mkdirSync(home,{mode:0o755});
    syncDir(dirname(home));
  }
  if(exists(home)) directory(home);
  check(!exists(lock),'Busy or interrupted. Inspect the local lock.');
  if(write) writeFileSync(lock,String(process.pid),{flag:'wx',mode:0o600});
  try {
    const saved=exists(journal)?read(journal,8192):null;
    const s:State=saved?JSON.parse(saved.toString()):{machine:c.machine,agentId:c.agentId,
      current:null,previous:null,staged:null,highest:null,pending:null};
    check(c.machine===s.machine && c.agentId===s.agentId,'Machine identity changed');
    const valid=(r:Release|null)=>r===null||(r && typeof r.version==='string' && versionPattern.test(r.version)
      && typeof r.digest==='string' && /^[a-f0-9]{64}$/.test(r.digest));
    check([s.current,s.staged,s.previous,s.highest].every(valid) &&
      (!s.current || (s.highest && rank(s.current.version)<=rank(s.highest.version))) &&
      (!s.previous || (s.current && rank(s.previous.version)<rank(s.current.version))) &&
      (s.pending===null || (s.pending && typeof s.pending.before?.active==='boolean' &&
        typeof s.pending.before.enabled==='boolean' && (s.pending.phase==='activating'?s.staged:
          s.pending.phase==='rolling-back'?s.previous:s.pending.phase==='removing' && s.current))),'Invalid journal');
    const save=()=>atomic(journal,JSON.stringify(s),0o600);
    function verifyRelease(r:Release){
      rank(r.version);
      const dir=join(home,r.version);
      directory(dir); directory(join(dir,'src'));
      const a=unpack(read(join(dir,'release.tar')),read(join(dir,'release.sig'),2048),pem);
      check(a.release.version===r.version && a.release.digest===r.digest &&
        readdirSync(dir).length===7 && readdirSync(join(dir,'src')).length===2 &&
        members.every((name,i)=>read(join(dir,name)).equals(a.files[i]!)),'Release contents changed');
    }
    for(const r of [s.current,s.previous,s.staged]) if(r) verifyRelease(r);
    const target=s.pending?.phase==='rolling-back'?s.previous:s.staged;
    const text=exists(file)?read(file,8192).toString():null;
    const matches=(r:Release|null)=>text===(r?unitText(node,r):null);
    check(matches(s.current) || (s.pending && matches(s.pending.phase==='removing'?null:target)),
      'Unit is missing, unmanaged or modified');
    // A managed fragment may briefly appear unloaded or awaiting reload.
    // Retry only those reads, never a command, parser error or state change.
    function settled(release:Release|null,expected?:Pick<Live,'enabled'|'active'>){
      const wanted=release?unitText(node,release):null;
      for(let attempt=0;;attempt++){
        const snap=p.inspect();
        check((exists(file)?read(file,8192).toString():null)===wanted,'Unit changed during inspection');
        if(snap.loaded){
          check(release && (!expected || (snap.active===expected.active && snap.enabled===expected.enabled)),
            'Service state changed');
          if(!snap.stale) return snap;
          expected??=snap;
        }else{
          check(!snap.active && !snap.enabled,'Unexpected unloaded service state');
          if(!release && !snap.stale) return snap;
        }
        check(release && attempt<2,'System manager disagrees with disk');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100*(attempt+1));
      }
    }
    const live=s.pending?p.inspect():settled(s.current);
    let observed=live;
    const report=()=>{
      const snapshot=s.pending?p.inspect():settled(s.current,observed);
      return {schema:1,machine:c.machine as string,agentId:c.agentId as string,distro:p.distro,arch:'x64',
        bootId:p.bootId,at:Date.now(),active:snapshot.active,enabled:snapshot.enabled,
        version:s.current?.version??null,digest:s.current?.digest??null,previous:s.previous?.version??null,
        staged:s.staged?.version??null,phase:s.pending?.phase??(s.staged?'staged':s.current?'installed':s.highest?'removed':'absent')};
    };
    if(cmd==='status'){
      const result=report();
      check(!exists(lock) && (saved?read(journal,8192).equals(saved):!exists(journal)),'Concurrent update');
      return result;
    }
    check(!!s.pending===(cmd==='recover'),s.pending?'Run recover first':'No interrupted operation');
    if(candidate){
      const r=candidate.release;
      check((!s.highest || rank(r.version)>rank(s.highest.version) ||
        (r.digest===s.highest.digest && r.version===s.highest.version)) && r.version!==s.current?.version,
        'Already selected, downgrade or conflicting release');
      if(cmd==='plan') return {...report(),version:r.version,digest:r.digest,phase:'preview'};
      const dir=join(home,r.version);
      if(!exists(dir)){
        const temp=join(home,'.stage-'+randomUUID());
        mkdirSync(temp,{mode:0o755});
        mkdirSync(join(temp,'src'),{mode:0o755});
        members.forEach((name,i)=>atomic(join(temp,name),candidate.files[i]!));
        renameSync(temp,dir);
        syncDir(home);
      }
      verifyRelease(r);
      s.staged=r;
      save();
    }else if(cmd==='unstage'){
      check(s.staged,'No staged release');
      s.staged=null;
      save();
    }else if(cmd==='start'||cmd==='stop'||cmd==='disable'||cmd==='enable'){
      check(s.current,'No installed service');
      p.control(cmd);
      observed=settled(s.current,cmd==='enable'||cmd==='disable'?
        {...live,enabled:cmd==='enable'}:{...live,active:cmd==='start'});
    }else{
      const recovery=cmd==='recover';
      if(!recovery){
        check(cmd==='activate'?s.staged:cmd==='rollback'?s.previous:s.current,'No eligible release');
        s.pending={phase:cmd==='remove'?'removing':cmd==='rollback'?'rolling-back':'activating',before:live};
        save();
      }
      const {phase,before}=s.pending!;
      const removing=phase==='removing';
      const next=removing?null:recovery?s.current:phase==='rolling-back'?s.previous:s.staged;
      if(next){
        atomic(file,unitText(node,next));
        p.control('daemon-reload');
        settled(next);
        verifyRelease(next);
        p.control(!recovery||before.enabled?'enable':'disable');
        p.control(!recovery||before.active?'restart':'stop');
      }else{
        if(live.active||live.loaded) p.control('stop');
        if(live.enabled) p.control('disable');
        if(exists(file)){unlinkSync(file);syncDir(dirname(file));}
        p.control('daemon-reload');
      }
      const now=settled(next);
      observed=now;
      check(!now.stale && now.loaded===!!next && now.enabled===(!!next&&(!recovery||before.enabled)) &&
        now.active===(!!next&&(!recovery||before.active)),'Transition incomplete. Inspect and recover.');
      if(removing){
        s.current=s.previous=s.staged=null;
      }else if(!recovery){
        s.previous=phase==='rolling-back'?null:s.current;
        s.current=next;
        if(phase==='activating') s.highest=next;
        s.staged=null;
      }
      s.pending=null;
      save();
    }
    return report();
  }finally{if(write) unlinkSync(lock);}
}

// No command-line overrides for the root, system manager, executable or trust store.
function localPlatform():Platform {
  const [major,minor]=process.versions.node.split('.').map(Number);
  check(process.platform==='linux' && process.arch==='x64' && major===24 && minor!>=2 &&
    process.getuid?.()===0 && exists('/run/systemd/system'),'Requires root, Linux x64 systemd and Node 24.2+ in 24.x');
  const distro=readFileSync('/etc/os-release','utf8').match(/^ID=(debian|ubuntu|"debian"|"ubuntu"|'debian'|'ubuntu')$/m)?.[1]?.replace(/["']/g,'');
  check(distro==='debian'||distro==='ubuntu','Requires Debian or Ubuntu');
  const passwd=readFileSync('/etc/passwd','utf8').split('\n').map(l=>l.split(':'));
  const groups=readFileSync('/etc/group','utf8').split('\n').map(l=>l.split(':'));
  const user=passwd.find(row=>row[0]===account);
  check(user && /^[1-9]\d*$/.test(user[2]!) && /^[1-9]\d*$/.test(user[3]!) &&
    user[5]==='/nonexistent' && user[6]==='/usr/sbin/nologin' &&
    passwd.filter(row=>row[2]===user[2]||row[3]===user[3]).length===1 &&
    groups.some(row=>row[0]===account && row[2]===user[3] && !row[3]) &&
    !groups.some(row=>row[3]?.split(',').includes(account)),'Provision the dedicated local system account first');
  const node=process.execPath;
  const ctl=(cmd:Command|'show')=>{
    const args=cmd==='daemon-reload'?[cmd]:cmd==='show'?
      [cmd,'--property=LoadState,ActiveState,UnitFileState,FragmentPath,DropInPaths,NeedDaemonReload',unit]:[cmd,unit];
    const result=spawnSync('/usr/bin/systemctl',args,{encoding:'utf8',timeout:cmd==='show'?3000:120000,maxBuffer:16384,
      env:{PATH:'/usr/sbin:/usr/bin',LANG:'C',SYSTEMD_PAGER:'cat'},stdio:['ignore','pipe','pipe']});
    check(!result.error && (result.status===0 || (cmd==='show' && result.status===4 &&
      /^LoadState=not-found$/m.test(result.stdout))),'systemd operation failed. Inspect local status and journal.');
    return result.stdout;
  };
  return {root:'/',node,distro,bootId:readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(),
    control:ctl,inspect(){
      const fields=Object.fromEntries(ctl('show').split('\n').map(l=>l.split(/=(.*)/s)));
      const loaded=fields.LoadState==='loaded';
      check(!fields.DropInPaths && (loaded?fields.FragmentPath===fragment &&
        ['disabled','enabled'].includes(fields.UnitFileState):fields.LoadState==='not-found' && !fields.FragmentPath) &&
        ['active','inactive','failed'].includes(fields.ActiveState),'Unexpected or transitional unit. Inspect systemd.');
      return {loaded,active:fields.ActiveState==='active',enabled:fields.UnitFileState==='enabled',
        stale:fields.NeedDaemonReload==='yes'};
    }};
}

if(import.meta.main ?? (!!process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))){
  try{
    process.umask(0o022);
    const args=process.argv.slice(2);
    const result=service(args,localPlatform());
    console.log(JSON.stringify(args[0]==='plan'?{phase:'preview',machine:result.machine,version:result.version,
      digest:result.digest,unit,action:'Stage only. Activate separately to enable and restart.'}:result));
  }catch(error){
    console.error(error instanceof Refusal?error.message:'Cannot verify local files or service state. Check prerequisites.');
    process.exitCode=1;
  }
}
