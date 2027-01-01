import {serviceSteps,signature,wireService} from './agent-service.js';
import { saveTemplates } from './agent-setup.js';
import { download } from './agent-life.js';
import { icon } from './icons.js';
import { send } from './login.js';
import { windowsHost, windowsPackage, scopeFor } from './machine-checks.js';

import { machineHref, configuration, escapeText as esc, localInstructions, localReport, renderChecks, steps, summary, templates } from './machine-checks.js';
const request=body=>send('POST','api/settings/machines',body);
const button=(key,title,primary=false)=>`<button type="button" class="btn${primary?' main':''}" data-step="${key}">${title}</button>`;
const option=(id,label,selected)=>`<option value="${esc(id)}" ${id===selected?'selected':''}>${esc(label)}</option>`;
const choice=(id,symbol,label,note)=>`<button type="button" class="join-choice" data-step="${id}">${icon(symbol)}<span><b>${label}</b><small class="sub">${note}</small></span></button>`;
const kinds={'bare-metal':'Bare metal',vm:'Virtual machine',lxc:'LXC',container:'Container'};
const standalone='@machine';
const date=t=>Number.isFinite(t)?new Date(t).toLocaleString():'Unknown';

// One page-local draft. Only ordinary registration fields survive navigation.
// No secrets, verification ticket, permission or fingerprint is kept here.
let draft;
export const hasDraft=()=>!!draft;
export function onboard(dialog,registry,done,mode='choose',machine) {
  const d=dialog('<div class="mc-form fields join"></div>');
  const box=d.firstElementChild, get=s=>box.querySelector(s);
  d.setAttribute('aria-labelledby','join-heading');
  let busy=false, adopting=true, expiry;
  d.addEventListener('close',()=>clearTimeout(expiry),{once:true});
  // Keep the UUID only inside this open wizard. Installation and adoption use separate inputs.
  const inputs=new Map();
  const action=id=>get('[data-step="'+id+'"]');
  function page(title,body,controls) {
    clearTimeout(expiry);
    box.innerHTML=`<h2 tabindex="-1" id="join-heading">${esc(title)}</h2>${body}
      <p class="bad" role="alert"></p><div class="acts">${controls}</div>`;
    d.scrollTop=0;
    get('h2').focus();
    if(action('cancel')) action('cancel').onclick=()=>d.close();
    for(const a of box.querySelectorAll('a:not([download])')) a.onclick=()=>d.close();
  }
  async function run(fn) {
    if(busy) return;
    busy=true;
    box.inert=true;
    d.oncancel=e=>e.preventDefault();
    try { await fn(); }
    catch(error) { get('[role=alert]').textContent=error.message; }
    finally { box.inert=false;d.oncancel=null;busy=false;get('h2').focus(); }
  }
  function choose(){
    page('Add machine',choice('new','system','New machine','Register a host or guest before installing Lemonade.')+
      choice('existing','cpu','Existing agent','Adopt a read-only agent without reinstalling it.')+
      choice('service','lemonade','Existing Lemonade server','Monitor a service first, with or without a machine.'),
      button('cancel','Cancel'));
    action('new').onclick=()=>identity({path:'new'});
    action('existing').onclick=()=>identity({path:'existing'});
    action('service').onclick=()=>{d.close();location.hash='#setup-monitor';};
  }
  function identity(values){
    const hosts=registry.rows.filter(m=>m.kind==='bare-metal');
    const adopt=values.path==='existing';
    page(adopt?'Adopt agent':'New machine',steps(1)+`<p class="sub"> Registration saves metadata only. Pairing is a separate decision.</p>
      <form class="fields">
        <label>Machine name<input name="name" required maxlength="64" value="${esc(values.name)}"></label>
        <label>Machine ID<input name="id" required maxlength="64" value="${esc(values.id)}">
          <small class="sub">Use the same permanent ID in the agent configuration. Use a new ID for replacement hardware.</small></label>
        <label>Operating system<select name="os">${['Linux','Windows','Other'].map(s=>option(s,s,values.os)).join('')}</select></label>
        <label data-windows hidden>Agent platform<select name="architecture">
          ${option('x64','Windows 11 x64',values.architecture)}
          ${option('other','ARM64 or other · register only',values.architecture)}</select></label>
        <p data-platform class="sub" role="status" hidden></p>
        <label>Machine type<select name="kind" required>${Object.entries(kinds).map(([k,t])=>option(k,t,values.kind)).join('')}</select></label>
        <label data-host>Parent host<select name="parent"><option value="">Unknown</option>${hosts.map(m=>option(m.id,m.name,values.parent)).join('')}</select></label>
      </form>`,button('back','Back')+button('draft','Save draft')+button('save','Register machine',true));
    const form=get('form'), kind=form.elements.kind;
    const os=form.elements.os;
    os.onchange=()=>{
      const linux=os.value==='Linux';
      const lxc=kind.querySelector('[value=lxc]');
      lxc.disabled=!linux;
      if(!linux&&kind.value==='lxc')kind.selectedIndex=-1;
      kind.onchange();
    };
    kind.onchange=()=>{
      get('[data-host]').hidden=kind.value==='bare-metal';
      const windows=windowsHost({os:os.value,kind:kind.value});
      get('[data-windows]').hidden=!windows;
      const compatible=windows&&form.elements.architecture.value==='x64';
      const enabled=compatible&&windowsPackage(registry);
      get('.join-progress').hidden=os.value!=='Linux'&&!enabled;
      const note=get('[data-platform]');
      note.hidden=os.value==='Linux';
      note.textContent=enabled?'Windows 11 x64 · Manual startup. You can finish after registration.':
        (compatible?'No verified Windows package. ':'')+'Register this machine and link a Lemonade instance. Standalone agents require a supported platform.';
    };
    form.elements.architecture.onchange=kind.onchange;
    os.onchange();
    const read=()=>({path:values.path,...Object.fromEntries(new FormData(form))});
    action('back').onclick=choose;
    action('draft').onclick=()=>{draft=read();d.close();done(registry,null,'Draft kept until this page is reloaded.');};
    action('save').onclick=()=>form.requestSubmit();
    form.onsubmit=e=>{
      e.preventDefault();
      const {id,name,os,kind,parent,architecture}=read();
      void run(async()=>{
        registry=await request({action:'add',revision:registry.revision,id:id.trim(),name:name.trim(),os,kind,parent:kind==='bare-metal'?'':parent,links:[]});
        machine=registry.rows.find(r=>r.id===id.trim());
        if(values===draft||id.trim()===draft?.id?.trim()) draft=undefined;
        done(registry,machine.id,'Machine registered. No agent access granted.');
        if(os==='Linux'||(windowsHost(machine)&&architecture==='x64'&&windowsPackage(registry)))prepare(adopt);
        else link(true);
      });
    };
  }
  function prepare(adopt=adopting){
    adopting=adopt;
    const info=registry.standalone?.[machine.id];
    const protectedLink=machine.links.some(link=>registry.instances.some(n=>n.node===link.node&&(n.reserved||n.production)));
    if(protectedLink||machine.pair){
      page('Protected connection',summary(machine)+'<p>This machine already has a managed or protected connection. No conversion or installation is available.</p>',button('cancel','Close'));
      return;
    }
    const linux=machine.os==='Linux', windows=windowsHost(machine);
    const pkg=windows?windowsPackage(registry):linux&&registry.packages?.[0];
    const supported=linux||(windows&&pkg);
    const available=supported&&info?.configured&&info.eligible&&!info.duplicate;
    const issue=info?.duplicate?'Duplicate UUID. Check cloned installations.':info?.configured?
      info.reason||'Check eligibility in Manage.':'No enrollment for this ID. Return here after provisioning.';
    page('Connect agent · '+machine.name,steps(2)+`<div class="join-layout"><div>
      <h3>${adopt?'Check the installed agent':'Assisted installation'}</h3>
      ${windows?`<p>Windows 11 x64 · Node.js 24.2 or newer in 24.x · Standard account</p>
        ${pkg?`<details class="join-package" open><summary>Windows x64 package · ${esc(pkg.version)}</summary>
          <p>${esc(pkg.filename)}</p>${signature(pkg)}
          <p>Archive SHA-256</p><code>${esc(pkg.sha256)}</code>
          ${window.isSecureContext&&crypto.subtle?button('download','Download archive'):'Use HTTPS to verify and download the archive.'}
          <p>Compare the signer and archive digest independently. Verify the detached signature before extracting into a new local directory.</p>
          <code>Get-FileHash -Algorithm SHA256 .\\${esc(pkg.filename)}</code>
          <p>Follow the signature verification steps in docs/windows-agent.md. Stop on any mismatch.</p></details>
          <p>${adopt?'Check the original archive. Keep the existing UUID, certificates and configuration.':'Prepare the server certificate and the trusted console CA on Windows before starting.'}</p>
          <div class="setup-choice">${button('switch',adopt?'Install a new agent':'Use an existing agent')}${button('report','Review preflight')}</div>
          <p class="${available?'sub':'warn'}">${available?'Enrollment found. Run diagnostics or verify both identities.':esc(issue)}</p>`:
          '<p class="warn">No verified Windows package. Ask the operator to configure a signed Windows build. Registration and linking are still available.</p>'}
        ${button('link-service','Link Lemonade')}`:linux?`<ol class="join-list">
        <li>Use Linux x64 and Node.js 24.2 or newer in the 24 series.</li>
        <li>${adopt?'Check the installed package and service account. Keep the existing UUID.':'Verify the package digest independently and install with an unprivileged account.'}</li>
        <li>Configure protocol 2, a unique agent UUID and mutual TLS. Use the local preflight with version 0.16.0 or later.</li>
      </ol>
      ${pkg?`<details class="join-package" ${adopt?'':'open'}><summary>Linux x64 package</summary><p>${esc(pkg.filename)}</p>${signature(pkg)}<p>SHA-256 · <code>${esc(pkg.sha256)}</code></p>
      ${window.isSecureContext&&crypto.subtle?button('download','Download archive'):'Open the console over HTTPS to verify the archive.'}
      <p class="sub">Compare SHA-256 with a trusted release operator before extraction. On each host use a fresh directory, separate from credentials.</p>
      <code>sha256sum ${esc(pkg.filename)}</code>
      <code>mkdir -m 750 agent-${esc(pkg.version)} &amp;&amp; tar --no-same-owner -xf ${esc(pkg.filename)} -C agent-${esc(pkg.version)} &amp;&amp; cd agent-${esc(pkg.version)} &amp;&amp; sha256sum --check SHA256SUMS</code>
      </details>${!adopt?serviceSteps(pkg):''}`:''}
      <div class="setup-choice">${button('switch',adopt?'Install a new agent':'Use an existing agent')}${button('report','Review preflight')}</div>
      <p class="${available?'sub':'warn'}">${available?'Enrollment found. Run a one-time check or verify the existing agent.':esc(issue)}</p>`:
      '<p>Standalone telemetry is unavailable for this machine type. You can still link a Lemonade service.</p>'}
      </div>${summary(machine)}</div>`,
      button('cancel','Finish later')+(supported?button('config','Configure agent',!available):'')+
      (available?button('diagnose','Diagnostics')+button('verify','Verify agent',true):''));
    if(linux)wireService(box,pkg);
    if(windows)action('link-service').onclick=()=>link();
    if(action('download'))action('download').onclick=()=>run(async()=>{
      await download({id:machine.id,revision:registry.revision,node:standalone},pkg);
      action('download').textContent='Digest checked · Download again';
    });
    if(supported){
      action('switch').onclick=()=>prepare(!adopt);
      action('config').onclick=()=>configure(inputs.get(adopt)??{mode:adopt?'existing':'guided',adopt});
      action('report').onclick=()=>{
        page('Local preflight · '+machine.name,steps(2)+localInstructions(windows),
          button('cancel','Finish later')+button('back','Back',true));
        localReport(box,windows);
        action('back').onclick=()=>prepare(adopt);
      };
    }
    if(available){
      action('diagnose').onclick=diagnostics;
      action('verify').onclick=verify;
    }
  }

  function configure(saved){
    const windows=windowsHost(machine);
    if(windows&&!windowsPackage(registry))return prepare(saved.adopt);
    adopting=saved.adopt;
    const configured=registry.standalone?.[machine.id]?.agentId;
    page('Configure agent · '+machine.name,steps(3)+configuration(machine,{...saved,agentId:configured??saved.agentId}),
      button('back','Back')+button('exit','Save and exit')+
      (!configured&&globalThis.crypto?.randomUUID?button('generate','Generate UUID'):'')+button('preview','Preview files',true));
    const fields=(trim=true)=>Object.fromEntries([...box.querySelectorAll('input[name],select[name]')].map(f=>[f.name,trim?f.value.trim():f.value]));
    const out=get('[data-preview]');
    function clear(){out.replaceChildren();get('[role=alert]').textContent='';}
    for(const f of box.querySelectorAll('input[name]'))f.oninput=clear;
    get('[name=mode]').onchange=clear;
    if(configured)get('[name=agentId]').readOnly=true;
    if(action('generate'))action('generate').onclick=()=>{
      clear();get('[name=agentId]').value=crypto.randomUUID();
    };
    const back=()=>{
      inputs.set(adopting,{...fields(false),adopt:adopting});
      prepare();
    };
    action('back').onclick=back;
    action('exit').onclick=()=>{
      const values={...fields(),adopt:saved.adopt};
      delete values.agentId;
      draft={path:'config',id:machine.id,revision:registry.revision,values};
      d.close();done(registry,machine.id,'Sensor choices saved until reload. Enter any unregistered UUID again.');
    };
    action('preview').onclick=()=>{
      clear();
      try{
        out.innerHTML=templates(machine,registry,fields())+(!windows&&!saved.adopt?serviceSteps(registry.packages?.[0]):'')+button('return','Return to prerequisites');
        if(!windows)wireService(out,registry.packages?.[0]);
        saveTemplates(out);
        localReport(out,windows);
        action('return').onclick=back;
        out.scrollIntoView({block:'start'});
      }catch(error){get('[role=alert]').textContent=error.message;}
    };
  }

  function diagnostics(){
    const paired=machine.pair?.node===standalone;
    const info=registry.standalone?.[machine.id];
    const allowed=!machine.pair?.suspended&&info?.configured&&info.eligible&&!info.duplicate;
    page('Diagnostics · '+machine.name,`<p>Check this agent once using the configured enrollment. No changes to trust, polling or history.</p>
      ${allowed?'':`<p class="warn">${machine.pair?.suspended?'Collection suspended. Check certificate revocation and use Verify & resume in Manage.':esc(info?.reason||'Review enrollment and identity in Manage.')}</p>`}
      <div role="status" data-checks></div>`,
      button('cancel','Close')+(!paired?button('back','Back'):`<a class="btn" href="${machineHref(machine.id,true)}">Manage agent</a>`)+
      (allowed?button('diagnose','Run diagnostics',true):''));
    if(!paired)action('back').onclick=()=>prepare();
    if(allowed)action('diagnose').onclick=()=>run(async()=>{
      const out=get('[data-checks]');
      out.replaceChildren();
      get('[role=alert]').textContent='';
      action('diagnose').textContent='Checking…';
      try{
        const report=await request({action:'diagnose',id:machine.id,revision:registry.revision});
        out.innerHTML=renderChecks(report);
      }finally{action('diagnose').textContent='Run diagnostics';}
    });
  }

  function verify(){
    void run(async()=>{
      action('verify').textContent='Checking…';
      get('[role=alert]').textContent='';
      try {
        const check=await request({action:'verify',revision:registry.revision,id:machine.id,node:standalone});
        review(check);
      } finally { if(action('verify'))action('verify').textContent='Verify agent'; }
    });
  }
  function review({proof,ticket,until}){
    if(proof.protocol!==2||!proof.fingerprint||!proof.agentId||!ticket)throw Error('Check the machine agent protocol and identity.');
    const windows=windowsHost(machine);
    const pkg=windows?windowsPackage(registry):registry.packages?.find(x=>x.version===proof.version);
    if(windows&&(!pkg||pkg.version!==proof.version||proof.target!=='win32-x64'||proof.scope!==scopeFor(machine.kind)))
      throw Error('Check Windows package, platform and measurement scope.');
    if(!Number.isFinite(until)||until<=Date.now())throw Error('Verification expired. Verify the agent again.');
    page('Review identity',steps(4)+`<p class="sub"> ${esc(machine.name)} · ${esc(machine.id)}</p>
      <dl class="mc-facts">${[['Agent UUID',proof.agentId],['Version',proof.version],['Scope',proof.scope],
        ['Certificate expiry',date(proof.expires)],['Certificate SHA-256',proof.fingerprint],
        ['Client SHA-256',proof.clientFingerprint||'Unknown'],['Client expiry',date(proof.clientExpires)]].map(([key,v])=>`<div><dt>${key}</dt><dd ${key.endsWith('SHA-256')?'data-pin':''}>${esc(v)}</dd></div>`).join('')}</dl>
      ${proof.scope==='unknown'?'<p class="warn">Unknown scope. The agent cannot report any machine metrics.</p>':''}
      <p>Confirm by ${esc(date(until))}. The console checks again before collecting telemetry.</p>
      <p>Obtain each public fingerprint independently from its owner. Use the local setup status or your PKI. Never paste a private key.</p>
      <div class="join-config">${['agent','console'].map(side=>`<label>Independent ${side} SHA-256<input name="${side}" maxlength="95" spellcheck="false" autocomplete="off"></label>`).join('')}</div>
      <label>Independently verified archive SHA-256 ${windows?'(required)':'(optional)'}<input name="packageDigest" maxlength="64" spellcheck="false" autocomplete="off"></label>
      <p class="sub">${windows?'Confirm the original signed Windows archive.':'Leave blank for an unknown archive.'} A certificate does not identify a build.</p>
      <p role="status" data-comparison></p>
      <label class="inline"><input type="checkbox"> I checked both identities and approve read-only telemetry.</label>`,
      button('cancel','Cancel')+button('back','Back')+button('confirm','Confirm pairing',true));
    action('back').onclick=()=>prepare();
    const accept=action('confirm');
    accept.disabled=true;
    const read=side=>get('[name='+side+']').value.trim().toLowerCase();
    const matches=(value,expected)=>/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/.test(value)&&value.replaceAll(':','')===expected;
    function compare(){
      const agent=read('agent'),client=read('console');
      const matched=matches(agent,proof.fingerprint)&&matches(client,proof.clientFingerprint);
      const digest=read('packageDigest');
      const invalid=(windows||digest)&&(!/^[a-f0-9]{64}$/.test(digest)||(pkg&&pkg.sha256!==digest));
      accept.disabled=!!invalid||!matched||!get('[type=checkbox]').checked;
      const status=get('[data-comparison]');
      status.textContent=invalid?'Check the archive SHA-256.':matched?'Both fingerprints match.':agent&&client?'Fingerprint mismatch. Stop and check both sources.':'';
      status.className=matched&&!invalid?'sub':'warn';
    }
    for(const input of box.querySelectorAll('input'))input.oninput=compare;
    const expired=()=>{
      prepare();
      get('[role=alert]').textContent='Verification expired. Verify the agent again.';
    };
    expiry=setTimeout(expired,until-Date.now());
    accept.onclick=()=>run(async()=>{
      clearTimeout(expiry);
      if(Date.now()>=until)return expired();
      try {
        const next=await request({action:'confirm',revision:registry.revision,id:machine.id,node:standalone,ticket,inventoryOnly:true,
          fingerprint:read('agent'),clientFingerprint:read('console'),packageDigest:read('packageDigest')||undefined});
        if(draft?.id===machine.id)draft=undefined;
        d.close();done(next,machine.id,'Machine paired. Allow two readings about 30 seconds apart for rates.');
      } catch(error) {prepare();throw error;}
    });
  }
  function link(registered=false){
    const taken=registry.rows.flatMap(m=>m.links);
    const free=registry.instances.filter(n=>!(machine.pair&&(n.production||n.reserved))&&!taken.some(l=>l.node===n.node||l.endpoint===n.endpoint));
    page('Link Lemonade · '+machine.name,`<p>${registered?'Machine registered. Link a service now or later.':'Keep this machine ID.'} Service readings remain separate. Existing links are preserved.</p>
      ${free.length?`<label>Instance<select>${free.map((n,i)=>option(i,n.name+' · '+n.node)).join('')}</select></label>`:'<p>No unassigned instances.</p>'}
      <a href="#setup-monitor">Monitor a new server</a>`,
      button('cancel',registered?'Done':'Cancel')+(free.length?button('link','Link instance',true):''));
    if(free.length) action('link').onclick=()=>run(async()=>{
      const {id,name,os,kind,parent,links}=machine;
      const {node,endpoint}=free[Number(get('select').value)];
      const result=await request({action:'edit',revision:registry.revision,id,name,os,kind,parent,links:[...links,{node,endpoint}]});
      d.close();done(result,id,'Lemonade linked. Agent permissions unchanged.');
    });
  }
  if(mode==='diagnostics') diagnostics();
  else if(mode==='resume'&&draft?.path==='config'){
    machine=registry.rows.find(row=>row.id===draft.id);
    if(!machine||machine.pair||registry.revision!==draft.revision){
      draft=undefined;
      d.close();done(registry,null,'Registration changed. Reopen the current machine to continue.');
    }else configure(draft.values);
  }
  else if(mode==='pair') prepare();
  else if(mode==='link') link();
  else if(mode==='resume'&&draft) identity(draft);
  else choose();
}
