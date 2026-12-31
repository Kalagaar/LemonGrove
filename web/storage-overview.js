import { send } from './login.js';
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
  const devices = appliances.map(d=>{
    const status=d.status;
    const pools=status?.pools ?? [];
    const certain=appliances.every(x=>x.status && x.revision===data?.revision);
    const details=pools.map(pool=>{
      const unique=certain && appliances.filter(a=>a.status.pools.some(p=>p.poolId===pool.poolId)).length===1;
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
  return (rows.length!==links.length ? '<p class="warn">Disconnected mappings are hidden. Review them in Storage settings.</p>' : '')+
    (content || (!data ? '' : '<p class="card">No storage reported or mapped yet.</p>'));
}

export async function storageView(box,getFleet) {
  box.innerHTML=`<div class="head"><div><h1>Storage</h1><p class="sub" role="status">Reading storage…</p></div>
    <div class="plan-actions"><button class="btn" disabled>Refresh</button>
    <a class="btn" href="#settings-storage">Storage settings</a><a class="btn main" href="#nas-setup">Set up NAS</a></div></div>
    <div data-volumes></div>`;
  const status=box.querySelector('[role=status]'), refresh=box.querySelector('button');
  refresh.onclick=()=>storageView(box,getFleet);
  const [inventory,nas]=await Promise.allSettled([send('POST','api/settings/storage',{}),devices()]);
  if (!box.isConnected) return;
  const warnings=[];
  if (inventory.status==='rejected') warnings.push('Storage registry unavailable.');
  if (nas.status==='rejected') warnings.push('Appliance list unavailable.');
  if (inventory.value?.servers.some(s=>['offline','stale','incomplete'].includes(s.status))) warnings.push('Some agent readings are missing or stale.');
  status.textContent=['Snapshot at '+new Date().toLocaleTimeString()+'.',...warnings].join(' ');
  box.querySelector('[data-volumes]').innerHTML=overview(inventory.value,nas.value??[],getFleet());
  refresh.disabled=false;
}
