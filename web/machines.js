import {servicePanel,wireService} from './agent-service.js';
import { lifecyclePanel, lifecycleAction, activity } from './agent-life.js';
import { send } from './login.js';
import { machineHref, syncMachine, supportsAgent } from './machine-checks.js';
import { onboard, hasDraft } from './machine-onboarding.js';
import { icon } from './icons.js';

const esc = v => String(v).replace(/[&<>"']/g,c => `&#${c.charCodeAt(0)};`);
const call = body => send('POST','api/settings/machines',body);
const kinds = {'bare-metal':'Bare metal',lxc:'LXC',vm:'Virtual machine',container:'Container'};
const action = (id,label,primary=false) =>
  `<button type="button" class="btn${primary?' main':''}" data-mc="${id}">${label}</button>`;
const option = (v,label,current) => `<option value="${esc(v)}" ${v===current?'selected':''}>${esc(label)}</option>`;
const time = t => new Date(t).toLocaleString();
const facts = rows => `<dl class="mc-facts">${rows.map(([k,v])=>`<div${k==='Certificate SHA-256'?' class="mc-print"':''}><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
const quantity = (n,one,many) => n+' '+(n===1?one:many);
function equipment() {
  const rack = '<path fill="#77786d" d="M0 13 27 0h91L91 13Z"/><path fill="#272923" d="M91 13 118 0v15L91 28Z"/>'+
    '<rect y="12" width="92" height="16" rx="3" fill="#40413a"/><rect x="4" y="15" width="84" height="10" rx="2" fill="#1e201d"/>'+
    '<path d="M10 17v6" stroke="#fcd846" stroke-width="4"/><path d="M16 20h42" stroke="#858679" stroke-width="5" stroke-dasharray="1 3"/>'+
    '<circle cx="80" cy="20" r="2" fill="#fcd846"/>';
  return `<svg aria-hidden="true" viewBox="0 0 170 80"><g transform="translate(24 7)">${[36,18,0].map(y=>`<g transform="translate(0 ${y})">${rack}</g>`).join('')}</g></svg>`;
}
const hint = text => `<p class="mc-note">${icon('read')} ${esc(text)}</p>`;
function evidence(p) {
  return facts([['Inventory',quantity(p.count,'repository','repositories')],['Volume',p.volume],['Memory scope',p.scope],
    ['Reported',time(p.at)],...(p.fingerprint ? [['Agent version',p.version],['Certificate expires',time(p.expires)],
      ['Certificate SHA-256',p.fingerprint],['Client expires',p.clientExpires?time(p.clientExpires):'Unknown'],['Client SHA-256',p.clientFingerprint||'Unknown']] : [])]);
}

function editor(dialog, data, m, saved) {
  const claimed = new Set(data.rows.filter(r=>r!==m).flatMap(r=>r.links.map(l=>l.node)));
  const available = data.instances.filter(n=>!claimed.has(n.node));
  const links = m?.links || [];
  const matches = n => links.some(l=>l.node===n.node && l.endpoint===n.endpoint);
  const stale = links.some(l=>!available.some(n=>n.node===l.node && n.endpoint===l.endpoint));
  const hosts = data.rows.filter(r=>r.kind==='bare-metal' && r!==m);
  const d = dialog(`<form class="fields mc-form"><h2>${m?'Edit machine':'Add machine'}</h2>
    <p class="sub">Register a machine now, even before installing Lemonade. Linking instances is optional. This changes console metadata only.</p>
    <label>Name<input name="label" maxlength="64" required value="${esc(m?.name||'')}"></label>
    <label>Machine ID<input name="machineId" maxlength="64" required ${m?'readonly':''} value="${esc(m?.id||'')}">
    <span class="sub">Permanent ID. Letters, digits, underscores, dots and hyphens. Match the agent configuration.</span></label>
    <label>Operating system<select name="os" ${m?.pair?'disabled':''}>${['Linux','Windows','Other'].map(k=>option(k,k,m?.os)).join('')}</select></label>
    <p class="sub" data-platform hidden>Standalone telemetry supports Linux x64 and Windows 11 x64 PCs or VMs. Registration and linking are independent.</p>
    <label>Machine type<select name="kind" ${m?.pair?'disabled':''}>${Object.entries(kinds).map(([id,k])=>option(id,k,m?.kind)).join('')}</select></label>
    <label data-parent>Parent host<select name="parent"><option value="">Unknown</option>${hosts.map(h=>option(h.id,h.name,m?.parent)).join('')}</select></label>
    <fieldset><legend>Lemonade instances</legend>
    ${stale?'<p class="warn">Missing or changed instances will be detached. Check the addresses in Servers before linking replacements.</p>':''}
    ${available.map((n,i)=>`<label class="inline"><input type="checkbox" name="link" data-node="${esc(n.node)}" value="${i}" ${matches(n)?'checked':''}>${esc(n.name)} · ${esc(n.node)}</label>`).join('') || '<p class="sub">No unassigned instances. Add one under Servers or save without an instance.</p>'}
    </fieldset>
    <p role="alert" class="bad"></p><div class="acts"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn main">Save machine</button></div></form>`);
  const f = d.querySelector('form');
  const update = () => { d.querySelector('[data-parent]').hidden = f.elements.kind.value==='bare-metal'; };
  f.elements.os.onchange=()=>{d.querySelector('[data-platform]').hidden=f.elements.os.value==='Linux';};
  f.elements.os.onchange();
  f.elements.kind.onchange = update;
  update();
  f.onsubmit = async e => {
    e.preventDefault();
    const input = new FormData(f);
    const id = input.get('machineId').trim();
    const links = input.getAll('link').map(i=>({node:available[i].node,endpoint:available[i].endpoint}));
    const submit = f.querySelector('.main');
    submit.disabled = true;
    try {
      const result = await call({action:m?'edit':'add',revision:data.revision,id,name:input.get('label').trim(),
        kind:f.elements.kind.value,os:f.elements.os.value,parent:f.elements.kind.value==='bare-metal'?'':input.get('parent'),links});
      d.close();
      saved(result,id);
    } catch (error) { f.querySelector('[role=alert]').textContent = error.message; }
    finally { submit.disabled = false; }
  };
  return f;
}

function pair(dialog,data,m,target,saved) {
  const d = dialog('<div class="mc-form fields"></div>');
  const box = d.firstElementChild;
  const steps = ['Identify','Prepare','Verify','Review'];
  const base = {revision:data.revision,id:m.id,node:target.node};
  let check;
  function show(step) {
    const pages = [
      facts([['Machine',m.name],['Expected ID',m.id],['Lemonade instance',target.name],['Platform',m.os+' · '+kinds[m.kind]]])+
        hint('Pairing links the selected instance only. Other instances on this machine keep their permissions.'),
      `<p>Install the agent manually on ${esc(m.name)}. Configure its machine ID as <b>${esc(m.id)}</b> and node ID as <b>${esc(target.node)}</b>.</p>
      <p>${m.os==='Windows'?'Check the service identity and both NTFS and share permissions.':'Use a dedicated service identity and a read-only mount inside the selected environment.'}</p>
      <p>Verify the mutual TLS trust files, empty model list and disabled read and move grants.</p>
      <label class="inline"><input type="checkbox"> I checked the manual installation</label>`,
      `<p>Check the preconfigured agent for ${esc(target.name)}. The console will verify mutual TLS, machine identity, protocol, inventory age and permissions.</p>`,
      check ? evidence(check.proof)+hint('Inventory metadata only. File reads, moves and downloads are not granted. The console checks again on confirmation.')+
        `<p>Confirm by ${esc(time(check.until))}.</p><label class="inline"><input type="checkbox"> I verified the certificate fingerprint and approve inventory only for ${esc(m.name)}</label>` : ''
    ];
    box.innerHTML = `<h2 tabindex="-1">Pair agent · ${esc(m.name)}</h2><div class="mc-steps">${steps.map((s,i)=>`<span ${i===step?'aria-current="step"':''}>${i+1} ${s}</span>`).join('')}</div>
      ${pages[step]}<p class="bad" role="alert"></p><div class="acts">${action('cancel','Cancel')}${step?action('back','Back'):''}
      ${action('next',['Continue','Continue','Run checks','Confirm pairing'][step],true)}</div>`;
    box.querySelector('h2').focus();
    const next = box.querySelector('.main'), ack = box.querySelector('input');
    const cancel = box.querySelector('[data-mc=cancel]'), back = box.querySelector('[data-mc=back]');
    cancel.onclick = () => d.close();
    if (back) back.onclick = () => { check = null; show(step-1); };
    if (ack) { next.disabled = true; ack.onchange = () => { next.disabled = !ack.checked; }; }
    next.onclick = async () => {
      if (step < 2) return show(step+1);
      next.disabled = back.disabled = cancel.disabled = true;
      d.oncancel = e=>e.preventDefault();
      next.textContent = 'Checking…';
      try {
        if (step===2) {
          check = await call({...base,action:'verify'});
          show(3);
        } else {
          const result = await call({...base,action:'confirm',ticket:check.ticket,inventoryOnly:ack.checked});
          d.close();
          saved(result,m.id);
        }
      } catch (error) {
        show(2);
        box.querySelector('[role=alert]').textContent = error.message;
      } finally { d.oncancel = null; }
    };
  }
  show(0);
}

export async function machinesView(root,dialog,initialId='',onSelection=()=>{}) {
  root.innerHTML = '<div class="mc"><p role="status">Reading machines…</p></div>';
  const box = root.firstElementChild;
  let data, selected=initialId||undefined, query='', filter='all', tab='Overview';
  const reports = new Map();
  const status = () => box.querySelector('[role=status]');
  const choices = () => {
    const used = new Set(data.rows.flatMap(m=>m.links.map(l=>l.node)));
    const unassigned = data.instances.filter(n=>!used.has(n.node)).map(n=>({
      id:':'+n.node,name:n.name,kind:n.kind,links:[n],unassigned:true
    }));
    return [...data.rows,...unassigned];
  };
  const lookup = (link) => data.instances.find(n=>n.node===link.node && n.endpoint===link.endpoint);
  const agents = m => m.links.map(lookup).filter(Boolean);
  const state = m => m.pair?.suspended?'Suspended':m.pair?'Paired':agents(m).some(n=>n.legacy)?'Existing binding':m.unassigned?'Unassigned':'Not paired';
  function saved(result,id,msg) {
    if(!box.isConnected)return;
    data=result;
    if(id)selected=id;
    else if(!msg)selected=undefined;
    query=''; filter='all'; tab='Overview'; reports.clear(); render();
    if(id||!msg)syncMachine(selected,true);
    if(msg)status().textContent=msg;
    else status().innerHTML='Machine registry saved. Server settings unchanged. <a href="#setup">Continue fleet setup</a>';
  }
  async function refresh() {
    try {
      data=await call({action:'list'});
      reports.clear();
      if (box.isConnected) render();
    } catch (error) { status().textContent=error.message; }
  }
  function render() {
    const count=data.rows.length;
    box.innerHTML=`<div class="mc-row"><div><h2>Machine registry</h2><span class="sub">${count} registered · ${quantity(data.instances.length,'instance','instances')} · Revision ${data.revision}</span></div>
      <div class="acts">${action('refresh','Refresh')}${hasDraft()?action('resume','Resume draft'):''}${action('add','Add machine',true)}</div></div>
      <p role="status"></p><div class="mc-layout"><div><div class="fields"><input type="search" aria-label="Search machines" placeholder="Search machines" value="${esc(query)}">
      <select aria-label="Filter machines">${Object.entries({all:'All entries',paired:'With agent',free:'Unassigned instances'}).map(([v,t])=>option(v,t,filter)).join('')}</select></div>
      <div class="mc-list"></div></div><div class="mc-panel"></div></div>`;
    box.querySelector('input').oninput=e=>{query=e.target.value;list();};
    box.querySelector('select').onchange=e=>{filter=e.target.value;list();};
    list();
  }
  function list() {
    const entries=choices();
    const matches=entries.filter(m=>(filter==='all'||(filter==='free'?m.unassigned:m.pair||agents(m).some(n=>n.legacy))) &&
      [m.id,m.name,m.os,...agents(m).map(n=>n.name)].some(t=>t?.toLowerCase().includes(query.trim().toLowerCase())));
    const missing=selected!==undefined&&!entries.some(m=>m.id===selected);
    const active=selected===undefined?matches[0]:matches.find(m=>m.id===selected);
    if(active)selected=active.id;
    onSelection(selected);
    box.querySelector('.mc-list').innerHTML=matches.map(m=>`<button data-select="${esc(m.id)}" aria-pressed="${m===active}">${icon(m.kind||'system')}<span>${esc(m.name)}<small>${state(m)}</small></span></button>`).join('');
    const panel=box.querySelector('.mc-panel');
    if (!active) {
      panel.textContent=missing?'Requested machine unavailable. Select another machine or add one.':
        matches.length?'Selection hidden by filters. Select a matching entry or clear filters.':'No matching entries. Clear filters or add a machine.';
      return;
    }
    panel.innerHTML=`<div class="mc-banner">${equipment()}<div>${icon(active.kind||'system')}<h2>${esc(active.name)}</h2></div><p>${active.unassigned?'Unassigned Lemonade instance':esc(active.os+' · '+kinds[active.kind]+' · '+active.id)} · ${state(active)}</p></div>
    <div class="mc-tabs">${['Overview','Agent','Resources','Activity'].map(t=>`<button aria-pressed="${tab===t}" data-tab="${t}">${t}</button>`).join('')}</div><div class="mc-content">${content(active)}</div>`;
    wireService(panel,data.packages?.[0]);
    if (tab==='Activity'&&!active.unassigned) void activity(panel.querySelector('[data-events]'),active,call,data.revision);
  }
  function content(m) {
    if (tab==='Activity') return m.unassigned?'<p>Register the machine to keep agent history.</p>':
      '<h3>Agent activity</h3><div data-events>Reading history…</div><h3>Recent registry activity</h3>'+ (data.changes.filter(c=>c.what.split(' · ')[1]?.split(' ').includes(m.id)).map(c=>`<p>${esc(c.what)}<br><span class="sub">${esc(time(c.t))} · ${esc(c.who||'Administrator')}</span></p>`).join('')||'<p>No recorded changes.</p>');
    if (tab==='Resources') {
      const seen = new Set();
      const verified = data.rows.flatMap(r=>{
        const p=reports.get(r.pair?.node);
        if (!p?.fingerprint || r.kind!=='bare-metal' || p.scope!=='host' || !p.memoryTotal || seen.has(p.fingerprint) ||
            Date.now()-p.at>300000 || p.at-Date.now()>30000 || p.expires<=Date.now() || p.clientExpires<=Date.now()) return [];
        seen.add(p.fingerprint);
        return [p.memoryTotal];
      });
      return `<h3>Reported host memory</h3><p>${verified.length?(verified.reduce((s,n)=>s+n,0)/2**30).toFixed(1)+' GiB across '+quantity(verified.length,'reporting host','reporting hosts'):'No verified host totals'}</p>
        ${hint('Session snapshot. One report per registered bare metal identity. Guest limits are excluded. Host identity is declared by the administrator. Check inventory under Agent.')}
        <h3>Selected machine</h3>${agents(m).map(n=>lineReport(n)).join('')||'<p>No linked instance.</p>'}<p><a href="#settings-storage">Storage registry</a></p>`;
    }
    if(tab==='Agent'&&m.pair?.node==='@machine')return lifecyclePanel(m,data,agents(m))+servicePanel(m,data)+
      hint('Read-only machine telemetry. No storage or service permissions.')+
      `<div class="acts"><a class="btn" href="${machineHref(m.id)}">View telemetry</a>`+action('unpair','Forget pairing')+'</div>';
    if (tab==='Agent') return `${lifecyclePanel(m,data,agents(m))}
      ${m.pair?action('unpair','Forget pairing'):!m.unassigned&&supportsAgent(m)&&!agents(m).some(n=>n.production||n.reserved)?action('connect','Connect machine agent'):''}
      ${m.os==='Windows'&&!m.pair?'<p>Windows 11 x64 · Manual startup on a PC or VM. Machine telemetry is independent of Lemonade.</p>':
        agents(m).map(n=>agent(m,n)).join('')||'<p>Instance inventory is optional. Standalone telemetry requires machine enrollment.</p>'}
      ${hint('This page can only request inventory metadata. Existing permissions elsewhere are unchanged.')}`;
    return `<div class="mc-summary"><div>Agent<b>${state(m)}</b></div><div>Inventory<b>${agents(m).some(n=>reports.has(n.node))?'Checked':'Not checked'}</b></div><div>New grants<b>None</b></div></div>
      ${m.unassigned?hint('Register a machine or edit an existing one to link this instance.'):facts([['Machine ID',m.id],['Parent host',data.rows.find(h=>h.id===m.parent)?.name || (m.kind==='bare-metal'?'Not applicable':'Unknown')]])}
      <h3>Lemonade instances</h3>${m.links.map(l=>{
        const n=lookup(l);
        return `<p class="mc-row"><b>${esc(n?.name||l.node)}</b><span class="sub">${!n?'Detached · endpoint changed or missing':(n.online?'Online':'No fresh data')+(n.production?' · Production':'')}</span></p>`;
      }).join('')||'<p>No instances linked. Edit this machine to link a configured server.</p>'}
      <div class="acts">${m.unassigned?action('register','Register machine'):m.pair?(m.pair.node==='@machine'?action('edit','Edit machine'):''):action('edit','Edit machine')+action('remove','Remove')}
      ${action('agent','Agent details')}${m.unassigned?'':`<a class="btn" href="${machineHref(m.id)}">View telemetry</a>`}</div>`;
  }
  function lineReport(n) {
    const p=reports.get(n.node);
    return `<p><b>${esc(n.name)}</b></p>${p?evidence(p):'<p class="sub">No inventory checked in this view.</p>'}`;
  }
  function agent(m,n) {
    const legacy = n.legacy, linked = m.pair?.node===n.node;
    let control;
    if (legacy) control = '<p>Existing binding · Managed by file</p>';
    else if (n.reserved) return '<p>Reserved by the static configuration. Check the server address.</p>';
    else if (agents(m).some(a=>a.reserved)) return '<p>Static binding protected on this machine.</p>';
    else if (agents(m).some(a=>a.production)) return '<p>Production instance protected.</p>';
    else if (linked&&(m.pair.suspended||data.status[m.id].blocked)) return hint('Inventory blocked. Review console access and certificate status.');
    else if (m.unassigned) return '<p>Register this machine first.</p>';
    else if (n.candidate!==m.id) return `<p>${esc(n.name)} · No matching enrollment.</p>
      <details><summary>Prepare this agent</summary>
      ${facts([['Machine ID',m.id],['Node ID',n.node],['Platform',m.os+' · '+kinds[m.kind]]])}
      <ol><li>Install the matching agent and Node.js 24 manually. Use a dedicated account with read-only access to the inventory roots.</li>
      <li>Configure these IDs, an empty model list and disabled read and move grants. Check inventory locally.</li>
      <li>Provision mutual TLS and add a candidate to the private LEMON_GROVE_ENROLLMENT file. Check the exact server address and restart the console.</li></ol>
      <p class="sub">See docs/agent-onboarding.md in the release. Never paste private keys here.</p></details>`;
    else if (m.pair&&!linked) return '<p>This instance does not inherit the pairing.</p>';
    else control = linked?'<p>Inventory only · Verify the current certificate and report on demand.</p>':'';
    const op=legacy?'legacy':linked?'inspect':'pair';
    return `<div class="mc-agent">${lineReport(n)}${control}<button class="btn main" data-check="${op}" data-node="${esc(n.node)}">${op==='pair'?'Pair agent':'Check inventory'}</button></div>`;
  }
  box.onclick=async e=>{
    const button=e.target.closest('button');
    if (!button) return;
    const {mc,select,tab:next,check,node}=button.dataset;
    const m=choices().find(r=>r.id===selected);
    if(mc==='connect')return onboard(dialog,data,saved,'pair',m);
    if (button.dataset.life) {
      const current=data;
      const clear=()=>{reports.delete(m.pair?.node);list();};
      const save=result=>{
        if (data!==current) {void refresh();return;}
        data=result;reports.clear();tab='Agent';render();
        status().textContent='Agent decision saved. Server settings unchanged.';
      };
      return lifecycleAction(button.dataset.life,{m,instances:agents(m),data,call,dialog,save,clear,refresh});
    }
    if (select||next||mc==='agent') {
      selected=select||selected;
      if(select)syncMachine(selected,true);
      tab=select?'Overview':next||'Agent';
      list();
      box.querySelector(select?'.mc-list [aria-pressed=true]':'.mc-tabs [aria-pressed=true]')?.focus({preventScroll:true});
      return;
    }
    if (mc==='refresh') {button.disabled=true;await refresh();button.disabled=false;return;}
    if(mc==='add'||mc==='resume')return onboard(dialog,data,saved,mc==='resume'?'resume':'choose');
    if (mc==='edit'||mc==='register') {
      const form=editor(dialog,data,mc==='edit'?m:null,saved);
      if (mc==='register') {
        form.elements.label.value=m.name;
        form.elements.machineId.value=m.links[0].candidate||m.links[0].node;
        form.elements.kind.value=m.kind||'bare-metal';
        form.elements.kind.onchange();
        form.querySelectorAll('[name=link]').forEach(input=>{input.checked=input.dataset.node===m.links[0].node;});
      }
      return;
    }
    if (mc==='unpair'||mc==='remove') {
      const d=dialog(`<h2>${mc==='unpair'?'Forget pairing':'Remove machine'} · ${esc(m.name)}</h2>
        <p>${mc==='unpair'&&m.pair?.node==='@machine'?'This also deletes the machine telemetry history.':'Only console metadata will change.'} Servers, agent certificates and models are untouched.</p>
        <p role="alert" class="bad"></p><div class="acts"><button class="btn" data-cancel>Cancel</button>${action('yes','Confirm',true)}</div>`);
      d.querySelector('.main').onclick=async()=>{
        try { const result=await call({revision:data.revision,id:m.id,action:mc});d.close();saved(result,mc==='remove'?undefined:m.id); }
        catch(error){d.querySelector('[role=alert]').textContent=error.message;}
      };
    }
    if (check) {
      const target=agents(m).find(n=>n.node===node);
      if (check==='pair') return pair(dialog,data,m,target,saved);
      button.disabled=true;
      const snapshot=data;
      status().textContent='Checking inventory…';
      reports.delete(node);
      try {
        const report=await call({action:check,revision:data.revision,id:m.id,node,endpoint:target.endpoint});
        if (data!==snapshot) return;
        reports.set(node,report);
        if (check==='inspect') data.status[m.id].observation={accepted:true,version:report.version,expires:report.expires,checked:Date.now()};
        status().textContent='Inventory checked.';
      } catch (error) {
        if (data!==snapshot) return;
        if (check==='inspect') data.status[m.id].observation={error:error.message,checked:Date.now()};
        status().textContent=error.message;
      } finally {if (data===snapshot) list();}
    }
  };
  await refresh();
}
