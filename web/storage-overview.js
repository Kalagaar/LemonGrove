import { send } from './login.js';
import { connectVolume, volumeMap } from './volume-map.js';
import { icon } from './icons.js';

const esc = v => String(v).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const size = n => n >= 2**40 ? (n/2**40).toFixed(2)+' TiB' : (n/2**30).toLocaleString('en-US',{maximumFractionDigits:2})+' GiB';
const section = (name,items) => items.length ? `<section><h2>${name}</h2><div class="vol-grid">${items.join('')}</div></section>` : '';
const nodeLink = s => `<a class="vol-node" href="#node-${encodeURIComponent(s.node)}">${icon('system')}${esc(s.name)}</a>`;
function capacity(v) {
  if (v?.conflict) return '<span class="warn">Conflicting capacity reports</span>';
  if (!(v?.total>0 && Number.isFinite(v.free) && v.free>=0 && v.free<=v.total)) return '';
  const used = Math.round(100*(1-v.free/v.total));
  return `<div class="vol-cap"><progress aria-label="Space used" max="${v.total}" value="${v.total-v.free}"></progress>
    <div><b>${size(v.free)} free</b><span>${size(v.total)} · ${used}% used</span></div></div>`;
}
const card = (name,detail,body) => `<article class="card"><div class="vol-title">${icon('disk')}<h3>${esc(name)}</h3></div>
  <div class="sub">${esc(detail)}</div>${body}</article>`;

async function devices() {
  const show = id => send('POST','api/settings/nas/dashboard',{action:'show',id});
  const first = await show();
  return Promise.all(first.configured.map(async id => first.device?.id===id ? first.device : (await show(id)).device));
}

// The registry describes a root. Protocol 1 agents can corroborate only its pool.
function topologyVolumes(data, links, owner, provider) {
  if (!data) return [];
  const groups = new Map();
  for (const r of links) {
    const key = JSON.stringify([r.pool,r.root]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(r);
  }
  const volumes = [];
  for (const [key,group] of groups) {
    const {pool,root,mode} = group[0];
    const share = mode!=='local' && mode!=='block';
    const capacity = data.pools?.find(p=>p.id===pool);
    const nas = share && provider(pool);
    const protocols = [...new Set(group.map(r=>r.protocol))];
    const ordered = [...group].sort((a,b)=>data.servers.indexOf(owner(a))-data.servers.indexOf(owner(b)));
    const members = ordered.map(r=>{
      const s = owner(r), report = data.evidence?.[data.rows.indexOf(r)];
      const consistent = r.mode==='direct' ? s.kind==='direct' : s.kind==='view';
      const conflict = capacity?.conflict || report?.state==='conflict';
      const linked = share && !conflict && consistent && s.status==='ready' && s.pool===pool &&
        report?.state==='pool-reported' && report.protocol===r.protocol;
      let label='Declared only';
      if (!share) label=mode==='block'?'LUN declared':'Local disk declared';
      else if (conflict) label='Conflicting reports';
      else if (s.status==='stale') label='Stale';
      else if (s.status==='offline') label='Offline';
      else if (s.status==='ready' && (!consistent || s.pool!==pool)) label='Check mapping';
      else if (linked) label=s.kind==='direct'?'Direct share':'Shared + local';
      return {server:s,linked,label:protocols.length>1?label+' · '+r.protocol:label};
    });
    volumes.push({key,share,nas,capacity:share?capacity:null,members,
      title:nas?nas.status.name||nas.id:pool,detail:nas?pool+' / '+root:root,
      option:protocols.join(' / ')+' · '+pool+' / '+root,
      note:share?'Lines show matching agent pool reports. Mounts and paths are unverified.':
        mode==='block'?'LUN identity is unverified.':'The local disk is declared in Storage settings.'});
  }
  // An agent's separate cache is not the same as a declared local disk.
  for (const s of data.servers) {
    if (s.status!=='ready' || s.kind!=='view' || !s.local) continue;
    volumes.push({key:JSON.stringify(['cache',s.node,s.endpoint]),title:s.name,detail:'Local cache',
      option:'Local cache · '+s.name,capacity:s.local,members:[{server:s,linked:true,label:'Local cache'}],
      note:'Local model cache space reported by the storage agent.'});
  }
  return volumes.sort((a,b)=>Number(!!b.share)-Number(!!a.share));
}

function showTopology(root, volumes, selected) {
  if (!volumes.length) return;
  const section=document.createElement('section');
  section.dataset.topology='';
  section.className='resource-box';
  section.innerHTML=`<div class="resource-line"><h2>Storage topology</h2>
    <select aria-label="Inspect volume">${volumes.map(v=>`<option value="${esc(v.key)}">${esc(v.option)}</option>`).join('')}</select></div>
    <div class="vol-inspect"></div>`;
  root.prepend(section);
  const select=section.querySelector('select'), panel=section.querySelector('.vol-inspect');
  if (volumes.some(v=>v.key===selected)) select.value=selected;
  const paint=()=>{
    const v=volumes[select.selectedIndex];
    const nodes=v.members.map(({server,linked,label})=>`<a class="btn" href="#node-${encodeURIComponent(server.node)}"
      ${linked?'data-linked':'data-unverified'}>${icon('system')}<span>${esc(server.name)}<small>${esc(label)}</small></span></a>`).join('');
    const count=v.members.filter(m=>m.linked).length;
    panel.innerHTML=volumeMap(!!v.nas,esc(v.title),esc(v.detail),nodes)+
      `<div class="vol-reading"><h3>${count} of ${v.members.length} matching ${v.members.length===1?'report':'reports'}</h3>
        <p class="sub">${v.note}</p>${capacity(v.capacity)}
        ${v.nas?`<a class="btn" href="#nas/${encodeURIComponent(v.nas.id)}">NAS dashboard</a>`:
          v.share?'<span class="sub">NAS identity unconfirmed</span>':''}</div>`;
    connectVolume(panel.querySelector('.resource-map'));
  };
  select.onchange=paint;
  paint();
}

function overview(data, appliances, fleet) {
  const { servers=[], pools=[], rows=[] } = data ?? {};
  const owner = r => servers.find(s=>s.node===r.node && s.endpoint===r.endpoint);
  const links = rows.filter(owner);
  const shares = links.filter(r=>['SMB','NFS'].includes(r.protocol));
  const evidence = r => {
    const s = owner(r);
    const report=data.evidence?.[rows.indexOf(r)];
    if(report?.protocol===r.protocol){
      if(report.state==='conflict')return 'Conflicting pool reports';
      if(report.state!=='pool-reported')return r.mode==='block'?'Declared · LUN identity unverified':'Declared';
      if((s.kind==='direct')!==(r.mode==='direct'))return 'Check mapping';
      return 'Pool reported · Mount unverified'+(s.kind==='direct'?' · No separate local model cache':'')+
        (Number.isFinite(report.at)?' · '+new Date(report.at).toLocaleString():'');
    }
    if (r.mode==='local'||r.mode==='block'||s.status!=='ready') return 'Declared';
    if (s.pool!==r.pool || (s.kind==='direct')!==(r.mode==='direct')) return 'Check mapping';
    return s.kind==='direct' ? 'Volume matches · No separate local model cache' : 'Volume matches';
  };
  const path = r => `<div class="vol-map">${nodeLink(owner(r))}<span>${esc(r.protocol)} · ${esc(r.mode)} · ${evidence(r)}</span>
    <code>${esc(r.root)} · ${esc(r.path)}</code></div>`;
  const local = servers.filter(s=>s.local && s.status==='ready').map(s=>card(s.name,'Local cache space · Storage Agent',
    capacity(s.local)+nodeLink(s)));
  const block = [], shared = [];
  for (const id of new Set(links.map(r=>r.pool))) {
    const group=links.filter(r=>r.pool===id), mode=group[0].mode;
    const body=group.map(path).join('');
    if (mode==='local') local.push(card(id,'Local disk · Registry',body));
    else if (mode==='block') block.push(card(id,'LUN · Registry',body));
    else shared.push(card(id,[...new Set(group.map(r=>r.protocol))].join(' / '),
      capacity(pools.find(p=>p.id===id))+body));
  }
  // An ID match alone does not establish a mount. Only associate nodes with a
  // unique reporting pool when every provider has returned current telemetry.
  const certain=appliances.every(x=>x.status && Number.isInteger(x.revision) && x.revision===data?.revision);
  const provider=id=>{
    if (!certain) return null;
    const matches=appliances.filter(a=>a.status.pools.some(p=>p.poolId===id));
    return matches.length===1?matches[0]:null;
  };
  const volumes=topologyVolumes(data,links,owner,provider);
  const devices = appliances.map(d=>{
    const status=d.status;
    const pools=status?.pools ?? [];
    const details=pools.map(pool=>{
      const unique=provider(pool.poolId)===d;
      const mapped=new Set(shares.filter(r=>r.pool===pool.poolId).map(owner));
      return `<div class="vol-map"><strong>${esc(pool.poolId)} · ${esc(pool.health)}</strong>${capacity(pool)}
        ${unique && mapped.size ? `<div class="vol-links"><span>Mapped nodes</span>${[...mapped].map(nodeLink).join('')}</div>` : ''}
        ${!unique && mapped.size ? '<span class="warn">Check pool identity before assigning nodes.</span>' : ''}</div>`;
    }).join('');
    return card(status?.name || d.id,status ? status.hostname || d.id : d.enabled ? 'Telemetry unavailable' : 'Inventory only',
      details+`<a class="btn" href="#nas/${encodeURIComponent(d.id)}">NAS dashboard</a>`);
  });
  const unclassified = [];
  for (const s of servers) {
    const report=s.status==='ready' && s.pool;
    if (report && !shares.some(r=>r.node===s.node && r.pool===s.pool)) {
      unclassified.push(card(s.pool,'Agent volume · No matching share mapping',capacity(s.shared)+nodeLink(s)));
    } else if (!report && !links.some(r=>r.node===s.node)) {
      const n=fleet.nodes.find(n=>n.id===s.node);
      const spec=n?.specs;
      if (n?.online && spec?.diskTotal>0 && spec.diskFree!=null) {
        unclassified.push(card(s.name,'Lemonade model disk · Type unknown',
          capacity({total:spec.diskTotal,free:spec.diskFree})+nodeLink(s)));
      }
    }
  }
  const content=section('Network storage',devices)+section('Shares',shared)+section('Local storage',local)+
    section('Block storage',block)+section('Other reported volumes',unclassified);
  return {volumes,html:(rows.length!==links.length ? '<p class="warn">Disconnected mappings are hidden. Review them in Storage settings.</p>' : '')+
    (content || (!data ? '' : '<p class="card">No storage reported or mapped yet.</p>'))};
}

export async function storageView(box,getFleet,selected) {
  box.innerHTML=`<div class="head"><div><h1>Storage</h1><p class="sub" role="status">Reading storage…</p></div>
    <div class="plan-actions"><button class="btn" disabled>Refresh</button>
    <a class="btn" href="#settings-storage">Storage settings</a><a class="btn main" href="#nas-setup">Set up NAS</a></div></div>
    <div data-volumes></div>`;
  const status=box.querySelector('[role=status]'), refresh=box.querySelector('button');
  refresh.onclick=()=>storageView(box,getFleet,box.querySelector('[data-topology] select')?.value);
  const [inventory,nas]=await Promise.allSettled([send('POST','api/settings/storage',{}),devices()]);
  if (!status.isConnected) return;
  const warnings=[];
  if (inventory.status==='rejected') warnings.push('Storage registry unavailable.');
  if (nas.status==='rejected') warnings.push('Appliance list unavailable.');
  if (inventory.value?.servers.some(s=>['offline','stale','incomplete'].includes(s.status))) warnings.push('Some agent readings are missing or stale.');
  status.textContent=['Snapshot at '+new Date().toLocaleTimeString()+'.',...warnings].join(' ');
  const root=box.querySelector('[data-volumes]');
  const {html,volumes}=overview(inventory.value,nas.value??[],getFleet());
  root.innerHTML=html;
  showTopology(root,volumes,selected);
  refresh.disabled=false;
}
