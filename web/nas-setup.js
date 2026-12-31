import { send } from './login.js';
import { esc } from './resources.js';
import { sharesView } from './nas.js';

const progress = body => send('POST','api/settings/setup',body);
const dashboard = id => send('POST','api/settings/nas/dashboard',{action:'show', ...(id ? {id} : {})});
const button = (action,title,main=false) =>
  `<button type="button" class="btn${main?' main':''}" data-step="${action}">${title}</button>`;
const routes = [
  ['Existing Companion','Verify a configured appliance, even before adding any inference servers.'],
  ['Install on TrueNAS','Prepare the read-only Custom App and connect it to this console.'],
  ['Console and Companion together','Run the two services on the same NAS with separate storage and trust.'],
  ['SMB or NFS share','Use a folder mounted on a server without a Companion.'],
];
const roots = `<h2>Choose the model cache</h2>
  <ol><li>On the NAS, identify the actual cache directory. Use one stable pool ID per physical capacity pool and one root ID per cache.</li>
  <li>Give the dedicated service account list and traverse access only. Bind each allowed directory read-only at <code>/inventory/&lt;rootId&gt;</code>. Exclude snapshots, links and unrelated submounts.</li>
  <li>In the optional management portal, select the mounted roots and primary cache. An advertised share alone cannot be selected. Without a portal, use the configured roots.</li></ol>`;
const trust = `<h2>Connect the console</h2><ol>
  <li>Restrict the inventory listener to the console. Use a matching server certificate and a dedicated console client certificate for mutual TLS.</li>
  <li>Use <code>apps/truenas/providers.example.json</code> as a template. Set the appliance ID, HTTPS origin and local certificate paths. Mount the private provider file on the console and point <code>LEMON_GROVE_NAS</code> to its path inside the service.</li>
  <li>Restart the console after changing the provider file. Return here and verify inventory. Only enable telemetry if the Companion supports status reporting.</li></ol>
  <p class="sub">The optional portal uses a different administrator certificate and management network. Do not send private keys or API credentials through the browser.</p>`;
const mapping = `<h2>Connect servers later</h2>
  <p>Choose the same pool and root for each server sharing this cache. Record the path seen by the service account, protocol and direct, filtered or mixed view in the storage registry. Review the draft before saving.</p>
  <p class="sub">Registry changes do not mount folders, move files, select a download target or grant access. Check exclusions and local overrides before treating a missing name as a lost file.</p>
  <div class="acts"><a class="btn" href="#settings-storage">Review storage mappings</a><a class="btn" href="#setup">Add a server</a></div>`;

// A saved step is just a bookmark. Never restore an inventory, an approval or a selected appliance.
export async function nasSetup(root) {
  let draft, step=0, busy=false, device, configured=[], scan, timer;
  const get = selector=>root.querySelector(selector);
  root.innerHTML=`<a class="back" href="#setup">← Fleet setup</a>
    <div class="head"><h1>NAS setup</h1><a class="btn" href="#nas">NAS dashboard</a></div>
    <div role="status">Reading setup…</div><div class="fields" data-guide></div>`;
  const body=get('[data-guide]'), status=get('[role=status]');
  const report=(message,bad=false)=>{status.className=bad?'bad':'sub';status.textContent=message;};
  async function run(task) {
    if (busy) return;
    busy=true;
    body.inert=true;
    try { await task(); }
    catch (e) {
      if (!root.isConnected) return;
      report(e.message,true);
      if (!body.childElementCount) body.innerHTML=button('reload','Retry');
      status.scrollIntoView({block:'nearest'});
    } finally {busy=false;body.inert=false;}
  }
  function evidence() {
    if (!device) return `<p class="warn">No provider configured. Complete the console steps, then reload providers.</p>${trust}`;
    const d=device, id=d.id;
    const source=scan?.sources.find(s=>s.applianceId===id);
    const shares=scan?.shares.filter(s=>s.applianceId===id)??[];
    const ready=source?.status==='Ready' && shares.length>0 && !shares.some(s=>s.partial);
    const primary=d.status?.primary;
    return `<label>Appliance<select data-device>${configured.map(k=>`<option value="${esc(k)}" ${k===id?'selected':''}>${esc(k)}</option>`).join('')}</select></label>
      <dl class="wf-facts">
      <div><dt>Telemetry</dt><dd>${!d.enabled?'Inventory only':d.metricsLive?'Reporting':'Missing or delayed'}</dd></div>
      <div><dt>Management portal</dt><dd>${d.portal?`<a href="${esc(d.portal)}" target="_blank" rel="noopener noreferrer">Open separately</a> · browser access unverified`:'Optional · no link configured'}</dd></div>
      <div><dt>Primary cache</dt><dd>${esc(primary||'Not reported')}</dd></div></dl>
      <p>Read the configured Companions and associated inventory agents. This records a check in console history and does not change mounts, shares or permissions.</p>
      <div>${button('scan','Check read-only inventory',true)}</div>
      ${source?`<h2>${esc(id)} · ${esc(source.status)}</h2>
        <p class="${ready?'ok':'warn'}">${ready?'Inventory received. You can finish without any servers.':
          'Inventory incomplete. Check the service, client trust, allowed roots and report time before mapping.'}</p>
        ${primary&&!shares.some(r=>r.rootId===primary)?'<p class="warn">Primary cache absent from the returned roots. Verify the selection on the NAS.</p>':''}
        <small>Checked ${esc(new Date(scan.at).toLocaleString())}</small>${sharesView(shares)}`:
        '<p class="sub">Inventory has not been verified in this guide.</p>'}
      <details><summary>Review cache and trust requirements</summary>${roots}${trust}</details>`;
  }
  function paint() {
    let html='';
    if (!step) html=`<div class="setup-grid">${routes.map(([name,desc],i)=>
      `<article class="card fields"><h2>${name}</h2><p>${desc}</p><div>${button(i+1,'Choose '+name)}</div></article>`).join('')}</div>`;
    else if (step===4) html=`<h2>Mount on the server</h2>
      <p>Have the server administrator mount the SMB or NFS share and verify read access as the Lemonade service account. Keep credentials outside the registry.</p>
      <p>Without a Companion the share is a declaration. NAS health, capacity and repository counts are unavailable. With no server yet, save this step and return after adoption.</p>${mapping}`;
    else if (step===2 || step===3) html=`<h2>${step===3?'Install both services':'Prepare the Custom App'}</h2>
      <p>Use <code>apps/truenas/${step===3?'bundle':'companion'}.yaml</code> from your release. Follow the TrueNAS README for paths and service identity.</p>
      ${step===3?'<p>Use separate web and inventory certificates. Keep console data writable only by the console. Never share a live database between consoles.</p>':''}
      ${roots}${trust}${button(1,'Verify configured providers',true)}`;
    else html=`<h2>Verify the connection</h2>${evidence()}
      <div>${button(1,'Reload providers')}</div>${mapping}`;
    body.innerHTML=`<div class="${step?'card fields':'fields'}">${html}
      ${step?`<div class="acts wf-footer">${button(0,'Other options')}${button('save','Save and exit')}
        ${button('finish','Finish guide')}</div><small class="sub">Save just this step for 24 hours. Finishing clears the bookmark and does not change the provider configuration.</small>`:''}</div>`;
  }
  async function open(next,id) {
    clearTimeout(timer);
    scan=undefined;
    step=next;
    if (step===1) {
      device=undefined;
      body.innerHTML=button(1,'Retry')+button(0,'Other options');
      report('Reading configured providers…');
      ({configured,device}=await dashboard(id));
    }
    if (!root.isConnected) return;
    paint();
    report(step?'Read-only setup · changes to NAS configuration require the NAS administrator.':'Choose your starting point.');
  }
  async function load(){
    ({draft}=await progress({action:'nas-load'}));
    if (root.isConnected) await open(draft?.step??0);
  }
  body.onchange=e=>{if(e.target.matches('[data-device]')) void run(()=>open(1,e.target.value));};
  body.onclick=e=>{
    const action=e.target.closest('[data-step]')?.dataset.step;
    if (action===undefined) return;
    void run(async()=>{
      if (action==='reload') return load();
      if (action==='save'||action==='finish') {
        if (action==='save'||draft) await progress({action:action==='save'?'nas-save':'nas-discard',
          revision:draft?.revision??null,...(action==='save'?{step}:{})});
        if(root.isConnected) location.hash='#setup';
        return;
      }
      if (action!=='scan') return open(Number(action));
      report('Checking read-only inventories…');
      clearTimeout(timer);
      scan=undefined;
      paint();
      const start=performance.now();
      const result=await send('POST','api/settings/nas',{action:'refresh'});
      if (!root.isConnected) return;
      scan=result.snapshot;
      const oldest=Math.min(scan.at,...scan.shares.map(r=>r.at));
      const ttl=300000-Math.max(0,scan.at-oldest)-(performance.now()-start);
      const expire=()=>{
        scan=undefined;
        if(root.isConnected){paint();report('Inventory expired. Check again.',true);}
      };
      if (ttl<=0) return expire();
      timer=setTimeout(expire,ttl);
      paint();
      report('Check completed. Review the inventory status for this appliance.');
    });
  };
  await run(load);
}
