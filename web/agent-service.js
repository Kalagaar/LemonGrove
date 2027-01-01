import { escapeText as esc } from './machine-checks.js';

export function signature(pkg){
  const s=pkg.detached;
  return s?`<p>Detached signature verified · RSA SHA-256</p><p>Compare the signer with an independent release channel.</p>
    <code class="ag-print">${esc(s.signer)}</code><a class="btn" download="${esc(pkg.filename)}.sig" href="data:application/octet-stream;base64,${esc(s.signature)}">Download signature</a>`:
    '<p class="warn">Unsigned lab package. Permanent installation requires a verified release signature.</p>';
}

const cmd=action=>`<code>node agent-service.ts ${esc(action)}</code>`;
export function serviceSteps(pkg){
  if(!pkg)return '';
  const file=pkg.filename+' '+pkg.filename+'.sig';
  return `<details class="join-package svc"><summary>Permanent service · Debian / Ubuntu</summary>
    <label>Target platform<select data-platform>
      <option value="">Check requirements</option><option>Debian · x64</option><option>Ubuntu · x64</option><option value="other">Other OS or architecture</option>
    </select></label>
    <p data-platform-note role="status">Requires systemd and Node.js 24.2 or later in the 24 series.</p>
    <div hidden data-plan><p>Use a trusted local copy of agent-service.ts as root. Provision the locked lemon-grove-agent account, machine.json and an independently trusted release-public.pem under /etc/grove.</p>
      <p>1 · Check the resolved Node.js path. It must be /usr/bin/node, /usr/local/bin/node or /opt/node24/bin/node.</p>
      <code>node -p "process.execPath"</code>
      <p>Verify the signature and preview the service plan.</p>${cmd('plan '+file)}
      <p>2 · Preserve the original archive and credentials. Stop any previous manual instance before activation.</p>
      ${cmd('stage '+file+' --apply')}${cmd('activate --apply')}
      <p>3 · Check locally. If systemd is still settling, retry only the status check. After pairing, import a successful report in Manage → Agent.</p>${cmd('status > service.json')}
    </div></details>`;
}

export function wireService(root,pkg){
  const select=root.querySelector('[data-platform]');
  if(!select)return;
  select.onchange=()=>{
    const other=select.value==='other';
    root.querySelector('[data-plan]').hidden=!select.value||other||!pkg.detached;
    root.querySelector('[data-platform-note]').textContent=other?'Unsupported for permanent installation. Keep the machine registered.':
      !select.value?'Requires systemd and Node.js 24.2 or later in the 24 series.':
      !pkg.detached?'Installation blocked. Ask the release operator for a signed archive.':
      'Confirm systemd, Node.js 24.2+ in 24.x and x64 on the target. Only a successful local plan permits staging.';
  };
}

export function servicePanel(m,data){
  if(m.os!=='Linux'||m.links.some(l=>data.instances.some(n=>n.node===l.node&&(n.reserved||n.production))))return '';
  const r=m.service,p=m.pair,info=data.standalone?.[m.id],latest=info?.latest;
  const fresh=r&&Date.now()-r.at<=300000;
  const match=p.digest&&p.digest===r?.digest&&p.version===r?.version;
  const pending=['activating','rolling-back','removing'].includes(r?.phase);
  const observed=info?.eligible&&latest&&!latest.error&&Date.now()-latest.t<90000&&latest.t>=r?.at;
  const samples=observed&&latest.previousAt>=r.at?'Two recent readings':observed?'First reading received':'Waiting for fresh telemetry';
  const state=!r?'No local report':!fresh?'Report expired':pending?'Recovery required':
    r.phase!=='installed'?r.phase:!r.active?'Stopped':!r.enabled?'Automatic start off':
    !p.digest?'Archive unconfirmed':!match?'Check approved version and digest':!info?.eligible?'Reporting unavailable':samples;
  const actions=pending?['recover']:r?.phase==='removed'||r?.phase==='absent'?[]:[
    ...(r?.staged?['activate','unstage']:[]),...(r?.version?[r.active?'stop':'start',r.enabled?'disable':'enable',...(r.previous?['rollback']:[]),'remove']:[])];
  return `<section class="svc"><div class="mc-row"><h3>Local service</h3><button class="btn" data-life="service">Import status</button></div>
    <p role="status"><b>${esc(state)}</b> · Operator report</p>
    ${r?`<p class="sub">${esc(r.distro)} x64 · ${esc(new Date(r.at).toLocaleString())} · ${esc(r.phase)}</p>
      <div class="mc-summary"><div>Service<b>${r.active?'Running':'Inactive'}</b></div><div>At boot<b>${r.enabled?'Enabled':'Disabled'}</b></div><div>Selection<b>${esc(r.version||'None')}</b></div></div>
      <p>Staged · ${esc(r.staged||'None')}　Previous · ${esc(r.previous||'None')}</p>
      <p>${r.changedAt?'Changed boot ID reported · '+esc(new Date(r.changedAt).toLocaleString()):'Boot change unconfirmed. Import active, enabled reports before and after a planned reboot.'}</p>
      <p class="sub">Authenticated telemetry · ${esc(samples)}. Refresh after 30 seconds. Local reports cannot approve changes.</p>`:
      '<p class="sub">For an existing manual installation, keep the original archive for recovery. Check service status locally before making changes.</p>'}
    <p class="sub">Archive · ${!p.digest?'Unknown':p.source==='signed'?'Signed release matched at approval':'Operator confirmed'}${p.digestAt?' · '+esc(new Date(p.digestAt).toLocaleString()):''}</p>
    <details class="join-package"><summary>Local controls and recovery</summary>
      <p>On the machine, use the independently trusted helper. Check current status before each change.</p>${cmd('status > service.json')}
      ${fresh?actions.map(a=>`<p>${({enable:'Enable automatic start only',unstage:'Cancel staging and keep the verified files',start:'Start the service',stop:'Stop runtime only',disable:'Disable automatic start only',remove:'Stop and remove the unit. Identity and console pairing are retained.',activate:'Enable and start the staged build',rollback:'Restore the previous managed build, then review separately',recover:'Resolve the interrupted transaction before continuing'})[a]}</p>${cmd(a+' --apply')}`).join(''):'Import a fresh report to see applicable steps.'}
      <p>Suspending polling, forgetting the pairing and revoking a certificate are separate console decisions.</p>
    </details>
    ${!pending?serviceSteps(data.packages?.[0]):''}</section>`;
}

export async function localStatus(file,m){
  if(!file||file.size>4096)throw Error('Choose a status JSON file up to 4 KiB.');
  let r;
  try {r=JSON.parse(await file.text());}catch{throw Error('Invalid status file.');}
  const keys='schema machine agentId distro arch bootId at active enabled version digest previous staged phase'.split(' ');
  if(!r||r.machine!==m.id||r.agentId!==m.pair.agentId||r.schema!==1||
    Object.keys(r).length!==keys.length||keys.some(k=>!Object.hasOwn(r,k)||r[k]!==null&&typeof r[k]==='object'))
    throw Error('Check the local status format, machine and UUID. Never upload configuration or credentials.');
  return r;
}
