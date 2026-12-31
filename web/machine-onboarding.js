import { download } from './agent-life.js';
import { icon } from './icons.js';
import { send } from './login.js';

const esc=value=>String(value??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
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
    page(adopt?'Adopt agent':'New machine',`<p class="sub">1 · Identity. Registration saves metadata only. Pairing is a separate decision.</p>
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
    const available=machine.os==='Linux'&&info?.configured&&info.eligible;
    const pkg=machine.os==='Linux'&&registry.packages?.[0];
    const platform=machine.os==='Linux'?'Use Node.js 24 on Linux x64. Check the architecture before installing. ARM is not supported by this package.':
      'Standalone telemetry currently requires Linux x64. You can register this machine and monitor Lemonade separately.';
    page('Connect agent · '+machine.name,`<p class="sub">2 · ${adopt?'Check the installed agent':'Manual installation'} · ${esc(machine.os)} · ${esc(kinds[machine.kind])}</p>
      ${machine.os==='Linux'?`<ol><li>${platform}</li>
      <li>Use protocol 2, machine ID <b>${esc(machine.id)}</b> and a unique agent UUID. Match the scope to the host or guest.</li>
      <li>Configure mutual TLS and the matching entry in <code>LEMON_GROVE_ENROLLMENT</code> outside this browser. Restart the console after changing that file.</li></ol>
      ${pkg?`<details><summary>Linux x64 package</summary><p>Unsigned · ${esc(pkg.filename)}</p><p>SHA-256 · <code>${esc(pkg.sha256)}</code></p>
      ${window.isSecureContext&&crypto.subtle?button('download','Download archive'):'Open the console over HTTPS to verify the archive.'}
      <p class="sub">Check the digest independently before installation.</p></details>`:''}
      <p class="sub">See docs/machine-telemetry.md. No Lemonade server, model directory or write access required.</p>
      ${available?'':`<p class="warn">${info?.configured?esc(info.reason||'Check eligibility in Settings.'):
        'No enrollment for this ID. Finish later and return to Machines after provisioning.'}</p>`}`:`<p>${platform}</p>`}`,
      button('cancel','Finish later')+(available?button('verify','Verify agent',true):''));
    if(action('download'))action('download').onclick=()=>run(async()=>{
      await download({id:machine.id,revision:registry.revision,node:standalone},pkg);
      action('download').textContent='Digest checked · Download again';
    });
    if(available) action('verify').onclick=()=>run(async()=>{
      action('verify').textContent='Checking…';
      try {
        const check=await request({action:'verify',revision:registry.revision,id:machine.id,node:standalone});
        review(check);
      } finally { if(action('verify'))action('verify').textContent='Verify agent'; }
    });
  }
  function review({proof,ticket,until}){
    if(proof.protocol!==2||!proof.fingerprint||!proof.agentId||!ticket)throw Error('Check the machine agent protocol and identity.');
    page('Review identity',`<p class="sub">3 · ${esc(machine.name)} · ${esc(machine.id)}</p>
      <dl class="mc-facts">${[['Agent UUID',proof.agentId],['Version',proof.version],['Scope',proof.scope],
        ['Certificate expiry',date(proof.expires)],['Certificate SHA-256',proof.fingerprint],
        ['Client SHA-256',proof.clientFingerprint||'Unknown']].map(([key,v])=>`<div><dt>${key}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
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
        d.close();done(next,machine.id,'Read-only machine telemetry paired.');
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
  if(mode==='pair') prepare();
  else if(mode==='link') link();
  else if(mode==='resume'&&draft) identity(draft);
  else choose();
}
