// Local operator tool. Never imported by the agent service or by the console.
import { execFileSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto';
import { closeSync, constants, fstatSync, linkSync, lstatSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isIPv4 } from 'node:net';
import { dirname, join, resolve } from 'node:path';

type Spec={role:'agent'|'console';mode:'guided'|'enterprise';host:string};
type Bundle={chain:string;issuer:string};
class Refusal extends Error {}
function requireThat(value:unknown,message:string):asserts value {
  if (!value) throw new Refusal(message);
}
function spec(role:string,mode:string,host:string):Spec {
  requireThat((role==='agent'||role==='console') && (mode==='enterprise'||mode==='guided'),'Check role and issuance mode.');
  requireThat(isIPv4(host) || (host.length<=253 && !/^[0-9.]+$/.test(host) &&
    host.split('.').every(s=>/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(s)) &&
    new URL('https://'+host).hostname===host.toLowerCase()),'Use the exact agent DNS name or IPv4 address.');
  return {role,mode,host:host.toLowerCase()};
}
const present=(file:string)=>!!lstatSync(file,{throwIfNoEntry:false});
function privateDirectory(path:string) {
  const stat=lstatSync(path);
  requireThat(realpathSync(path)===path && stat.isDirectory() && stat.uid===process.getuid!() &&
    (stat.mode&0o777)===0o700,'Use an owned, canonical 0700 directory.');
}
function read(path:string,privateFile=false) {
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const s=fstatSync(fd);
    requireThat(s.isFile() && s.size>0 && s.size<=131072 && (!privateFile ||
      (s.uid===process.getuid!() && (s.mode&0o077)===0 && s.nlink===1)),'Check file size, type and permissions.');
    return readFileSync(fd,'utf8');
  } finally { closeSync(fd); }
}
const write=(file:string,value:string)=>writeFileSync(file,value,{mode:0o600,flag:'wx',flush:true});
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const fingerprint=(cert:X509Certificate)=>cert.fingerprint256.replaceAll(':','').toLowerCase();
function openssl(cwd:string,args:string[],fd?:number) {
  try {
    execFileSync('/usr/bin/openssl',args,{cwd,timeout:10000,env:{LANG:'C',PATH:'/usr/bin:/bin'},
      stdio:fd===undefined?'ignore':['ignore','ignore','ignore',fd]});
  } catch { throw new Refusal('OpenSSL failed. Check OpenSSL 3, file access, certificate chain and purpose.'); }
}
function parse(text:string) {
  const blocks=text.match(/-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g);
  requireThat(blocks && blocks.length<=6 && blocks.join('').replace(/\s/g,'')===text.replace(/\s/g,''),
    'Supply only PEM certificates, leaf first. Keep keys local.');
  return blocks.map(b=>new X509Certificate(b));
}
function validate(tmp:string,b:Bundle,role:Spec['role'],host:string,key?:string) {
  const chain=parse(b.chain), roots=parse(b.issuer);
  const leaf=chain[0]!,root=roots[0]!,server=role==='agent';
  requireThat(roots.length===1 && root.ca && root.checkIssued(root) && root.verify(root.publicKey),
    'Supply a single dedicated self-signed root.');
  requireThat(!chain.slice(1).concat(root).some(c=>c.publicKey.equals(leaf.publicKey)),
    'Keep leaf and issuer keys separate.');
  const now=Date.now();
  for (const [i,c] of chain.entries()) {
    const parent=chain[i+1]??root;
    requireThat(c.ca===(i>0) && c.checkIssued(parent) && c.verify(parent.publicKey) &&
      fingerprint(c)!==fingerprint(root),'Check leaf, intermediate order and issuer.');
  }
  requireThat([...chain,root].every(c=>c.validFromDate.getTime()<=now && c.validToDate.getTime()>now),
    'Certificate expired or not yet valid. Check both clocks.');
  requireThat(leaf.keyUsage?.length===1 && leaf.keyUsage[0]===(server?'1.3.6.1.5.5.7.3.1':'1.3.6.1.5.5.7.3.2'),
    'Use a single explicit serverAuth or clientAuth role.');
  if (server) requireThat(isIPv4(host)?leaf.checkIP(host):leaf.checkHost(host,{subject:'never',wildcards:false}),
    'The server SAN must match the exact agent host.');
  if (key) requireThat(leaf.checkPrivateKey(createPrivateKey(key)),'The issued certificate does not match the local key.');
  const file=join(tmp,randomBytes(12).toString('hex'));
  write(file,leaf.toString());
  write(file+'.root',root.toString());
  if (chain.length>1) write(file+'.chain',chain.slice(1).map(c=>c.toString()).join('\n'));
  openssl(tmp,['verify','-auth_level','2','-purpose',server?'sslserver':'sslclient','-trusted',file+'.root',
    ...(chain.length>1?['-untrusted',file+'.chain']:[]),file]);
  return {fingerprint:fingerprint(leaf),expires:leaf.validToDate.getTime(),
    issuerFingerprint:fingerprint(root),issuerExpires:root.validToDate.getTime()};
}

function generate(dir:string,s:Spec) {
  const server=s.role==='agent',purpose=server?'serverAuth':'clientAuth';
  const extensions=['basicConstraints=critical,CA:FALSE','keyUsage=critical,digitalSignature',
    'extendedKeyUsage='+purpose,...(server?['subjectAltName='+(isIPv4(s.host)?'IP:':'DNS:')+s.host]:[])];
  const key=()=>generateKeyPairSync('ec',{namedCurve:'prime256v1'}).privateKey.export({format:'pem',type:'pkcs8'}).toString();
  write(join(dir,'identity.key'),key());
  openssl(dir,['req','-new','-sha256','-key','identity.key','-subj','/CN=Grove '+s.role,
    ...extensions.flatMap(e=>['-addext',e]),'-out','request.csr']);
  if(s.mode==='enterprise') return;
  // Anonymous file descriptor for a single-use issuer. No CA key survives in the stage.
  const path=join(dir,'temporary');
  const fd=openSync(path,'wx+',0o600);
  try {
    unlinkSync(path);
    writeFileSync(fd,key());
    const issuer='/proc/self/fd/3';
    openssl(dir,['req','-x509','-new','-key',issuer,'-days','730','-sha256','-subj','/CN=Grove '+s.role+' '+randomBytes(12).toString('hex'),
      '-addext','basicConstraints=critical,CA:TRUE,pathlen:0','-addext','keyUsage=critical,keyCertSign,cRLSign','-out','issuer.pem'],fd);
    write(join(dir,'extensions'),extensions.join('\n')+'\n');
    openssl(dir,['x509','-req','-in','request.csr','-CA','issuer.pem','-CAkey',issuer,'-days','365','-sha256',
      '-set_serial','0x'+randomBytes(16).toString('hex'),'-extfile','extensions','-out','identity.pem'],fd);
    unlinkSync(join(dir,'extensions'));
  } finally { closeSync(fd); }
}

function location(path:string) {
  requireThat(path===resolve(path) && path!=='/','Use a canonical absolute stage path.');
  privateDirectory(dirname(path));
}
function fresh(path:string,prepare:(dir:string)=>void) {
  const temp=mkdtempSync(join(dirname(path),'.grove-new-'));
  try {
    prepare(temp);
    requireThat(!present(path),'Choose a new stage directory.');
    renameSync(temp,path);
  } finally { if (present(temp)) rmSync(temp,{recursive:true}); }
}
function metadata(dir:string,s:Spec) {
  const key=createPrivateKey(read(join(dir,'identity.key'),true));
  const publicKey=createPublicKey(key).export({format:'pem',type:'spki'}).toString();
  return JSON.stringify({...s,publicKey:hash(publicKey),request:hash(read(join(dir,'request.csr')))});
}
function pair(dir:string,peer:boolean):Bundle {
  return {chain:read(join(dir,peer?'peer.pem':'identity.pem')),issuer:read(join(dir,peer?'peer-ca.pem':'issuer.pem'))};
}

// Create each file with a no-replace link. A retry can only complete the same public bundle.
function publish(tmp:string,dir:string,b:Bundle,peer:boolean) {
  const record=peer?'.trust':'.issue';
  const entries=[[record,JSON.stringify([hash(b.chain),hash(b.issuer)])],
    [peer?'peer.pem':'identity.pem',b.chain],[peer?'peer-ca.pem':'issuer.pem',b.issuer]] as const;
  const existing=present(join(dir,record));
  for (const [name,value] of entries) {
    const path=join(dir,name);
    if (present(path)) requireThat(existing && read(path)===value,'Different staged files. Use a new directory.');
  }
  for(const [name,value] of entries) {
    const path=join(dir,name);
    if (!present(path)) {
      const file=join(tmp,name);
      write(file,value);
      linkSync(file,path);
    }
    requireThat(read(path)===value,'Staged material changed.');
  }
}
function checkRecord(dir:string,b:Bundle,peer:boolean) {
  requireThat(read(join(dir,peer?'.trust':'.issue'))===JSON.stringify([hash(b.chain),hash(b.issuer)]),
    'Staged certificates changed. Check the original files.');
}

function setup(args:string[]) {
  const [action,dir,...params]=args;
  requireThat(dir && ((action==='init' && params.length===3) || (action==='status' && !params.length) ||
    (action==='issue' && params.length===2) || (action==='trust' && [3,4].includes(params.length))),
    'Use init STAGE ROLE MODE HOST, issue STAGE CHAIN ROOT, trust STAGE CHAIN ROOT ROOT_SHA256 [NEW_TRUST_DIR] or status STAGE.');
  location(dir);
  const tmp=mkdtempSync(join(dirname(dir),'.grove-check-'));
  try {
    if (action==='init') {
      const s=spec(params[0]!,params[1]!,params[2]!);
      if (!present(dir)) fresh(dir,temp=>{
        generate(temp,s);
        write(join(temp,'.stage'),metadata(temp,s));
        if (s.mode==='guided') {
          const b=pair(temp,false);
          validate(tmp,b,s.role,s.host,read(join(temp,'identity.key'),true));
          write(join(temp,'.issue'),JSON.stringify([hash(b.chain),hash(b.issuer)]));
        }
      });
    }
    privateDirectory(dir);
    const record=read(join(dir,'.stage'));
    const saved=JSON.parse(record);
    const s=spec(saved.role,saved.mode,saved.host);
    requireThat(metadata(dir,s)===record,'Key or request changed. Use a new stage.');
    if (action==='init') requireThat(JSON.stringify(s)===JSON.stringify(spec(params[0]!,params[1]!,params[2]!)),
      'Stage has a different identity. Use a new directory.');
    const key=read(join(dir,'identity.key'),true);
    if (action==='issue') {
      requireThat(s.mode==='enterprise','Only enterprise stages accept issued certificates.');
      const b=pairInput(params);
      validate(tmp,b,s.role,s.host,key);
      publish(tmp,dir,b,false);
    }
    if (!present(join(dir,'.issue'))) {
      requireThat(s.mode==='enterprise' && action!=='trust' && !present(join(dir,'identity.pem')) &&
        !present(join(dir,'issuer.pem')),'Complete local issuance first.');
      return {...s,state:'csr',local:null,peer:null};
    }
    const b=pair(dir,false);
    checkRecord(dir,b,false);
    const local=validate(tmp,b,s.role,s.host,key);
    const peerRole=s.role==='agent'?'console':'agent';
    const verifyPeer=(other:Bundle)=>{
      const peer=validate(tmp,other,peerRole,s.host);
      requireThat(peer.issuerFingerprint!==local.issuerFingerprint &&
        !parse(other.issuer)[0]!.publicKey.equals(parse(b.issuer)[0]!.publicKey) &&
        !parse(other.chain)[0]!.checkPrivateKey(createPrivateKey(key)),'Use distinct roles, keys and dedicated roots.');
      return peer;
    };
    const separate=params[3];
    const target=separate??dir;
    if (action==='trust') {
      const other=pairInput(params);
      const peer=verifyPeer(other);
      requireThat(peer.issuerFingerprint===params[2],'Check the independent issuer SHA-256 fingerprint.');
      if (separate!==undefined) {
        location(separate);
        requireThat(dirname(separate)===dirname(dir) && separate!==dir,'Use a new sibling trust directory.');
        if (!present(separate)) fresh(separate,temp=>publish(tmp,temp,other,true));
        else {
          privateDirectory(separate);
          requireThat(present(join(separate,'.trust')) && !present(join(separate,'.stage')),'Use a separate trust directory.');
          checkRecord(separate,other,true);
        }
      } else publish(tmp,dir,other,true);
    }
    if (!present(join(target,'.trust'))) {
      requireThat(!present(join(target,'peer.pem')) && !present(join(target,'peer-ca.pem')),'Unrecognized trust files.');
      return {...s,state:'issued',local,peer:null};
    }
    const other=pair(target,true);
    checkRecord(target,other,true);
    return {...s,state:'ready',local,peer:verifyPeer(other)};
  } finally { rmSync(tmp,{recursive:true,force:true}); }
}

function pairInput(params:string[]):Bundle {
  const pem=(file:string)=>parse(read(file)).map(c=>c.toString().trim()+'\n').join('');
  return {chain:pem(params[0]!),issuer:pem(params[1]!)};
}

if (import.meta.main ?? (!!process.argv[1] && resolve(process.argv[1])===fileURLToPath(import.meta.url))) {
  try {
    process.umask(0o077);
    const [major,minor]=process.versions.node.split('.').map(Number);
    requireThat(process.platform==='linux' && process.arch==='x64' && major===24 && minor!==undefined && minor>=2,
      'Use Linux x64 and Node.js 24.2+ in 24.x.');
    console.log(JSON.stringify(setup(process.argv.slice(2))));
  } catch (e) {
    console.error(e instanceof Refusal?e.message:'Setup failed. Check stage ownership, inputs and file permissions. Retry with the same arguments or use a new stage.');
    process.exitCode=1;
  }
}
