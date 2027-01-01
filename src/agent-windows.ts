// Standalone Windows distribution. Only built-ins, no model or service operations.
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { readFileSync, lstatSync } from 'node:fs';
import { createServer } from 'node:https';
import { isIP } from 'node:net';
import { cpus, freemem, totalmem, release } from 'node:os';
import { resolve, win32 } from 'node:path';
import { createSecureContext } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const version:string=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
type Config={
  protocol:2;machine:string;agentId:string;scope:'host'|'vm';volume:string;interface?:string;
  ca:string;cert:string;key:string;bind:string;port:number;
};
const fields=['protocol','machine','agentId','scope','volume','interface','ca','cert','key','bind','port'];
function requireValid(value:unknown):asserts value {
  if(!value) throw Error('Invalid machine configuration');
}
export function localFile(path:unknown):path is string {
  return typeof path==='string' && path.length<=240 && /^[a-zA-Z]:\\/.test(path) &&
    path.slice(3).split('\\').every(part=>part && !/[. ]$|[/:*?"<>|\x00-\x1f]/.test(part) &&
      !/^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[\d¹²³])(?:\s*\.|$)/i.test(part));
}
export function windowsConfig(input:unknown):Config {
  const c=input as Config;
  requireValid(c && Object.keys(c).every(k=>fields.includes(k)) && c.protocol===2 &&
    typeof c.machine==='string' && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(c.machine) &&
    typeof c.agentId==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(c.agentId) &&
    (c.scope==='vm'||c.scope==='host') && typeof c.volume==='string' && /^[A-Z]$/.test(c.volume) &&
    (c.interface===undefined || (typeof c.interface==='string' && c.interface.trim()===c.interface &&
      c.interface.length>0 && c.interface.length<=128 && !/[\x00-\x1f]/.test(c.interface))) &&
    [c.ca,c.cert,c.key].every(localFile) && typeof c.bind==='string' && isIP(c.bind) &&
    c.bind!=='0.0.0.0' && c.bind!=='::' && !c.bind.includes('%') &&
    Number.isInteger(c.port) && c.port>=1 && c.port<=65535);
  return c;
}

type Counts={adapter:string;rx:number;tx:number};
type Sample={time:number;cpu:{busy:number;total:number;cores:number}|null;ramTotal:number;free:number;
  disk:{total:number;free:number}|null;network:Counts|null};
const integer=(n:number)=>Number.isSafeInteger(n)&&n>=0;
function usage(total:number|undefined,free:number|undefined){
  return total && free!==undefined && integer(total) && integer(free) && free<=total ?
    {total,used:total-free}:{total:null,used:null};
}
export function windowsHandler(config:Config,collect:()=>Promise<Sample>){
  let last:Sample|undefined, busy=false;
  return async(input:unknown)=>{
    const r=input as Record<string,unknown>;
    requireValid(!busy && r && r.machine===config.machine && r.action==='telemetry' && Object.keys(r).length===2);
    busy=true;
    try{
      const now=await collect();
      const elapsed=last?(now.time-last.time)/1000:0;
      const prev=elapsed>=1 && elapsed<=90?last:undefined;
      const ram=usage(now.ramTotal,now.free), disk=usage(now.disk?.total,now.disk?.free);
      let cpu:number|null=null,rx:number|null=null,tx:number|null=null;
      if(prev?.cpu && now.cpu && prev.cpu.cores===now.cpu.cores){
        const busyTicks=now.cpu.busy-prev.cpu.busy, total=now.cpu.total-prev.cpu.total;
        if(integer(busyTicks) && integer(total) && total>0 && busyTicks<=total)
          cpu=Math.round(1000*busyTicks/total)/10;
      }
      if(config.interface && prev?.network && now.network && prev.network.adapter===now.network.adapter){
        const rate=(v:number,old:number)=>integer(v)&&integer(old)&&v>=old?Math.round((v-old)/elapsed):null;
        rx=rate(now.network.rx,prev.network.rx);
        tx=rate(now.network.tx,prev.network.tx);
      }
      if(!last || elapsed>=1 || elapsed<0) last=now;
      return {machine:config.machine,agentId:config.agentId,scope:config.scope,protocol:2,target:'win32-x64',
        version,networkConfigured:!!config.interface,inventoryOnly:true,reads:false,moves:false,models:[],at:Date.now(),
        metrics:{cpu,ramUsed:ram.used,ramTotal:ram.total,gpu:null,gpuUsed:null,gpuTotal:null,npu:null,
          diskUsed:disk.used,diskTotal:disk.total,read:null,write:null,rx,tx}};
    }finally{busy=false;}
  };
}

// Fixed local queries only. Values travel as JSON data, never PowerShell source.
// Check drive type before inspecting any path. Reject junctions at every level.
const query=String.raw`
$ErrorActionPreference='Stop'
$q=ConvertFrom-Json -InputObject $env:GROVE_QUERY
function fixedDrive($letter) {
  $drive=[System.IO.DriveInfo]::new($letter)
  if($drive.DriveType -ne [System.IO.DriveType]::Fixed){ throw 'drive' }
  return $drive
}
if ($q.files) {
  $os=Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion' -Name InstallationType
  $arch=(Get-ItemProperty -LiteralPath 'HKLM:\HARDWARE\DESCRIPTION\System\CentralProcessor\0' -Name Identifier).Identifier
  $id=[Security.Principal.WindowsIdentity]::GetCurrent()
  $admin=[Security.Principal.WindowsPrincipal]::new($id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  $allowed=@($id.User.Value,'S-1-5-18','S-1-5-32-544')
  $private=$true
  foreach($file in $q.files) {
    $null=fixedDrive $file.Substring(0,1)
    $part=$file.Substring(0,3)
    foreach($name in $file.Substring(3).Split('\')) {
      $part=[IO.Path]::Combine($part,$name)
      if([IO.File]::GetAttributes($part) -band [IO.FileAttributes]::ReparsePoint){throw 'link'}
    }
    $acl=[IO.File]::GetAccessControl($file)
    $granted=$false
    if($allowed -notcontains $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value){$private=$false}
    foreach($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
      if($rule.AccessControlType -eq 'Allow'){
        $granted=$true
        if($allowed -notcontains $rule.IdentityReference.Value){$private=$false}
      }
    }
    if(!$granted){$private=$false}
  }
  $out=@{client=($os.InstallationType -eq 'Client' -and $arch -match '^(Intel64|AMD64) ');standard=(!$admin -and !$id.IsSystem);private=$private}
} else {
  $disk=$null
  $network=$null
  try {
    $d=fixedDrive $q.volume
    $disk=@{total=$d.TotalSize;free=$d.TotalFreeSpace}
  } catch {}
  if($q.nic) {
    try {
      $matchesNic=@([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() | Where-Object { $_.Name -ceq $q.nic })
      if($matchesNic.Count -eq 1 -and $matchesNic[0].OperationalStatus -eq 'Up') {
        $n=$matchesNic[0]
        $c=$n.GetIPStatistics()
        $network=@{adapter=$n.Id;rx=$c.BytesReceived;tx=$c.BytesSent}
      }
    } catch {}
  }
  $out=@{disk=$disk;network=$network}
}
ConvertTo-Json -InputObject $out -Compress
`;
async function localQuery(input:{files:string[]}|{volume:string;nic?:string}){
  const root=process.env.SystemRoot;
  requireValid(root && /^[A-Za-z]:\\Windows$/i.test(root));
  const folder=win32.join(root,'System32','WindowsPowerShell','v1.0');
  const {stdout}=await promisify(execFile)(win32.join(folder,'powershell.exe'),
    ['-NoLogo','-NoProfile','-NonInteractive','-Command',query],
    {windowsHide:true,timeout:6500,maxBuffer:16384,cwd:folder,
      env:{SystemRoot:root,windir:root,PSModulePath:win32.join(folder,'Modules'),GROVE_QUERY:JSON.stringify(input)}});
  return JSON.parse(stdout.trim());
}
async function collect(c:Config):Promise<Sample>{
  let disk=null,network=null;
  try { ({disk,network}=await localQuery({volume:c.volume,nic:c.interface})); }
  catch { /* Missing counters remain unknown. */ }
  const cores=cpus();
  const ticks=cores.reduce((sum,{times:t})=>{
    // Windows kernel time already includes interrupt time.
    const busy=t.user+t.sys;
    return {busy:sum.busy+busy,total:sum.total+busy+t.idle};
  },{busy:0,total:0});
  return {time:performance.now(),cpu:cores.length?{...ticks,cores:cores.length}:null,
    ramTotal:totalmem(),free:freemem(),disk,network};
}

type Check={id:string;note?:'waiting'|'optional';state:'pass'|'warn'|'fail'|'skip';observed:string;expected:string;remediation:string};
function read(path:string){
  const s=lstatSync(path);
  requireValid(s.isFile() && s.size>0 && s.size<=65536);
  return readFileSync(path);
}
function tlsFiles(c:Config){
  const ca=read(c.ca),cert=read(c.cert),key=read(c.key);
  createSecureContext({ca,cert,key});
  const leaf=new X509Certificate(cert);
  const roots=ca.toString().match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  const current=(x:X509Certificate)=>x.validFromDate.getTime()<=Date.now() && x.validToDate.getTime()>Date.now();
  requireValid(current(leaf) && !leaf.ca && leaf.subjectAltName && roots?.length &&
    roots.every(pem=>{const x=new X509Certificate(pem);return x.ca && current(x);}));
  return {ca,cert,key};
}
type Host={
  supported:boolean;
  inspect:(files:string[])=>Promise<{client:boolean;standard:boolean;private:boolean}>;
  config:(path:string)=>unknown;
  tls:typeof tlsFiles;
  collect:typeof collect;
};
export async function prepare(path:string,host:Host){
  const checks:Check[]=[];
  const pass=(id:string,observed:string)=>checks.push({id,state:'pass',observed,expected:observed,remediation:''});
  let id='platform',expected='Windows 11 x64 and Node.js 24.2+ in 24.x',help='Use a supported Windows client and runtime.';
  try {
    requireValid(host.supported);
    id='config';expected='Private local configuration';help='Use a local absolute configuration path on a fixed drive.';
    requireValid(localFile(path));
    id='acl';expected='Local access checks';help='Check the local path, links, access and Windows PowerShell availability.';
    const machine=await host.inspect([path]);
    id='platform';expected='Windows 11 x64';help='Check Windows edition, architecture and Windows PowerShell availability.';
    requireValid(machine.client);
    pass(id,expected);
    pass('runtime','Node.js 24.2+ in 24.x');
    id='account';expected='Non-elevated user';help='Start in a standard user terminal.';
    requireValid(machine.standard);
    pass(id,expected);
    id='acl';expected='Private configuration';help='Restrict the file owner and allow rules to this account, SYSTEM and Administrators.';
    requireValid(machine.private);
    id='config';expected='Protocol 2 machine settings';help='Check the machine ID, UUID, scope, volume letter, IP, port and absolute TLS paths.';
    const c=windowsConfig(host.config(path));
    pass(id,expected);
    id='acl';expected='Private TLS and configuration files';help='Use fixed local paths without links. Limit ACLs to this user, SYSTEM and Administrators.';
    requireValid((await host.inspect([c.ca,c.cert,c.key])).private);
    pass(id,expected);
    id='tls';expected='Valid server key pair, SAN and client trust';help='Check PEM files, names, certificate dates and key pairing.';
    const tls=host.tls(c);
    pass(id,expected);
    id='disk';expected='Accessible fixed local volume';help='Choose an available fixed drive. Network drives are unsupported.';
    const sample=await host.collect(c);
    requireValid(usage(sample.disk?.total,sample.disk?.free).total!==null);
    pass(id,expected);
    checks.push({id:'cpu',state:sample.cpu?'skip':'warn',note:sample.cpu?'waiting':undefined,
      observed:sample.cpu?'Waiting for second sample':'Unavailable',
      expected:'CPU utilization',remediation:'Check two readings 30 seconds apart.'});
    if(usage(sample.ramTotal,sample.free).total!==null) pass('ram','Memory counters available');
    else checks.push({id:'ram',state:'warn',observed:'Unavailable',expected:'Memory counters',remediation:'Check guest memory counters.'});
    checks.push({id:'network',state:c.interface&&!sample.network?'warn':'skip',
      note:!c.interface?'optional':sample.network?'waiting':undefined,
      observed:!c.interface?'Not selected':sample.network?'Waiting for second sample':'Unavailable',
      expected:'Optional adapter rates',remediation:c.interface&&!sample.network?'Check the exact adapter name and link state.':''});
    return {checks,ready:{c,tls}};
  }catch{
    checks.push({id,state:'fail',observed:'Check failed',expected,remediation:help});
    return {checks,ready:null};
  }
}

export function windowsServer(c:Config,tls:ReturnType<typeof tlsFiles>,sample:()=>Promise<Sample>){
  const handle=windowsHandler(c,sample);
  const server=createServer({...tls,requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2',
    requestTimeout:10000,headersTimeout:10000},async(req,res)=>{
    res.setHeader('content-type','application/json');
    try {
      requireValid(req.method==='POST' && req.url==='/v1/storage');
      let body='';
      for await(const chunk of req){body+=chunk;requireValid(body.length<=4096);}
      res.end(JSON.stringify(await handle(JSON.parse(body))));
    }catch{res.writeHead(409).end('{}');}
  });
  server.maxConnections=8;
  return server;
}

async function main(){
  const [cmd,path]=process.argv.slice(2);
  requireValid((cmd==='preflight'||cmd==='serve') && path && process.argv.length===4);
  const [major,minor]=process.versions.node.split('.').map(Number);
  const result=await prepare(path,{
    supported:process.platform==='win32' && process.arch==='x64' && major===24 && minor!>=2 &&
      Number(release().split('.')[2])>=22000,
    inspect:files=>localQuery({files}),config:p=>JSON.parse(read(p).toString('utf8').replace(/^\uFEFF/,'')),
    tls:tlsFiles,collect
  });
  if(cmd==='preflight'){
    console.log(JSON.stringify({checkedAt:Date.now(),checks:result.checks}));
    if(!result.ready) process.exitCode=1;
    return;
  }
  requireValid(result.ready);
  const {c,tls}=result.ready;
  const server=windowsServer(c,tls,()=>collect(c));
  server.on('error',()=>{console.error('Cannot open the local telemetry listener. Check bind address and port.');process.exitCode=1;});
  server.listen(c.port,c.bind,()=>console.log('Read-only telemetry started. Keep this window open. Press Ctrl+C to stop.'));
}
if(import.meta.main ?? (!!process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))){
  main().catch(()=>{console.error('Windows agent unavailable. Run local preflight and check the command.');process.exitCode=1;});
}
