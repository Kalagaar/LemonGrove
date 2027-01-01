import {createHash,createPublicKey,verify} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';
import type {AgentPackage} from './agent-package.ts';
import {Refused} from './settings.ts';

export function signedPackage(pkg:AgentPackage,key?:string,sig?:string):AgentPackage {
  if(key===undefined && sig===undefined) return pkg;
  try {
    if(!key || !sig) throw Error();
    const read=(file:string)=>{
      const stat=lstatSync(file);
      if(!stat.isFile() || stat.size>8192) throw Error();
      return readFileSync(file);
    };
    const pem=read(key).toString('utf8').trim();
    if(!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\n-----END PUBLIC KEY-----$/.test(pem)) throw Error();
    const pub=createPublicKey(pem),signature=read(sig);
    if(pub.asymmetricKeyType!=='rsa' || (pub.asymmetricKeyDetails?.modulusLength??0)<2048 ||
       !verify('sha256',pkg.bytes,pub,signature)) throw Error();
    const signer=createHash('sha256').update(pub.export({type:'spki',format:'der'})).digest('hex');
    return {...pkg,detached:{signer,signature:signature.toString('base64')}};
  } catch { throw Error('Check the configured agent release public key and detached signature'); }
}

const hash=/^[a-f0-9]{64}$/;
export function confirmDigest(value:unknown,version:string,packages:AgentPackage[]) {
  const pkg=packages.find(p=>p.version===version);
  if(typeof value!=='string' || !hash.test(value) || (pkg && value!==pkg.sha256))
    throw new Refused('Check the independently verified archive SHA-256');
  return {digest:value,source:pkg?.detached?'signed' as const:'operator' as const,digestAt:Date.now()};
}

export type ServiceReport={
  schema:1; machine:string; agentId:string; distro:'debian'|'ubuntu'; arch:'x64'; bootId:string;
  at:number; active:boolean; enabled:boolean; version:string|null; digest:string|null;
  previous:string|null; staged:string|null; phase:string;
  changedAt?:number;
};
const fields='schema machine agentId distro arch bootId at active enabled version digest previous staged phase'.split(' ');
const phases=['absent','staged','activating','installed','rolling-back','removing','removed'];
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const version=/^\d{1,6}\.\d{1,6}\.\d{1,6}$/;

export function readReport(input:unknown,machine:string,agentId:string,last?:ServiceReport):ServiceReport {
  const r=input as ServiceReport,now=Date.now();
  if(!r || typeof r!=='object' || Array.isArray(r) || Object.keys(r).length!==fields.length ||
    !fields.every(k=>Object.hasOwn(r,k)) || r.schema!==1 || r.machine!==machine || r.agentId!==agentId ||
    !uuid.test(agentId) || typeof r.bootId!=='string' || !uuid.test(r.bootId) ||
    !['debian','ubuntu'].includes(r.distro) || (last && last.distro!==r.distro) || r.arch!=='x64' ||
    !Number.isSafeInteger(r.at) || r.at<now-300000 || r.at>now+30000 || r.at<=(last?.at??0) ||
    typeof r.active!=='boolean' || typeof r.enabled!=='boolean' || !phases.includes(r.phase) ||
    ![r.version,r.previous,r.staged].every(v=>v===null || (typeof v==='string' && version.test(v))) ||
    (r.version===null ? r.digest!==null : typeof r.digest!=='string' || !hash.test(r.digest)) ||
    (r.phase==='installed' && !r.version) || (r.phase==='staged' && !r.staged) ||
    (['absent','removed'].includes(r.phase) && (r.active || r.enabled || r.version)))
    throw new Refused('Check the local service report, identity and timestamp');
  const ready=(v:ServiceReport)=>v.phase==='installed' && v.enabled && v.active;
  const changedAt=last && ready(last) && ready(r) && last.version===r.version && last.digest===r.digest ?
    last.bootId!==r.bootId?r.at:last.changedAt:undefined;
  return {...r,changedAt};
}
