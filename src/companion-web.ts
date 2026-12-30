function chassis(){
 const bay=(i:number)=>`<g transform="translate(${22+19*i} 43)"><rect width="17" height="57" rx="2" fill="#141818"/><rect x="2" y="2" width="13" height="45" rx="2" fill="url(#slot)"/><path d="M5 6v30m7-30v30" stroke="#181d1b" stroke-width="1.7"/><rect x="4" y="41" width="9" height="2" rx="1" fill="#fecf32"/><circle cx="8" cy="52" r="1.6" fill="#9ca8a3"/></g>`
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

// Self-contained page for the local administrator listener. Dynamic labels use textContent.
export function portalPage(nonce:string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lemon Grove · NAS Companion</title><style nonce="${nonce}">
*{box-sizing:border-box}
:root{color-scheme:light;--bg:#faf9f4;--bar:#efece2;--paper:#fff;--faint:#f6f5f0;--ink:#1f241f;--sub:#62675f;--line:#e2e2d9;--green:#14745a;--good:#e5f5ec;--gold:#ab7306;--yellow:#fff3c1;--warm:#fff9df;--bad:#b73722;--red:#fcece6;--accent:#fbd747;--shadow:0 2px 3px #241d0004}
[data-theme=dark]{color-scheme:dark;--bg:#141511;--bar:#201f19;--paper:#20211c;--faint:#2b2c25;--ink:#faf8ed;--sub:#bcbeb2;--line:#3c3e35;--green:#81dbb4;--good:#203c30;--yellow:#493c12;--gold:#efbe5b;--warm:#38311a;--red:#432821;--bad:#f79781}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.45 'Segoe UI',system-ui,sans-serif;font-variant-numeric:tabular-nums}
button,select,input{font:inherit;color:inherit;background:var(--paper);min-height:42px;border:1px solid var(--line);border-radius:10px;padding:8px 13px;max-width:100%}
button,select{cursor:pointer}
button{display:inline-flex;align-items:center;justify-content:center;gap:8px;font-size:14px;font-weight:600;transition:background .16s,transform .16s,border-color .16s}
button:hover:enabled{background:var(--faint);border-color:color-mix(in srgb,var(--sub) 50%,transparent);transform:translateY(-1px)}
button:active:enabled{transform:translateY(1px)}
button:disabled,select:disabled{cursor:default;color:var(--sub);background:var(--faint)}
:focus-visible{outline:3px solid var(--green);outline-offset:2px}

[hidden]{display:none!important}*{min-width:0}body{overflow-wrap:anywhere}
main,header{width:min(1140px,94%);margin:auto}header,.row,.brand,nav,.capacity,.fact{display:flex;align-items:center;gap:12px}
header,.fact,.spread{justify-content:space-between}header{padding:18px 0}.brand{font-weight:750;font-size:19px;gap:7px}
.brand svg{width:30px}.brand small{border-left:1px solid var(--line);padding-left:12px;margin-left:6px;font-weight:500}
.row{flex-wrap:wrap}h1,h2,h3,p{margin:0}h1{font-size:clamp(23px,3vw,34px);line-height:1.2}
h2{font-size:20px}h3{font-size:17px}p,small,.muted,label{color:var(--sub);font-size:14px}p{margin-top:5px}
.panel,dialog{background:var(--paper);color:var(--ink);border:1px solid var(--line);border-radius:18px;padding:22px;box-shadow:var(--shadow)}
.hero{display:grid;grid-template-columns:16% minmax(0,1fr) 32%;align-items:center;gap:18px;background:linear-gradient(110deg,var(--warm),var(--paper) 50%)}
.chassis{width:100%;max-width:180px}.kicker{font-size:12px;font-weight:700;letter-spacing:1px;color:var(--sub);margin-bottom:6px}
.capacity{border-left:1px solid var(--line);padding-left:22px}.capacity strong{display:block;font-size:21px}
.dial{display:grid;width:80px;flex-shrink:0;place-items:center}.dial>*{grid-area:1/1}
.dial svg{width:100%;fill:none;stroke-width:11;stroke:var(--line)}#arc{stroke:var(--accent)}
.tag{display:inline-flex;font-size:13px;font-weight:650;border-radius:20px;padding:4px 10px;background:var(--good);color:var(--green)}
.warn{background:var(--yellow);color:var(--gold)}.error{color:var(--bad);background:var(--red)}.neutral{background:var(--faint);color:var(--sub)}
nav{gap:4px;margin:17px 0;flex-wrap:wrap}nav button{background:transparent;border-color:transparent}
nav button[aria-pressed=true],button.primary:enabled{color:#211d0a;background:var(--accent);border-color:transparent}
.columns{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1.08fr);gap:18px;align-items:start}
.controls{margin:18px 0 12px;display:flex;gap:8px}.controls input{flex:1}
#list{max-height:420px;overflow:auto;display:grid;gap:6px;padding:3px}
.share{display:flex;width:100%;gap:12px;justify-content:flex-start;text-align:left;padding:14px 12px}
.share[aria-pressed=true]{background:var(--warm);border-color:var(--accent)}
.share .file{flex:1}.share small{display:block;font-weight:400;font-size:13px}.folder{width:28px;flex:none;fill:var(--accent);stroke:#957209}
.fact{padding:12px 0;border-bottom:1px solid var(--line)}.fact strong{text-align:right;font-size:14px}
label{display:grid;margin:18px 0 10px;gap:6px}label input,label select{color:var(--ink);width:100%}
.actions{margin-top:18px}.hint,#notice:not(:empty){border-radius:12px;padding:12px;background:var(--warm);color:var(--ink);margin:14px 0}
.cache{border-top:1px solid var(--line);padding:16px 0;margin-top:12px}
footer.panel{margin:18px 0 40px}footer .actions{margin:0}dialog{width:min(480px,94%)}dialog::backdrop{background:#12150e78}
#why{color:var(--bad)}#detail{scroll-margin:10px}#detail:focus{outline:none}
@media(max-width:850px){.hero{grid-template-columns:23% 1fr}.capacity{grid-column:1/-1;border-left:0;border-top:1px solid var(--line);padding:12px 0 0}.dial{width:62px}
.columns{grid-template-columns:1fr}#list{max-height:270px}.panel{padding:16px}}
@media(max-width:540px){.brand small{display:none}.hero{gap:12px}nav{display:grid;grid-template-columns:auto auto auto}
nav button{padding:8px 4px;font-size:13px}.share{gap:8px;padding:12px 8px}.share .folder{width:20px}
.actions button,footer .actions{flex:1 1 auto}button,input,select{min-height:44px}input,select{font-size:16px}
.fact{align-items:flex-start}.fact>*{max-width:62%}.tag{font-size:12px}.share .tag{max-width:40%}}
</style><header>
<div class="brand"><svg aria-hidden="true" viewBox="0 0 24 24"><path d="M3 14c0-6 5-10 10-10 2 0 3-1 5-1 1 0 2 1 2 2 0 2-1 3-1 5 0 6-5 10-10 10-2 0-3 1-4 1s-2-1-2-2 1-3 0-5z" fill="#FCD846" stroke="#5C4B00" stroke-width="1.2"/></svg>Lemon Grove <small>NAS Companion</small></div>
<div class="row"><button id="theme">Theme</button><button id="refresh">Refresh</button></div></header>
<main><section class="hero panel" aria-label="NAS identity">${chassis()}
<div><div class="kicker" id="device">NAS Companion</div><div class="row"><h1 id="title">Storage</h1><span id="health"></span></div>
<p id="os"></p><p>Read-only inventory · Admin mTLS</p></div>
<div class="capacity"><div id="dial" class="dial" hidden><svg aria-hidden="true" viewBox="0 0 100 100"><circle cx="50" cy="50" r="42"/>
<circle id="arc" cx="50" cy="50" r="42" pathLength="100" transform="rotate(-90 50 50)"/></svg><b id="percent"></b></div>
<div><small id="pool">Primary pool</small><strong id="free">Unavailable</strong><small id="used"></small></div></div></section>
<nav aria-label="Companion"><button data-tab="shares">Shares</button><button data-tab="models">Model storage</button><button data-tab="connection">Connection</button></nav>
<div id="notice" role="status"></div>
<section id="shares" class="columns"><div class="panel"><h2 id="heading">Network shares</h2><p id="description"></p>
<div class="controls"><input type="search" id="search" placeholder="Find a share" aria-label="Search shares">
<select id="protocol" aria-label="Protocol"><option value="">All protocols</option><option>NFS</option><option>SMB</option></select></div>
<div id="list"></div></div>
<section class="panel" id="detail" aria-label="Selected cache" tabindex="-1">
<div class="row spread"><h2 id="group"></h2><span id="badge"></span></div>
<label>Model folder<select id="folder"></select></label><div id="facts"></div><div id="actions" class="row actions"></div>
</section></section>
<section class="panel" id="models" hidden><div class="row spread"><h2>Model storage</h2><button id="browse">Browse shares</button></div>
<p>Choose one primary cache. Additional caches are inventoried separately. Detaching keeps all files on disk.</p><div id="chosen"></div></section>
<section id="connection" class="columns" hidden><div class="panel"><h2>NAS identity</h2><label>Display name<input id="alias" maxlength="64" required></label>
<div id="identity"></div></div><div class="panel"><h2>Connection</h2><div id="permissions"></div>
<p>Manage trust and read-only API credentials outside this portal. Restart the Companion to reload them.</p></div></section>
<footer class="panel"><div class="row spread"><strong id="summary"></strong><div class="row actions">
<button id="reset">Discard</button><button class="primary" id="preview" disabled>Preview changes</button></div></div>
<p id="why"></p><p>Only Companion preferences change. Review and confirm server mappings separately in the Lemon Grove storage registry.</p></footer>
<dialog id="review" aria-labelledby="review-title"><h2 id="review-title">Review changes</h2><div id="diff"></div>
<p class="hint">The Companion will recheck each mount. Files, permissions and console mappings stay unchanged.</p>
<div class="row actions"><button id="cancel">Cancel</button><button class="primary" id="apply">Confirm selection</button></div></dialog>
</main><script nonce="${nonce}">
const el=id=>document.getElementById(id);
let data,ids,primary,chosen,token,busy=false;
const unavailable='Unavailable';
const bytes=n=>{
  if(!Number.isFinite(n))return unavailable;
  const i=Math.min(5,Math.floor(Math.log(Math.max(1,n))/Math.log(1024)));
  return Number((n/1024**i).toFixed(1))+' '+['B','KiB','MiB','GiB','TiB','PiB'][i];
};
function theme(dark){
  document.documentElement.dataset.theme=dark?'dark':'light';
  el('theme').textContent=dark?'Light mode':'Dark mode';
}
theme(matchMedia('(prefers-color-scheme: dark)').matches);
el('theme').onclick=()=>theme(document.documentElement.dataset.theme!=='dark');
function add(parent,tag,text,cls=''){const item=document.createElement(tag);item.textContent=text;item.className=cls;parent.append(item);return item}
function fact(parent,key,value){const row=add(parent,'div','','fact');add(row,'span',key,'muted');add(row,'strong',value??unavailable)}
function action(parent,label,fn,disabled=false,cls=''){const b=add(parent,'button',label,cls);b.disabled=disabled;b.onclick=fn}
function tag(target,text,kind=''){target.className='tag '+kind;target.textContent=text}
function tab(id){for(const b of document.querySelectorAll('[data-tab]')){const active=b.dataset.tab===id;
  b.setAttribute('aria-pressed',String(active));el(b.dataset.tab).hidden=!active}}
for(const b of document.querySelectorAll('[data-tab]'))b.onclick=()=>tab(b.dataset.tab);
el('browse').onclick=()=>tab('shares');
tab('shares');
function identity(){
  const s=data.status, saved=data.shares.find(r=>r.rootId===data.primary);
  const pool=s.pools.find(p=>p.poolId===saved?.poolId);
  el('device').textContent='NAS Companion · '+s.applianceId;
  el('title').textContent=data.name;
  const up=s.uptime==null?'Uptime unavailable':'Up '+Math.floor(s.uptime/86400)+'d '+Math.floor(s.uptime%86400/3600)+'h '+Math.floor(s.uptime%3600/60)+'m';
  el('os').textContent=[s.hostname,s.version||'OS unavailable',up].filter(Boolean).join(' · ');
  const bad=data.shares.some(r=>data.roots.includes(r.rootId)&&r.issue);
  const health=bad?'Check storage':!data.configured?'Inventory only':!data.permissions.login?'API unavailable':
    pool?.health==='faulted'?'Faulted':pool?.health==='degraded'?'Degraded':'API connected';
  tag(el('health'),health,health==='Faulted'?'error':health==='API connected'?'':'warn');
  el('pool').textContent=pool?pool.poolId+' · Primary pool':'Primary pool';
  const complete=pool?.total>0&&pool.free!=null&&pool.free<=pool.total;
  el('dial').hidden=!complete;
  el('free').textContent=pool?.free==null?unavailable:bytes(pool.free)+' free';
  el('used').textContent=complete?bytes(pool.total-pool.free)+' of '+bytes(pool.total)+' used':'Capacity incomplete';
  if(complete){
    const percent=Math.round(100*(1-pool.free/pool.total));
    el('percent').textContent=percent+'%';
    el('arc').setAttribute('stroke-dasharray',percent+' 100');
  }
  const info=el('identity'),permissions=el('permissions');
  info.replaceChildren();permissions.replaceChildren();
  fact(info,'Appliance ID',s.applianceId);fact(info,'Hostname',s.hostname);fact(info,'Operating system',s.version);
  fact(info,'CPU cores',s.cores);fact(info,'Memory',bytes(s.metrics?.ramTotal));
  fact(permissions,'Inventory channel','Console mTLS');fact(permissions,'TrueNAS',data.configured?(data.permissions.login?'Connected':'Unavailable'):'Not configured');
  if(data.configured)for(const [key,label] of Object.entries({identity:'System identity',pools:'Pools',datasets:'Datasets',nfs:'NFS',smb:'SMB',reporting:'Reporting'}))
    fact(permissions,label,data.permissions[key]?'Available':'Unavailable or limited');
  fact(permissions,'Host telemetry',s.metrics?'Received':'Unavailable');
  fact(permissions,'Last check',new Date(s.at).toLocaleString());
}
const issues={
  Locked:'The dataset is locked. Ask the NAS administrator to review access in TrueNAS.',
  Unmounted:'Discovery only. Configure this exact hub as a separate read-only Host Path under /inventory and assign a stable root ID.',
  'Check mount':'The dedicated read-only mount could not be verified. Check the bind target, read-only flag and folder identity.',
  Unavailable:'Check that the configured folder exists and the service can list and traverse it.',
  Partial:'The inventory is incomplete. Check skipped links, scan limits and directory permissions before selecting.',
  'No repositories':'No supported repositories were found. Check that the selected directory is the Hugging Face hub.'
};
function state(r){
  if(r.issue)return [r.issue,'warn'];
  if(r.rootId===primary)return ['Primary','warn'];
  return [ids.has(r.rootId)?'Added':'Read-only',''];
}
function controls(parent,r){
  const id=r.rootId,present=ids.has(id);
  if(!present)action(parent,'Use for models',()=>{ids.add(id);if(!primary)primary=id;dirty()},!!r.issue,'primary');
  else if(primary!==id){
    action(parent,'Make primary',()=>{primary=id;dirty()},!!r.issue,'primary');
    action(parent,'Detach',()=>{ids.delete(id);dirty()});
  }else add(parent,'small','Choose another primary cache before detaching this one.');
}
function render(){
  if(!data)return;
  const list=el('list'),caches=el('chosen'),groups=new Map();
  list.replaceChildren();caches.replaceChildren();
  const search=el('search').value.toLowerCase(),protocol=el('protocol').value;
  for(const item of data.shares){
    if(ids.has(item.rootId)){
      const card=add(caches,'article','','cache');
      const line=add(card,'div','','row');add(line,'h3',item.folder);tag(add(line,'span',''),...state(item));
      add(card,'p',item.rootId+' · '+(item.issue?issues[item.issue]:item.count+' repositories'));
      controls(add(card,'div','','row actions'),item);
    }
    if(protocol&&!item.protocols.includes(protocol))continue;
    if(!(item.group+' '+item.folder+' '+item.rootId).toLowerCase().includes(search))continue;
    if(!groups.has(item.group))groups.set(item.group,[]);
    groups.get(item.group).push(item);
  }
  if(!groups.get(chosen?.group)?.includes(chosen))chosen=groups.values().next().value?.[0];
  for(const [name,items] of groups){
    const active=chosen?.group===name;
    const best=active?chosen:items.find(r=>r.rootId===primary)||items.find(r=>!r.issue)||items[0];
    const b=add(list,'button','','share');b.setAttribute('aria-pressed',String(active));
    const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    icon.setAttribute('viewBox','0 0 24 24');icon.setAttribute('class','folder');icon.setAttribute('aria-hidden','true');
    const shape=document.createElementNS(icon.namespaceURI,'path');shape.setAttribute('d','M2 5h8l2 3h10v12H2zM2 10h20');icon.append(shape);b.append(icon);
    const file=add(b,'span',name,'file');
    add(file,'small',[...new Set(items.flatMap(r=>r.protocols))].join(' + ')+' · '+items.length+(items.length===1?' folder':' folders'));
    tag(add(b,'span',''),...state(best));
    b.onclick=()=>{chosen=best;render();el('detail').focus({preventScroll:true});el('detail').scrollIntoView({block:'nearest'})};
  }
  if(!groups.size)add(list,'p','No matching shares. Try another name or protocol.');
  el('detail').hidden=!chosen;
  if(chosen){
    el('group').textContent=chosen.group;tag(el('badge'),...state(chosen));
    const folder=el('folder'),items=groups.get(chosen.group);
    folder.replaceChildren(...items.map((r,i)=>new Option(r.folder,String(i))));
    folder.selectedIndex=items.indexOf(chosen);folder.disabled=items.length===1;
    folder.onchange=()=>{chosen=items[folder.selectedIndex];render()};
    const facts=el('facts'),buttons=el('actions');facts.replaceChildren();buttons.replaceChildren();
    fact(facts,'Protocols',chosen.protocols.join(' + '));
    if(chosen.rootId)fact(facts,'Root ID',chosen.rootId);
    if(chosen.issue)add(facts,'p',issues[chosen.issue],'hint');
    else{
      fact(facts,'Access','Read-only');
      fact(facts,'Hugging Face',chosen.count+' repositories');
      const dataset=data.status.datasets.find(d=>d.datasetId===chosen.datasetId&&d.poolId===chosen.poolId);
      fact(facts,'Dataset available',bytes(dataset?.available));
    }
    controls(buttons,chosen);
  }
  summary();
}
function changed(){
  return data&&(el('alias').value.trim()!==data.name||primary!==data.primary||ids.size!==data.roots.length||data.roots.some(id=>!ids.has(id)));
}
function summary(){
  const blocked=data.shares.find(r=>ids.has(r.rootId)&&r.issue);
  el('summary').textContent='Primary: '+primary+' · '+ids.size+' selected'+(changed()?' · Unsaved changes':'');
  const why=blocked?'Resolve '+blocked.rootId+' ('+blocked.issue+') or remove it from this selection.':
    !/^[ -~]{1,64}$/.test(el('alias').value.trim())?'Use 1–64 printable ASCII characters for the display name.':'';
  el('why').textContent=why;
  el('preview').disabled=busy||!changed()||!!why;
  el('reset').disabled=busy||!changed();
}
function dirty(){token=null;el('notice').textContent='';render()}
function reset(){
  primary=data.primary;ids=new Set(data.roots);chosen=data.shares.find(r=>r.rootId===primary);
  el('alias').value=data.name;el('search').value=el('protocol').value='';dirty();
}
el('reset').onclick=reset;
async function request(path,body){
  const res=await fetch('/api/'+path,body?{method:'POST',headers:{'Content-Type':'application/json','X-CSRF-Token':data.csrf},body:JSON.stringify(body)}:{});
  if(!res.ok)throw Error();return res.json()
}
async function run(action){
  if(busy)return;busy=true;document.body.inert=true;el('notice').textContent='Checking…';
  try{await action()}catch{
    token=null;el('review').close();el('notice').textContent='Check failed. Refresh to verify saved preferences, permissions and mounts.';
    el('notice').scrollIntoView({block:'nearest'});
  }finally{busy=false;document.body.inert=false;if(data)summary()}
}
async function load(){
  data=await request('view');
  const discovered=data.permissions.smb||data.permissions.nfs;
  el('heading').textContent=discovered?'Network shares':'Configured mounts';
  el('description').textContent=discovered?'NFS and SMB exports are grouped by folder.':'Only configured read-only folders can be selected.';
  identity();reset();
}
el('search').oninput=el('protocol').onchange=render;
el('alias').oninput=()=>{if(data)dirty()};
el('refresh').onclick=()=>{if(!changed()||confirm('Refresh shares and discard unsaved changes?'))run(load)};
el('cancel').onclick=()=>el('review').close();
el('preview').onclick=()=>run(async()=>{
  const plan=await request('preview',{name:el('alias').value.trim(),primary,roots:Array.from(ids)});
  token=plan.token;
  const diff=el('diff');diff.replaceChildren();
  if(plan.name!==data.name)fact(diff,'Display name',data.name+' → '+plan.name);
  if(plan.primary!==data.primary)fact(diff,'Primary cache',data.primary+' → '+plan.primary);
  const added=plan.roots.filter(id=>!data.roots.includes(id)),removed=data.roots.filter(id=>!plan.roots.includes(id));
  if(added.length)fact(diff,'Add',added.join(', '));
  if(removed.length)fact(diff,'Detach',removed.join(', '));
  fact(diff,'Inventory after save',plan.roots.join(', '));
  el('notice').textContent='';el('review').showModal()
});
el('apply').onclick=()=>run(async()=>{
  el('review').close();
  await request('apply',{token});await load();
  el('notice').textContent='Selection saved. Confirm server mappings in the Lemon Grove storage registry.';
  el('notice').scrollIntoView({block:'nearest'});
});
run(load);
</script></html>`;
}
