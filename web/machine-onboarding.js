import { download } from './agent-life.js';
import { icon } from './icons.js';
import { send } from './login.js';

import { configuration, escapeText as esc, localInstructions, localReport, renderChecks, steps, summary, templates } from './machine-checks.js';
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
  let busy=false;
  const action=id=>get('[data-step="'+id+'"]');
  function page(title,body,controls) {
    box.innerHTML=`<h2 tabindex="-1" id="join-heading">${esc(title)}</h2>${body}
      <p class="bad" role="alert"></p><div class="acts">${controls}</div>`;
    d.scrollTop=0;
    get('h2').focus();
    if(action('cancel')) action('cancel').onclick=()=>d.close();
    for(const a of box.querySelectorAll('a')) a.onclick=()=>d.close();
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
        <label>Machine type<select name="kind">${Object.entries(kinds).map(([k,t])=>option(k,t,values.kind)).join('')}</select></label>
        <label data-host>Parent host<select name="parent"><option value="">Unknown</option>${hosts.map(m=>option(m.id,m.name,values.parent)).join('')}</select></label>
      </form>`,button('back','Back')+button('draft','Save draft')+button('save','Register machine',true));
    const form=get('form'), kind=form.elements.kind;
    kind.onchange=()=>{get('[data-host]').hidden=kind.value==='bare-metal';};
    kind.onchange();
    const read=()=>({path:values.path,...Object.fromEntries(new FormData(form))});
    action('back').onclick=choose;
    action('draft').onclick=()=>{draft=read();d.close();done(registry,null,'Draft kept until this page is reloaded.');};
    action('save').onclick=()=>form.requestSubmit();
    form.onsubmit=e=>{
      e.preventDefault();
      const {id,name,os,kind,parent}=read();
      void run(async()=>{
        registry=await request({action:'add',revision:registry.revision,id:id.trim(),name:name.trim(),os,kind,parent:kind==='bare-metal'?'':parent,links:[]});
        machine=registry.rows.find(r=>r.id===id.trim());
        if(values===draft||id.trim()===draft?.id?.trim()) draft=undefined;
        done(registry,machine.id,'Machine registered. No agent access granted.');
        prepare(adopt);
      });
    };
  }
  function prepare(adopt=true){
    const info=registry.standalone?.[machine.id];
    const linux=machine.os==='Linux';
    const available=linux&&info?.configured&&info.eligible&&!info.duplicate;
    const pkg=linux&&registry.packages?.[0];
    const issue=info?.duplicate?'Duplicate UUID. Check cloned installations.':info?.configured?
      info.reason||'Check eligibility in Settings.':'No enrollment for this ID. Return here after provisioning.';
    page('Connect agent · '+machine.name,steps(2)+`<div class="join-layout"><div>
      <h3>${adopt?'Check the installed agent':'Manual installation'}</h3>
      ${linux?`<ol class="join-list">
        <li>Use Linux x64 and Node.js 24.2 or newer in the 24 series.</li>
        <li>${adopt?'Check the installed package and service account. Keep the existing UUID.':'Verify the package digest independently and install with an unprivileged account.'}</li>
        <li>Configure protocol 2, a unique agent UUID and mutual TLS. Use the local preflight with version 0.16.0 or later.</li>
      </ol>
      ${pkg?`<details class="join-package"><summary>Linux x64 package</summary><p>Unsigned · ${esc(pkg.filename)}</p><p>SHA-256 · <code>${esc(pkg.sha256)}</code></p>
      ${window.isSecureContext&&crypto.subtle?button('download','Download archive'):'Open the console over HTTPS to verify the archive.'}</details>`:''}
      ${button('report','Review preflight')}
      <p class="${available?'sub':'warn'}">${available?'Enrollment found. Run a one-time check or verify the existing agent.':esc(issue)}</p>`:
      '<p>The standalone agent currently requires Linux x64. You can still link a Lemonade service.</p>'}
      </div>${summary(machine)}</div>`,
      button('cancel','Finish later')+(linux?button('config','Configure agent',!available):'')+
      (available?button('diagnose','Diagnostics')+button('verify','Verify agent',true):''));
    if(action('download'))action('download').onclick=()=>run(async()=>{
      await download({id:machine.id,revision:registry.revision,node:standalone},pkg);
      action('download').textContent='Digest checked · Download again';
    });
    if(linux){
      action('config').onclick=()=>configure({});
      action('report').onclick=()=>{
        page('Local preflight · '+machine.name,steps(2)+localInstructions(),
          button('cancel','Finish later')+button('back','Back',true));
        localReport(box);
        action('back').onclick=()=>prepare(adopt);
      };
    }
    if(available){
      action('diagnose').onclick=diagnostics;
      action('verify').onclick=verify;
    }
  }

  function configure(saved){
    const configured=registry.standalone?.[machine.id]?.agentId;
    page('Configure agent · '+machine.name,steps(3)+configuration(machine,{...saved,agentId:configured}),
      button('back','Back')+button('exit','Save and exit')+
      (!configured&&globalThis.crypto?.randomUUID?button('generate','Generate UUID'):'')+button('preview','Preview files',true));
    const fields=()=>Object.fromEntries([...box.querySelectorAll('input[name]')].map(f=>[f.name,f.value.trim()]));
    const out=get('[data-preview]');
    function clear(){out.replaceChildren();get('[role=alert]').textContent='';}
    for(const f of box.querySelectorAll('input[name]'))f.oninput=clear;
    if(configured)get('[name=agentId]').readOnly=true;
    if(action('generate'))action('generate').onclick=()=>{
      clear();get('[name=agentId]').value=crypto.randomUUID();
    };
    action('back').onclick=()=>prepare();
    action('exit').onclick=()=>{
      const values=fields();
      delete values.agentId;
      draft={path:'config',id:machine.id,revision:registry.revision,values};
      d.close();done(registry,machine.id,'Sensor choices saved until reload. Enter any unregistered UUID again.');
    };
    action('preview').onclick=()=>{
      clear();
      try{
        out.innerHTML=templates(machine,registry,fields())+button('return','Return to prerequisites');
        localReport(out);
        action('return').onclick=()=>prepare();
        out.scrollIntoView({block:'start'});
      }catch(error){get('[role=alert]').textContent=error.message;}
    };
  }

  function diagnostics(){
    const paired=machine.pair?.node===standalone;
    const info=registry.standalone?.[machine.id];
    const allowed=!machine.pair?.suspended&&info?.configured&&info.eligible&&!info.duplicate;
    page('Diagnostics · '+machine.name,`<p>Check this agent once using the configured enrollment. No changes to trust, polling or history.</p>
      ${allowed?'':`<p class="warn">${machine.pair?.suspended?'Collection suspended. Check certificate revocation and use Verify & resume in Settings.':esc(info?.reason||'Review enrollment and identity in Settings.')}</p>`}
      <div role="status" data-checks></div>`,
      button('cancel','Close')+(!paired?button('back','Back'):'<a class="btn" href="#settings-machines">Manage agent</a>')+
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
    page('Review identity',steps(4)+`<p class="sub"> ${esc(machine.name)} · ${esc(machine.id)}</p>
      <dl class="mc-facts">${[['Agent UUID',proof.agentId],['Version',proof.version],['Scope',proof.scope],
        ['Certificate expiry',date(proof.expires)],['Certificate SHA-256',proof.fingerprint],
        ['Client SHA-256',proof.clientFingerprint||'Unknown']].map(([key,v])=>`<div><dt>${key}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      ${proof.scope==='unknown'?'<p class="warn">Unknown scope. The agent cannot report any machine metrics.</p>':''}
      <p>Confirm by ${esc(date(until))}. The console checks again before collecting telemetry.</p>
      <label class="inline"><input type="checkbox"> I checked the fingerprint independently and approve read-only telemetry.</label>`,
      button('cancel','Cancel')+button('back','Back')+button('confirm','Confirm pairing',true));
    action('back').onclick=()=>prepare();
    const accept=action('confirm');
    accept.disabled=true;
    get('input').onchange=e=>{accept.disabled=!e.target.checked;};
    accept.onclick=()=>run(async()=>{
      try {
        const next=await request({action:'confirm',revision:registry.revision,id:machine.id,node:standalone,ticket,inventoryOnly:true});
        if(draft?.id===machine.id)draft=undefined;
        d.close();done(next,machine.id,'Machine paired. Allow two readings about 30 seconds apart for rates.');
      } catch(error) {prepare();throw error;}
    });
  }
  function link(){
    const taken=registry.rows.flatMap(m=>m.links);
    const free=registry.instances.filter(n=>!(machine.pair&&(n.production||n.reserved))&&!taken.some(l=>l.node===n.node||l.endpoint===n.endpoint));
    page('Link Lemonade · '+machine.name,`<p>Keep this machine ID and its telemetry. Service readings remain separate. Existing links are preserved.</p>
      ${free.length?`<label>Instance<select>${free.map((n,i)=>option(i,n.name+' · '+n.node)).join('')}</select></label>`:'<p>No unassigned instances.</p>'}
      <a href="#setup-monitor">Monitor a new server</a>`,
      button('cancel','Cancel')+(free.length?button('link','Link instance',true):''));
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
