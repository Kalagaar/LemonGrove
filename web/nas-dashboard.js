import { send } from './login.js';
import { icon } from './icons.js';
import { sharesView, reconciliation, historyView } from './nas.js';

const esc = v => String(v).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const date = t => t ? esc(new Date(t).toLocaleString()) : 'No observation';
const num = (v,unit='') => v == null ? 'Unknown' : v.toLocaleString('en-US',{maximumFractionDigits:2})+unit;
const bytes = v => v == null ? 'Unknown' : v >= 2**40 ? num(v/2**40,' TiB') : num(v/2**30,' GiB');
const uptime = n => n == null ? 'Uptime unknown' : 'Up '+Math.floor(n/86400)+'d '+Math.floor(n%86400/3600)+'h';
const action = (key,title,extra='') => `<button type="button" class="btn${key==='scan'?' main':''}" data-do="${esc(key)}" ${extra}>${esc(title)}</button>`;
const tag = (text,cls='') => `<span class="nas-tag ${cls}">${esc(text)}</span>`;
const pair = (k,v) => `<div class="nas-pair"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`;
const options = (values,current) => values.map(([k,t])=>`<option value="${esc(k)}" ${String(k)===String(current)?'selected':''}>${esc(t)}</option>`).join('');
const chartTypes = [
  ['CPU','cpu','Usage',null,null,'%',1,'cpu'],
  ['Memory','used','Used','arc','ZFS ARC',' GiB',2**30,'ram'],
  ['Disk I/O','read','Read','write','Write',' MiB/s',2**20,'disk'],
  ['Network','rx','In','tx','Out',' MiB/s',2**20,'requests'],
  ['IOPS','readOps','Read','writeOps','Write',' ops/s',1,'speed'],
  ['ZFS data hit rate','hit','Data hits',null,null,'%',1,'disk'],
  ['Temperature','temperature','CPU',null,null,' °C',1,'cpu']
];
const reading = (m,key) => key==='used' ?
  m?.ramTotal!=null && m.ramAvailable!=null ? m.ramTotal-m.ramAvailable : null : m?.[key];
const metric = (m,key,t) => reading(m,key)==null ? 'Unknown' : num(reading(m,key)/t[6],t[5]);
const points = (d,hours) => d.samples.filter(m=>m.at>=d.now-hours*3600000);
const periods = h => `<div class="plan-actions">${[1,6,24].map(t=>action('range:'+t,t+'h',`aria-pressed="${h===t}"`)).join('')}</div>`;

// Position samples by observation time. Do not join gaps or substitute zero for missing data.
function plot(d,type,hours,small=false) {
  const values=points(d,hours), keys=[type[1],type[3]].filter(Boolean);
  const known=values.flatMap(m=>keys.map(k=>reading(m,k))).filter(Number.isFinite);
  if (!known.length) return '<p class="sub">No samples in this interval.</p>';
  const top=type[5]==='%' ? 100 : Math.max(1,...known);
  const floor=Math.min(0,...known);
  const w=small?240:820, h=small?54:190;
  const x=m=>Math.max(3,Math.min(w-3,w*(1-(d.now-m.at)/(hours*3600000))));
  const line=(k,j)=>{
    let prev=null, path='', dots='';
    for (const m of values) {
      const v=reading(m,k);
      if (v==null) { prev=null; continue; }
      const y=h-5-(v-floor)/(top-floor)*(h-10);
      path+=(prev && m.at-prev.at<=390000?'L':'M')+x(m).toFixed(2)+' '+y.toFixed(2);
      dots+=`<circle cx="${x(m).toFixed(2)}" cy="${y.toFixed(2)}" r="${values.length<5?3:1.6}"/>`;
      prev=m;
    }
    return `<g fill="${j?'var(--series)':'var(--ok)'}"><path fill="none" stroke="${j?'var(--series)':'var(--ok)'}" stroke-width="2" vector-effect="non-scaling-stroke" d="${path}"/>${dots}</g>`;
  };
  return `<div class="nas-plot ${small?'mini':''}"><svg role="img" aria-label="${type[0]} over ${hours} hours" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none">
    ${[0,.5,1].map(f=>`<path stroke="var(--line)" stroke-dasharray="4 4" d="M0 ${f*h}H${w}"/>`).join('')}
    ${keys.map(line).join('')}</svg>
    ${small?'':`<i data-marker style="left:${100*x(values.at(-1))/w}%"></i><input aria-label="Inspect metric sample" type="range" min="0" max="${values.length-1}" value="${values.length-1}" data-point>`}</div>`;
}

function readout(sample,type) {
  return [date(sample?.at),type[2]+' '+metric(sample,type[1],type),
    type[3] && type[4]+' '+metric(sample,type[3],type)].filter(Boolean).join(' · ');
}

function metrics(d,i,hours) {
  const t=chartTypes[i], s=d.status;
  return `<article class="card"><div class="sh"><h2>Host metrics</h2>${periods(hours)}</div>
    <p class="sub">TrueNAS reporting · All workloads on the host · One observation per five-minute interval</p>
    <div class="plan-actions">${chartTypes.map(([label],k)=>action('metric:'+k,label,`aria-pressed="${k===i}"`)).join('')}</div>
    <h3>${t[0]}</h3><output data-value>${esc(readout(points(d,hours).at(-1),t))}</output>
    ${plot(d,t,hours)}<div class="sh sub"><span>${date(d.now-hours*3600000)}</span><span>${date(d.now)}</span></div>
    <p class="sub">Use the chart or arrow keys to inspect samples. Gaps indicate missing observations.</p></article>
    <article class="card"><h2>System</h2>${pair('Hostname',s?.hostname??'Unknown')+pair('OS',s?.version??'Unknown')+
    pair('CPU cores',num(s?.cores))+pair('Physical memory',bytes(d.metricsLive?s?.metrics?.ramTotal:null))+
    pair('Host sample',date(s?.metrics?.at))}</article>`;
}

function capacity(p) {
  if (!p) return '<p class="sub">Physical capacity unknown</p>';
  const pct=p.total && p.free!=null ? Math.round((1-p.free/p.total)*100):null;
  return `<div class="nas-cap">${pct==null?'':`<div class="nas-ring" style="--pct:${pct}%"><strong>${pct}%</strong></div>`}
    <div><small>${esc(p.poolId)} · ${esc(p.health)}</small><b>${bytes(p.free)} free</b><span class="sub">${bytes(p.total)} total</span></div></div>`;
}

function identity(d) {
  const s=d.status, label=!d.enabled?'Inventory only':!s?'Status unavailable':d.metricsLive?'Reporting':'Metrics unavailable';
  return `<div class="card nas-identity"><div class="nas-drawing">${chassis()}</div><div>
    <div class="sub">NAS · ${esc(d.id)}</div><h1>${esc(s?.name||d.id)}</h1>
    <div>${esc(s?.version??'OS unknown')} · ${uptime(s?.uptime)}</div>
    <div class="plan-actions">${tag(label,d.metricsLive?'ok':'')}${tag('Read-only · mTLS')}</div></div>
    ${s?.pools.length===1?capacity(s.pools[0]):s?.pools.length?tag(s.pools.length+' pools'):capacity(null)}
    <div class="plan-actions">${d.portal?`<a href="${esc(d.portal)}" class="btn" target="_blank" rel="noopener noreferrer">Open Companion ↗</a>`:''}
    <a class="btn" href="#settings-storage">Storage settings</a></div></div>`;
}

function overview(d,snapshot,hours) {
  const s=d.status, m=d.metricsLive?s?.metrics:null;
  const primary=snapshot?.shares.find(x=>x.applianceId===d.id && x.rootId===s?.primary);
  const ds=s?.datasets.find(x=>x.datasetId===primary?.datasetId && x.poolId===primary?.poolId);
  const mappings=d.mappings.map(r=>{
    const row=snapshot?.comparisons.find(x=>x.node===r.node && x.root===r.root && x.pool===r.pool);
    if (row?.applianceId && row.applianceId!==d.id) return '';
    const c=row?.comparison;
    const shared=c?.items.filter(x=>x.result==='Shared name').length;
    return pair(r.node+' · '+r.pool+'/'+r.root+' · '+r.mode,
      c && c.count===c.items.length && row.status==='Compared'?shared+' shared':row?.status||'Not checked');
  }).join('');
  return `<article class="card"><div class="sh"><h2>Host performance</h2>${periods(hours)}</div>
    <p class="sub">${d.enabled?'TrueNAS · '+(d.metricsLive?'Observed ':'Last sample ')+date(s?.metrics?.at??d.samples.at(-1)?.at):'Host reporting is off. Inventory checks are available independently.'}</p>
    <div class="nas-mini">${chartTypes.slice(0,4).map((t,i)=>`<button data-do="metric:${i}">${icon(t[7])} ${t[0]}
      <b>${metric(m,t[1],t)}</b><small>${t[2]}${t[3]?' · '+t[4]+' '+metric(m,t[3],t):''}</small>${plot(d,t,hours,true)}</button>`).join('')}</div></article>
    <div class="nas-cols"><article class="card"><div class="sh"><h2>Model cache</h2>${action('tab:Shares','View shares')}</div>
      ${pair('Primary root',s?.primary??'Not declared')+pair('Observed repositories',primary?primary.count+(primary.partial?' · partial':''):'Unknown')+
      pair('Dataset',ds?.datasetId??primary?.datasetId??'Unknown')+pair('Dataset available',bytes(ds?.available))+pair('Dataset quota',bytes(ds?.quota))}
      <p class="sub">Mount, quota and pool figures can overlap. They are never added together.</p></article>
    <article class="card"><div class="sh"><h2>Server views</h2>${action('tab:Reconcile','Compare')}</div>
      <p class="sub">Registry ${d.revision} · Mapping labels need a fresh inventory to confirm the source.</p>
      ${mappings||'<p>No shared mappings.</p>'}</article></div>
    ${s?.pools.length>1?`<article class="card"><h2>Physical pools</h2><div class="nas-grid">${s.pools.map(capacity).join('')}</div></article>`:''}`;
}

function inventory(d,snapshot) {
  const shares=snapshot.shares.filter(r=>r.applianceId===d.id);
  return sharesView(shares)+shares.map(r=>{
    const ds=d.status?.datasets.find(x=>x.datasetId===r.datasetId && x.poolId===r.poolId);
    return `<details><summary>${esc(r.rootId)} · ${r.count} observed directories</summary>
      ${ds?pair('Dataset used',bytes(ds.used))+pair('Available',bytes(ds.available))+pair('Quota',bytes(ds.quota)):''}
      <div class="nas-stack">${r.repositories.map(x=>`<p><code>${esc(x.repoId)}</code><br>${esc(x.revision??'Unknown or ambiguous revision')}</p>`).join('')}</div></details>`;
  }).join('');
}

function matrix(d,snapshot) {
  const rows=snapshot.comparisons.filter(r=>r.applianceId===d.id || !r.applianceId);
  const groups=snapshot.shares.filter(r=>r.applianceId===d.id).map(r=>{
    const nodes=rows.filter(n=>n.applianceId===d.id && n.pool===r.poolId && n.root===r.rootId && n.comparison);
    if (!nodes.length) return '';
    const names=new Map();
    const maps=nodes.map(n=>new Map(n.comparison.items.map(item=>{
      if (item.name) names.set(item.id,item.name);
      return [item.id,item.result];
    })));
    return `<h3>${esc(r.poolId)}/${esc(r.rootId)}</h3><div class="scroll"><table aria-label="Repository visibility">
      <thead><tr><th>NAS directory</th>${nodes.map(n=>`<th>${esc(n.node)}</th>`).join('')}</tr></thead>
      <tbody>${r.repositories.map(item=>`<tr data-repo><td><details><summary>${esc(names.get(item.repoId)??item.repoId.slice(0,12)+'…')}</summary>
        <code>${esc(item.repoId)}</code><br>${esc(item.revision??'Unknown or ambiguous revision')}</details></td>
        ${maps.map(map=>{const state=map.get(item.repoId)??'Not displayed';return `<td>${tag(state,state==='Shared name'?'ok':'')}</td>`;}).join('')}</tr>`).join('')}</tbody></table></div>`;
  }).join('');
  return `<p>Names and links only. Check view filters indicates a possible exclusion. Agents do not report the actual filter rules.</p>
    ${groups?'<label>Find a repository or result<input data-filter type="search" placeholder="Name, ID or result"></label>':''}${groups}
    <h3>Server evidence</h3>${reconciliation(rows)}`;
}

function log(d,history) {
  return `<article class="card"><h2>Dashboard alerts</h2><p class="sub">Local to this dashboard. No notifications are sent.</p>
    ${d.enabled?`<form class="plan-actions" data-policy><label><input type="checkbox" name="enabled" ${d.policy.enabled?'checked':''}> Show alerts</label>
      <label>Pool free space below (%) <input type="number" min="1" max="99" name="threshold" required value="${d.policy.threshold}"></label>
      <button class="btn">Save alerts</button></form>`:'<p>Enable host reporting to set alerts.</p>'}
    ${d.events.map(e=>pair(date(e.at),e.alerts.join(' · ')||'No active alerts')).join('')}</article>
    <h2>Inventory history · All appliances</h2>${historyView(history)}`;
}

function mappingActions(d,snap) {
  if (!d.status || !snap || snap.sources.some(s=>s.status!=='Ready')) return '';
  const roots=snap.shares.filter(x=>x.applianceId===d.id);
  const primary=roots.find(x=>x.rootId===d.status.primary);
  if (!primary) return '<p class="warn">Primary cache not in the latest inventory. Check again.</p>';
  const buttons=roots.filter(x=>x.rootId!==primary.rootId && x.poolId===primary.poolId &&
    d.mappings.some(r=>r.pool===x.poolId && r.root===x.rootId)).map(r=>
      action('preview:'+r.rootId,'Review '+r.rootId+' → '+primary.rootId));
  if (d.undo) buttons.push(action('undo','Undo mapping'));
  return buttons.length?`<div class="plan-actions">${buttons.join('')}</div>`:'';
}

// Decorative NAS illustration shared with the prototype. It is not a drive count.
function chassis(){
 const bay=i=>`<g transform="translate(${22+19*i} 43)"><rect width="17" height="57" rx="2" fill="#141818"/><rect x="2" y="2" width="13" height="45" rx="2" fill="url(#slot)"/><path d="M5 6v30m7-30v30" stroke="#181d1b" stroke-width="1.7"/><rect x="4" y="41" width="9" height="2" rx="1" fill="#fecf32"/><circle cx="8" cy="52" r="1.6" fill="${'#90e4ac'}"/></g>`
 return `<svg class="chassis" aria-hidden="true" viewBox="0 0 202 130"><defs>
 <linearGradient id="top" x2=".8" y2="1"><stop stop-color="#969c94"/><stop offset="1" stop-color="#555d56"/></linearGradient>
 <linearGradient id="slot"><stop stop-color="#4f544e"/><stop offset=".5" stop-color="#343936"/><stop offset="1" stop-color="#515651"/></linearGradient>
 <linearGradient id="side" x2="0" y2="1"><stop stop-color="#333935"/><stop offset="1" stop-color="#1b201c"/></linearGradient>
 <pattern id="vent" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1" fill="#101612"/></pattern></defs>
 <path d="M4 109 55 84H197L143 121H27Z" fill="#c19923" opacity=".18"/>
 <path d="M17 36 61 14H189L147 36Z" fill="url(#top)"/><path d="M26 33 60 16H76L42 33Z" fill="#feda43"/>
 <path d="M143 36 189 14V85L143 109Z" fill="url(#side)"/><path d="M155 45 183 30V65L155 80Z" fill="url(#vent)"/>
 <rect x="25" y="105" width="13" height="7" rx="2" fill="#181d18"/><rect x="123" y="105" width="13" height="7" rx="2" fill="#181d18"/>
 <rect x="15" y="35" width="133" height="73" rx="5" fill="#393f39" stroke="#262c27"/>${Array.from({length:6},(_,i)=>bay(i)).join('')}
 <circle cx="140" cy="49" r="3" stroke="#82887f" fill="#252924"/><path d="M140 47v3" stroke="#ffe46b"/><path d="M138 94h4m-4-4h4" stroke="#a1aaa5"/></svg>`
}


export async function nasDashboard(box, selected) {
  const post=payload=>send('POST','api/settings/nas/dashboard',payload);
  const check=action=>send('POST','api/settings/nas',{action});
  const get=selector=>box.querySelector(selector);
  let tab='Overview', index=2, hours=1, info, history=[], snapshot, pending, expiry, refresh, request=0;
  let liveUntil=0, message='';
  const tabs=['Overview','Metrics','Shares','Reconcile','History & alerts'];
  const stop=()=>{clearTimeout(expiry);clearTimeout(refresh);};
  const applyInfo=answer=>{
    info=answer;
    // Use elapsed time on the client instead of assuming synchronized wall clocks.
    const d=info.device;
    const age=d?.status?d.now-Math.min(d.status.at,d.metricsLive?d.status.metrics.at:d.status.at):0;
    liveUntil=performance.now()+Math.max(0,120000-age);
    if (snapshot && snapshot.revision!==d?.revision) {
      snapshot=undefined;
      message='Registry changed. Check inventory again.';
    }
  };
  function paint() {
    if (!box.isConnected) {stop();return;}
    const {configured,device:d}=info;
    if (!d) {
      box.innerHTML=`<h1>NAS</h1><div class="card fields"><h2>Connect your first storage</h2>
        <p>No companions configured. Get a read-only inventory before adding a server, or use a mounted share.</p>
        <div class="acts"><a class="btn main" href="#nas-setup">Set up NAS</a>
        <a class="btn" href="#settings-storage">Storage settings</a></div></div>`;
      return;
    }
    const source=snapshot?.sources.find(x=>x.applianceId===d.id);
    const latest=source?source.status+' · '+date(source.at):'Check inventory for current shares and mappings.';
    const content=tab==='Overview'?overview(d,snapshot,hours):tab==='Metrics'?metrics(d,index,hours):
      tab==='History & alerts'?log(d,history):!snapshot?'<p>Use Check inventory to request a read-only scan.</p>':
      tab==='Shares'?inventory(d,snapshot):matrix(d,snapshot);
    box.innerHTML=`<div class="sh">${configured.length>1?`<label>Appliance <select data-device>${options(configured.map(k=>[k,k]),d.id)}</select></label>`:'<strong>NAS dashboard</strong>'}
      <div class="plan-actions"><a class="btn" href="#nas-setup">NAS setup</a>${action('reload','Refresh dashboard')}${action('scan','Check inventory')}</div></div>
      ${identity(d)}
      <div class="plan-actions nas-tabs">${tabs.map(t=>action('tab:'+t,t,`aria-pressed="${t===tab}"`)).join('')}</div>
      <p class="sub">${esc(latest)} · Registry ${d.revision}</p>
      ${d.alerts.map(t=>`<p class="warn">${esc(t)}</p>`).join('')}
      ${mappingActions(d,snapshot)}<p role="status">${esc(message)}</p>
      <div class="nas-content">${content}</div>`;
    const slider=get('[data-point]');
    if (slider) {
      const values=points(d,hours);
      slider.oninput=()=>{
        const m=values[Number(slider.value)];
        get('[data-value]').textContent=readout(m,chartTypes[index]);
        get('[data-marker]').style.left=Math.min(100,Math.max(0,100*(1-(d.now-m.at)/(hours*3600000))))+'%';
        slider.setAttribute('aria-valuetext',get('[data-value]').textContent);
      };
      slider.onpointermove=e=>{
        if (e.pointerType!=='mouse') return;
        const rect=slider.getBoundingClientRect();
        const at=d.now-hours*3600000*(1-(e.clientX-rect.left)/rect.width);
        slider.value=values.reduce((best,m,i)=>Math.abs(at-m.at)<Math.abs(at-values[best].at)?i:best,0);
        slider.oninput();
      };
    }
    const filter=get('[data-filter]');
    if (filter) filter.oninput=()=>{
      const q=filter.value.trim().toLowerCase();
      for (const row of box.querySelectorAll('[data-repo]')) row.hidden=!row.textContent.toLowerCase().includes(q);
    };
    const select=get('[data-device]');
    if (select) select.onchange=()=>{snapshot=undefined; tab='Overview'; void load('reload',select.value);};
    const form=get('[data-policy]');
    if (form) form.onsubmit=e=>{
      e.preventDefault();
      void load('policy',d.id,{enabled:form.elements.enabled.checked,threshold:Number(form.elements.threshold.value),revision:d.policy.revision});
    };
  }
  function review(plan) {
    const modal=document.createElement('dialog');
    modal.setAttribute('aria-label','Review server mappings');
    modal.innerHTML=`<h2>Review server mappings</h2><p>${esc(info.device.id)} · ${esc(plan.pool)} · ${esc(plan.dataset)}</p>
      ${pair('Root',plan.from+' → '+plan.to)+pair('Observed directories',plan.previous+' → '+plan.count)}
      ${plan.nodes.map(n=>pair(n.node+' · '+n.mode,n.protocol+' · '+n.path)).join('')}
      <p>Only registry labels change. Verify the server paths independently. No files, permissions or mounts change.</p>
      <div class="plan-actions">${action('cancel','Cancel')}${action('apply','Confirm mappings')}</div>`;
    box.append(modal);
    modal.onclose=()=>modal.remove();
    modal.onclick=e=>{
      const key=e.target.closest('button')?.dataset.do;
      if (!key) return;
      e.stopPropagation();
      modal.close();
      if (key==='apply') void load('apply',info.device.id,{token:plan.token});
    };
    modal.showModal();
  }
  async function load(action='reload',id=info?.device?.id,extra={}) {
    if (!box.isConnected || pending) return;
    const run=++request;
    pending=true;
    message='';
    const status=get('[role=status]');
    if (status) status.textContent=action==='scan'?'Checking read-only inventories…':'Updating…';
    box.setAttribute('aria-busy','true');
    const start=performance.now();
    let plan;
    try {
      if (action==='scan' || !info) {
        const data=await check(action==='scan'?'refresh':'list');
        if (!box.isConnected) return;
        history=data.history;
        snapshot=data.snapshot;
        clearTimeout(expiry);
        if (snapshot) {
          const oldest=Math.min(snapshot.at,...snapshot.shares.map(r=>r.at),...snapshot.comparisons.map(r=>r.at??snapshot.at));
          expiry=setTimeout(()=>{
            snapshot=undefined;
            message='Snapshot expired. Check inventory again.';
            paint();
          },Math.max(0,300000-(snapshot.at-oldest)-(performance.now()-start)));
        }
      }
      const result=await post({action:action==='scan'||action==='reload'?'show':action,...(id?{id}:{}),...extra});
      if (!box.isConnected || request!==run) return;
      if (action==='preview'||action==='undo') plan=result;
      else {
        if (action==='apply') { snapshot=undefined; message='Registry saved. Check inventory again. Server settings unchanged.'; }
        if (action==='policy') message='Alert settings saved.';
        applyInfo(result);
      }
    } catch (e) {
      message=e.message;
      if (action==='scan'||action==='apply') snapshot=undefined;
      if (!info || id!==info.device?.id || !info.device) {
        stop();
        info=undefined;
        box.textContent=message;
        return;
      }
      if (performance.now()>=liveUntil) {info.device.status=null;info.device.metricsLive=false;}
    } finally {
      box.removeAttribute('aria-busy');
      pending=false;
      if (box.isConnected && info) {
        paint();
        if (plan) review(plan);
        clearTimeout(refresh);
        if (info.device?.enabled) refresh=setTimeout(tick,30000);
      }
    }
  }
  function tick() {
    if (!box.isConnected) return stop();
    if (tab==='Overview' || tab==='Metrics') {
      if (!pending && !get('dialog') && (!box.contains(document.activeElement) || performance.now()>=liveUntil)) {
        void load();
        return;
      }
    }
    if (performance.now()>=liveUntil && info.device.status) {
      info.device.status=null;
      info.device.metricsLive=false;
      if (!get('dialog') && !get('form:focus-within')) paint();
    }
    refresh=setTimeout(tick,10000);
  }
  box.onclick=e=>{
    const command=e.target.closest('button[data-do]')?.dataset.do;
    if (!command || pending) return;
    const [key,v]=command.split(':');
    switch (key) {
      case 'tab':
        tab=v;
        if (info.device?.enabled && performance.now()>=liveUntil) return void load();
        break;
      case 'metric': tab='Metrics'; index=Number(v); break;
      case 'range': hours=Number(v); break;
      case 'preview': case 'undo': return void load(key,info.device.id,{revision:info.device.revision,...(v?{from:v}:{})});
      default: return void load(key);
    }
    paint();
    [...box.querySelectorAll('[data-do]')].find(el=>el.dataset.do===command)?.focus({preventScroll:true});
  };
  box.innerHTML='<h1>NAS</h1><p role="status">Reading dashboard…</p>';
  await load('reload',selected);
}
