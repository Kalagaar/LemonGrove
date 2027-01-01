import { renewalGuide } from './agent-setup.js';
import { windowsPackage } from './machine-checks.js';
import { icon } from './icons.js';

const esc = v=>String(v).replace(/[&<>"']/g,c=>`&#${c.charCodeAt(0)};`);
const date=t=>t?new Date(t).toLocaleString():'Not verified';
const button=(id,label,primary=false)=>`<button type="button" class="btn${primary?' main':''}" data-life="${id}">${label}</button>`;
const cancel='<button type="button" class="btn" data-cancel>Cancel</button>';
const note=t=>`<p class="mc-note">${icon('read')} ${esc(t)}</p>`;
const code=v=>`<code class="ag-print">${esc(v||'Not recorded')}</code>`;
const ack=t=>`<label class="inline"><input type="checkbox" required> ${esc(t)}</label>`;
const reason='<label>Reason for activity log<input name="reason" maxlength="160" placeholder="Optional · no secrets"></label>';
const eligible=(m,n)=>!m.unassigned && n && !n.production && !n.reserved && (!m.pair||m.pair.node===n.node);
const target=(m,instances)=>m.pair?.node==='@machine'?{node:'@machine'}:instances.some(n=>n.production||n.reserved)?null:instances.find(n=>eligible(m,n));
const severity=t=>!t?'':t<=Date.now()?'bad':t-Date.now()<=7*86400000?'bad':t-Date.now()<=30*86400000?'warn':'';
function expiry(t) {
  if (!t) return 'Not verified';
  const days=Math.ceil((t-Date.now())/86400000);
  const label=days<=0?'Expired':days<=7?'Urgent':days<=14?'Renew soon':days<=30?'Plan renewal':'Valid';
  return `<span class="${severity(t)}">${label}${days>0?' · '+days+'d left':''}</span><small>${esc(date(t))}</small>`;
}
const versions=(a,b,c)=>`<div class="ag-versions">${[['Approved',a],['Observed',b],['Available',c]].map(([k,v])=>
  `<div><small>${k}</small><strong>${esc(v||'Unknown')}</strong></div>`).join('')}</div>`;
import {localStatus,signature} from './agent-service.js';

const catalog=(m,data)=>m.os==='Windows'?[windowsPackage(data)]:m.os==='Linux'?data.packages:[];
export function lifecyclePanel(m,data,instances) {
  const n=target(m,instances), p=m.pair, [pkg,old]=catalog(m,data);
  const available=n&&pkg;
  if (!p&&m.os==='Windows')return '';
  if (!p) return available?`<div class="mc-row"><h3>Inventory agent</h3>${button('package','Prepare install',true)}</div>
    <p class="sub">Linux x64 · Node.js 24 · Manual installation · ${pkg?.detached?'Signed archive':'Unsigned lab package'}</p>`:
    n?note('No compatible agent package for this platform.'):'';
  const {observation:o,tls,configured,blocked}=data.status[m.id];
  const server=o?.expires??p.expires, client=tls?.clientExpires??p.clientExpires;
  const changed=tls&&tls.clientFingerprint!==p.clientFingerprint;
  const expired=[server,client].some(t=>t<=Date.now());
  const state=p.suspended?'Suspended':!configured?'Disconnected':blocked==='revoked'?'Certificate revoked':blocked?'Revocation pending':expired?'Certificate expired':
    changed?'Client review required':o?.error?'Check failed':o&&!o.accepted?'Review required':!o?'Verify agent':'Verified at last check';
  const update=available&&pkg.version.localeCompare(p.version,'en',{numeric:true})>0;
  const back=available&&old&&(old.version===p.previous||old.version===p.version);
  const mismatch=back&&(old.version===p.previous?p.previousDigest:p.digest);
  const conflict=mismatch&&mismatch!==old.sha256;
  const canCheck=configured&&n&&!p.suspended;
  return `<section class="ag-panel">
    <div class="mc-row"><div>${p.node==='@machine'?'<h3>Machine agent</h3><span class="sub">Protocol 2 · Read-only telemetry</span>':'<h3>Storage Agent</h3><span class="sub">Protocol 1 · Inventory only</span>'}</div>
    ${update?button('package','Review update',true):available?button('package','View package'):''}</div>
    ${versions(p.version,o?.version,available?pkg.version:null)}
    ${m.os==='Windows'?note('Manual startup. Suspending collection does not stop the Windows process.'):''}
    <div class="mc-row"><span class="${state==='Verified at last check'?'ok':'warn'}">${esc(state)}</span>
    ${canCheck?button('review','Review change',!!o&&!o.accepted):''}</div>
    <p class="sub">Last check · ${esc(date(o?.checked??p.checkedAt))}</p>
    ${o?.error?note(o.error):''}
    ${conflict?note('Previous archive digest differs from the original approval. Restore the verified archive.'):
      back?button('rollback',(p.version===old.version?'Reinstall approved version ':'Roll back to ')+esc(old.version)):p.previous?note('The previous archive is not configured. Keep the approved local backup.'):''}
    ${blocked?note('This server fingerprint is blocked. Install a replacement certificate before resuming or reviewing trust.'):''}
    <h3>Certificates</h3>
    ${[['Server',server],['Client',client],['CA bundle',tls?.caExpires]].map(([k,t])=>
    `<div class="ag-cert"><b>${k}</b><div>${expiry(t)}</div>${k==='CA bundle'?'':button(k.toLowerCase(),'Rotate '+k.toLowerCase())}</div>`).join('')}
    <details><summary>Trust details</summary><p>Paired ${esc(date(p.pairedAt))} · ${esc(p.agentId||p.node)}</p>
    Approved server SHA-256${code(p.fingerprint)}Approved client SHA-256${code(p.clientFingerprint)}
    Loaded client SHA-256${code(tls?.clientFingerprint)}
    <p class="sub">CA expiry is the earliest in the configured bundle. The server date refers to the last observed leaf.</p></details>
    <h3>Console access</h3><div class="acts">
    ${p.suspended?(configured?button('resume','Verify & resume'):''):button('suspend','Suspend')}
    ${blocked==='revoked'?'':blocked?button('revoked','Confirm CA revocation'):button('revoke','Record revocation request')}
    ${button('removal','Removal guide')}</div>
    </section>`;
}

export async function activity(panel,m,call,revision) {
  if (!panel) return;
  try {
    const {events}=await call({action:'history',revision,id:m.id});
    panel.innerHTML=events.map(e=>`<div class="ag-event"><b>${esc(e.action)} · ${esc(e.result)}</b>
      <span>${esc(e.from||'—')} → ${esc(e.to||'—')}</span>
      <small>${esc(date(e.t))} · ${esc(e.who)}</small>${e.reason?`<p>${esc(e.reason)}</p>`:''}</div>`).join('')||'<p>No agent activity yet.</p>';
  } catch(e) { panel.textContent=e.message; }
}

const instructions={
  suspend:['Suspend checks','Block console requests until an explicit, verified resume. The service stays running.'],
  resume:['Verify & resume','Allow a fresh mTLS check. If a pin changed, resume review requests only. Collection remains blocked until approval.'],
  revoke:['Record revocation request','Request revocation separately from the issuing CA. This blocks the approved server fingerprint locally, including after forgetting.'],
  revoked:['Confirm CA revocation','Record independent CA confirmation. The certificate stays blocked even after rollback.'],
  removal:['Manual removal','Stop the local agent, disable its service and remove only its binaries. Preserve models and data. Handle certificates through the CA. Forget the association separately.'],
  server:['Rotate server certificate','Generate a new key on the agent. Install the certificate and restart the agent locally. Reload the console if its trusted CA changed. Compare the new fingerprint independently before approval.'],
  client:['Rotate client certificate','Replace the console client credentials locally. Update agent trust if required. Restart the console in a maintenance window, sign in again and check the new fingerprint independently.']
};

export async function download(base,pkg) {
  const response=await fetch('api/settings/machines',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({...base,action:'package',version:pkg.version,digest:pkg.sha256,
      ...(pkg.target==='win32-x64'?{target:pkg.target}:{})})});
  if (!response.ok) throw Error((await response.json()).error||'Archive unavailable');
  const bytes=new Uint8Array(await response.arrayBuffer());
  const digest=await crypto.subtle.digest('SHA-256',bytes);
  const hex=Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
  if (hex!==pkg.sha256||bytes.length!==pkg.size) throw Error('Package integrity check failed');
  const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob([bytes],{type:'application/x-tar'}));
  a.download=pkg.filename;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),30000);
}

export async function lifecycleAction(op,{m,instances,data,call,dialog,save,clear,refresh}) {
  const packages=catalog(m,data),windows=m.os==='Windows';
  const node=m.pair?.node??target(m,instances)?.node;
  const base={revision:data.revision,id:m.id,node};
  const d=dialog('<div class="fields mc-form"></div>');
  const box=d.firstElementChild;
  const show=(title,body,controls='')=>{
    box.innerHTML=`<h2 tabindex="-1">${esc(title)} · ${esc(m.name)}</h2>${body}
      <p class="bad" role="alert"></p><div class="acts">${cancel}${controls}</div>`;
    box.querySelector('[data-cancel]').onclick=()=>d.close();
    box.querySelector('h2').focus();
  };
  const error=e=>{box.querySelector('[role=alert]').textContent=e.message;};
  const bind=(id,fn,confirm=false)=>{
    const b=box.querySelector('[data-life="'+id+'"]');
    if (!b) return;
    const c=confirm&&box.querySelector('input[type=checkbox]');
    if (c) {b.disabled=true;c.onchange=()=>{b.disabled=!c.checked;};}
    b.onclick=async()=>{
      if (c&&!c.checked) return;
      const all=[...box.querySelectorAll('button')];
      const enabled=all.filter(x=>!x.disabled);
      all.forEach(x=>x.disabled=true);
      d.oncancel=e=>e.preventDefault();
      try { await fn(); }
      catch (e) { error(e); }
      finally { d.oncancel=null;enabled.forEach(x=>x.disabled=false); }
    };
  };
  let saved=false;
  const commit=async(action,extras={})=>{
    const reason=box.querySelector('[name=reason]')?.value.trim()||'';
    const result=await call({...base,action,reason,...extras});
    saved=true;
    d.close(); save(result);
  };
  if(op==='service'){
    show('Import local status',`<p>Run locally on this machine with the trusted helper.</p>
      ${code('node agent-service.ts status > service.json')}
      <label>Service report<input type="file" accept=".json,application/json"></label>
      <p>Use a report less than five minutes old. Only the local service state is recorded.</p>
      ${ack('I checked the machine identity and local status. No permissions will change.')}`,button('import','Record status',true));
    bind('import',async()=>{
      const report=await localStatus(box.querySelector('input[type=file]').files[0],m);
      if(d.open)await commit('serviceReport',{report});
    },true);
    return;
  }
  async function review(){
    clear();
    d.addEventListener('close',()=>{if (!saved) void refresh();},{once:true});
    show('Review change','<p>Checking mutual TLS and agent identity…</p>');
    const r=await call({...base,action:'review'});
    if (!d.open) return;
    const p=r.proof,kind=r.kind;
    if (kind==='unchanged') {
      show('No changes',note('The approved identity and version match. Check the machine overview for readings.'));
      return;
    }
    if((op==='server'||op==='client')&&kind!==op){
      show('Unexpected change',note('The observed change does not match the selected certificate. Check both identities and review the change separately.'));
      return;
    }
    const cert=kind==='server'||kind==='client',rollback=kind==='rollback';
    const pkg=packages[rollback?1:0];
    const historical=rollback&&!m.pair.previousDigest;
    const allowed=cert||pkg&&pkg.version===p.version&&(!rollback||
      (m.pair.previous===p.version&&(historical||m.pair.previousDigest===pkg.sha256)));
    const fp=kind==='server'?p.fingerprint:p.clientFingerprint;
    const approval=cert?
      `<p>Approved ${kind} SHA-256</p>${code(kind==='server'?m.pair.fingerprint:m.pair.clientFingerprint)}
      <p>Observed ${kind} SHA-256</p>${code(fp)}
      <label>Independent SHA-256<input name="fingerprint" maxlength="95" autocomplete="off"></label>
      ${note('Only this certificate will be approved. Review any remaining changes separately.')}`:
      allowed?`<p>Expected archive SHA-256</p>${code(pkg.sha256)}${signature(pkg)}${note('Verify the installed archive independently. Agent version alone does not establish provenance.')}`:
      note('No eligible verified package for this version. Restore the approved build locally and check again.');
    show('Review '+kind,versions(m.pair.version,p.version,packages[0]?.version)+approval+reason+
      (allowed?ack((cert?'I compared the certificate independently':historical?'I independently verified this historical archive for first approval':'I verified the installed package and its digest')+' and approve read-only reporting.'):'')+
      `<p class="sub">Confirm by ${esc(date(r.until))}. The console will check again.</p>`,
      button('reject','Reject')+(allowed?button('approve','Approve '+kind,true):''));
    const ticket=r.ticket;
    bind('reject',()=>commit('reject',{ticket}));
    bind('approve',()=>commit('approve',{ticket,inventoryOnly:true,verified:!cert,rollback,historical,digest:pkg?.sha256,
      fingerprint:box.querySelector('[name=fingerprint]')?.value}),true);
  }
  if (op==='review') {try {await review();} catch(e){error(e);}return;}
  if (op==='package'||op==='rollback') {
    const pkg=packages[op==='rollback'?1:0];
    const title=op==='rollback'?'Manual rollback':m.pair?'Review package':'Prepare install';
    const secure=window.isSecureContext&&crypto.subtle;
    const next=m.pair&&!m.pair.suspended&&data.status[m.id].configured;
    show(title,`<p>${esc(pkg.filename)} · ${pkg.size} bytes</p>
      ${signature(pkg)}${note((windows?'Windows 11':'Linux')+' x64 · Node.js 24 · Read only')}
      <p>SHA-256</p>${code(pkg.sha256)}
      <ol><li>Compare the digest with a trusted source. Check SHA256SUMS after extraction in a fresh directory.</li>
      <li>Preserve the current archive, machine ID and certificates. ${windows?'Use a standard user and start manually.':'Install manually as a dedicated service with read-only mounts.'}</li>
      <li>Restart the local agent. ${m.pair?'Review changes and verify reporting.':'Configure mutual TLS and use Pair agent.'}</li></ol>
      <p class="sub">Machine ${esc(m.id)} · Node ${esc(node)} · See docs/agent-package.md</p><p role="status"></p>`,
      (secure?button('download','Download archive',true):note('Open the console over HTTPS to verify and download the archive.'))+(next?button('review','Review installed version'):''));
    bind('download',async()=>{
      if (!crypto.subtle) throw Error('A secure browser context is required for digest verification');
      await download(base,pkg);
      box.querySelector('[role=status]').textContent='SHA-256 matched. Download requested.';
    });
    bind('review',review);
    return;
  }
  const [title,desc]=instructions[op];
  const guide=['removal','server','client'].includes(op);
  const next=guide&&op!=='removal'&&!m.pair.suspended&&data.status[m.id].configured;
  const assisted=!windows&&m.pair?.node==='@machine'&&(op==='server'||op==='client');
  if(assisted)box.classList.add('join');
  show(title,note(windows&&op==='removal'?'Stop the manual process. Preserve the credentials and archive until revocation and rollback decisions are complete.':desc)+(assisted?renewalGuide(op):'')+(guide?'':reason+ack(op==='revoked'?'I verified the CA decision independently.':
    op==='revoke'?'I submitted the request to the CA and understand the local block.':'Confirm '+title.toLowerCase()+'.')),
    guide?next?button('review','Review certificate',true):'':button('confirm',title,true));
  bind('review',review);
  bind('confirm',()=>commit(op,{confirmed:true}),true);
}

function identities(data){
  return (data?.rows??[]).filter(m=>m.pair?.node==='@machine').map(m=>{
    const p=m.pair, status=data.status?.[m.id]??{};
    const {configured,blocked,observation:o,tls}=status;
    const end=Math.min(p.expires??Infinity,p.clientExpires??Infinity,tls?.caExpires??Infinity);
    const warning=blocked?'Certificate blocked':!configured?'Enrollment unavailable':p.suspended?'Collection suspended':
      tls&&p.clientFingerprint!==tls.clientFingerprint?'Client review required':
      o&&!o.accepted?'Check identity':end<=Date.now()?'Expired':end<=Date.now()+14*86400000?'Renew soon':'';
    return {m,p,status,end,warning};
  });
}
export const certificateAlerts=data=>identities(data).filter(x=>x.warning).length;

export function certificateCenter(data,dialog,call,save,refresh){
  const entries=identities(data).sort((a,b)=>a.end-b.end);
  const items=entries.map(({m,p,status,warning},index)=>{
    const {configured,tls,observation}=status;
    const canReview=configured&&!p.suspended;
    return `<section class="setup-plan" data-cert="${index}">
      <div class="mc-row"><h3>${esc(m.name)}</h3><span class="warn">${esc(warning)}</span></div>
      <p class="sub">${esc(m.id)} · Approved identities · last check ${esc(date(observation?.checked??p.checkedAt))}</p>
      ${[['Agent',p.expires,'server'],['Console',p.clientExpires,'client'],['CA bundle',tls?.caExpires]].map(([label,t,op])=>
        `<div class="cert-line"><b>${label}</b><div>${expiry(t)}</div>${op&&canReview?button(op,'Renew '+label.toLowerCase(),t&&t-Date.now()<=14*86400000):''}</div>`).join('')}
      <details><summary>Trust details</summary>
      <p>Approved agent SHA-256</p>${code(p.fingerprint)}
      <p>Approved console SHA-256</p>${code(p.clientFingerprint)}
      <p>Loaded console SHA-256 · ${esc(date(tls?.clientExpires))}</p>${code(tls?.clientFingerprint)}
      <p>Last observed agent expiry · ${esc(date(observation?.expires))}</p>
      <p class="sub">CA bundle shows the earliest expiry in the console trust file. Verify the agent trust file locally.</p></details>
      <div class="acts">${canReview?button('review','Review change')+button('suspend','Suspend'):
        configured?button('resume','Verify & resume',true):''}</div></section>`;
  }).join('');
  const d=dialog(`<div class="fields mc-form join cert-center"><h2 id="cert-title">Certificates</h2>
    <p>Machine telemetry only. Static inventory and instance connections are managed separately.</p>
    ${items||'<p>No machine agents paired yet. Connect a machine to track both certificates.</p>'}
    <div class="acts"><button class="btn" data-close>Close</button></div></div>`);
  d.setAttribute('aria-labelledby','cert-title');
  d.querySelector('[data-close]').onclick=()=>d.close();
  for(const b of d.querySelectorAll('[data-life]'))b.onclick=()=>{
    const {m}=entries[Number(b.closest('[data-cert]').dataset.cert)];
    d.close();
    void lifecycleAction(b.dataset.life,{m,instances:data.instances,data,call,dialog,
      save:next=>save(next,m.id),refresh,clear:()=>{}});
  };
}
