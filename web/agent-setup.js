// Public instructions only. Never send hostnames, file contents or sensor selections.
import { icon } from './icons.js';

export function destination(fields) {
  const host=fields.host.toLowerCase(), port=Number(fields.port);
  const ipv4=/^\d+(\.\d+){3}$/.test(host)&&host.split('.').every(n=>String(Number(n))===n&&Number(n)<=255);
  const dns=host.length<=253&&!/^[\d.]+$/.test(host)&&host.split('.').every(
    label=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  if(!(ipv4||dns)||host==='0.0.0.0'||new URL('https://'+host).hostname!==host)
    throw Error('Use an exact DNS hostname or IPv4 address, without a scheme, port or path.');
  if(!/^\d{4,5}$/.test(fields.port)||port<1024||port>65535)
    throw Error('Use a port between 1024 and 65535.');
  return {host,port};
}

export const sourceField=mode=>`<label>Certificate source<select name="mode">
  <option value="guided">Guided · dedicated issuers</option>
  <option value="enterprise" ${mode==='enterprise'?'selected':''}>Enterprise PKI · public requests</option>
  <option value="existing" ${mode==='existing'?'selected':''}>Already provisioned</option></select></label>`;

export function credentials(role,fields) {
  const dir=stage(role,fields);
  return fields.mode==='existing'?{ca:'/etc/grove/'+(role==='agent'?'console':'agent')+'-ca.pem',
    cert:'/etc/grove/'+role+'.pem',key:'/etc/grove/'+role+'.key'}:
    {ca:dir+'/peer-ca.pem',cert:dir+'/identity.pem',key:dir+'/identity.key'};
}
const stage=(role,f)=>'/etc/grove/identities/'+role+'-'+f.agentId;
const cmd=text=>`<code>node src/agent-setup.ts ${text}</code>`;
const both=fn=>['agent','console'].map(role=>`<div><b>${role==='agent'?'On the machine':'On the console host'}</b>${fn(role)}</div>`).join('');

export function setupGuide(fields,host) {
  if(fields.mode==='existing')return `<p>Keep existing identities and use their actual paths. Verify the agent SAN, both chains, expiry dates and independent SHA-256 fingerprints before pairing.</p>`;
  const mode=fields.mode==='enterprise'?'enterprise':'guided';
  const init=both(role=>{
    const dir=stage(role,fields);
    return cmd(`init ${dir} ${role} ${mode} ${host}`)+(mode==='enterprise'?cmd(`issue ${dir} CHAIN.pem ROOT.pem`):'')+
      cmd('status '+dir);
  });
  const trust=both(role=>cmd(`trust ${stage(role,fields)} OTHER-identity.pem OTHER-issuer.pem OTHER-ISSUER-SHA256`));
  return `<section class="setup-plan">
    <h3>${icon('key')} Set up mutual TLS</h3>
    <p>Run locally from the verified 0.17 package on each Linux x64 host with Node.js 24.2+ in the 24 series and OpenSSL 3. Use a private, owned <code>/etc/grove/identities</code> parent (0700). Keep each private key on its own host.</p>
    <details open><summary>1 · ${mode==='enterprise'?'Request certificates from your PKI':'Create dedicated identities'}</summary>
    <p>${mode==='enterprise'?'After init, submit only request.csr to the dedicated issuer. Replace CHAIN.pem and ROOT.pem with its public files before running issue.':'Each side issues its own certificate locally. Repeat status to resume a staged installation.'}</p>${init}</details>
    <details><summary>2 · Exchange public certificates</summary>
    <p>Transfer only identity.pem and issuer.pem to the opposite host through an authenticated channel. Replace OTHER-… with the peer files and its independently obtained issuer fingerprint. Verify both leaf fingerprints separately.</p>
    ${trust}<p>Repeat status on each side. Continue only when both report ready.</p></details>
    <details><summary>3 · Apply the configuration below</summary>
    <p>Check that the hostname resolves to the intended interface. Allow only the console. Use the local preflight before starting the service. When using containers, mount only the required runtime files read-only and adapt their paths.</p></details>
    </section>`;
}

export function renewalGuide(kind) {
  const role=kind==='server'?'agent':'console';
  return `<details class="setup-plan"><summary>Stage a replacement with the 0.17 helper</summary>
    <p>On the ${role} host, use a new absolute directory under a private 0700 parent. Substitute the current agent DNS name or IPv4 for HOST. Keep the approved files intact.</p>
    ${cmd(`init NEW_STAGE ${role} guided HOST`)}
    <p>For enterprise PKI use enterprise instead of guided and submit only request.csr.</p>
    ${cmd('issue NEW_STAGE CHAIN.pem ROOT.pem')}
    <p>For either mode, verify the unchanged peer’s public chain and issuer independently.</p>
    ${cmd('trust NEW_STAGE OTHER-identity.pem OTHER-issuer.pem OTHER-ISSUER-SHA256')}
    ${cmd('status NEW_STAGE')}
    <p>On the unchanged side, check the replacement leaf and issuer independently. Stage only new trust beside the existing setup.</p>
    ${cmd('trust EXISTING_STAGE NEW-identity.pem NEW-issuer.pem NEW-ISSUER-SHA256 NEW_TRUST_DIR')}
    <p>Use NEW_TRUST_DIR/peer-ca.pem as the CA on the unchanged side. Keep its key and certificate. For installations without a setup stage, follow the existing PKI procedure instead. Coordinate the reloads before review. If the check fails, restore the previous files locally if still valid and trusted.</p></details>`;
}

export function saveTemplates(root){
  for(const button of root.querySelectorAll('[data-file]')){
    button.onclick=()=>{
      const a=document.createElement('a');
      a.href=URL.createObjectURL(new Blob([button.previousElementSibling.textContent+'\n'],{type:'application/json'}));
      a.download=button.dataset.file;
      a.click();
      setTimeout(()=>URL.revokeObjectURL(a.href),30000);
    };
  }
}
