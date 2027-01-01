import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { emptyMetrics } from '../../src/agent-inventory.ts';
import { StorageAgent } from '../../src/agent.ts';
import { parseAgent } from '../../src/agent-storage.ts';
import { windowsAgentPackage } from '../../src/agent-package.ts';

// Disposable certificates and a real loopback TLS listener, with no Lemonade workload.
export async function machineLab(url: string, upgrade=false, standalone=false, windows=false) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(),'grove-ui-')));
  function identity(name: string) {
    const key = join(root,name+'.key'), cert = join(root,name+'.crt');
    execFileSync('openssl',['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-nodes',
      '-days','1','-keyout',key,'-out',cert,'-subj','/CN='+name,'-addext','subjectAltName=IP:127.0.0.1',
      '-addext','basicConstraints=critical,CA:FALSE'],{stdio:'ignore'});
    return {key,cert};
  }
  const client=identity('console'), peer=identity('inventory');
  const node='alpha', machine='studio', agentId='1c810765-85d5-45a8-8462-d1dced91b45a';
  mkdirSync(join(root,'models--team--example'));
  const config=parseAgent({node,volume:'pool',view:root,shared:root,scope:'host',models:[]});
  const agent=new StorageAgent(config,async()=>{throw Error('No workloads');},{},machine);
  const calls:string[]=[];
  const server=createServer({cert:readFileSync(peer.cert),key:readFileSync(peer.key),ca:readFileSync(client.cert),
    requestCert:true,rejectUnauthorized:true},async(req,res)=>{
    let body='';
    for await (const chunk of req) body+=chunk;
    const input=JSON.parse(body);
    calls.push(input.action);
    const reply=standalone?{machine,agentId,protocol:2,scope:'vm',inventoryOnly:true,models:[],reads:false,moves:false,
      ...(windows?{target:'win32-x64',networkConfigured:false}:{}),
      at:Date.now(),version:windows?windowsAgentPackage().version:'0.15.0',
      metrics:{...emptyMetrics(),cpu:31,ramUsed:4*2**30,ramTotal:8*2**30,
        ...(windows?{diskUsed:32*2**30,diskTotal:128*2**30}:{rx:0})}}:await agent.handle(input);
    res.end(JSON.stringify(upgrade&&calls.length<=2?{...reply,version:'0.10.0'}:reply));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const endpoint='https://127.0.0.1:'+(server.address() as AddressInfo).port;
  const file=join(root,'candidates.json');
  writeFileSync(file,JSON.stringify([{...(standalone?{agentId}:{node,url}),machine,endpoint,ca:peer.cert,...client}]));
  return {file,calls,close(){
    server.close();
    server.closeAllConnections();
    rmSync(root,{recursive:true,force:true});
  }};
}
