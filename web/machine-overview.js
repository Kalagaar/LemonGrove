import { icon } from './icons.js';
import { send } from './login.js';

const kinds = { 'bare-metal':'Bare metal', vm:'Virtual machine', lxc:'LXC', container:'Container' };
const valid = n => Number.isFinite(n) && n >= 0;
const gb = n => n.toLocaleString('en',{maximumFractionDigits:2})+' GB';
const count = (n,label) => n+' '+label+(n===1?'':'s');
const text = (element,value) => { if (element.textContent !== value) element.textContent=value; };

function add(parent,tag,cls,value) {
  const item=document.createElement(tag);
  item.className=cls;
  if (value !== undefined) item.textContent=value;
  parent.append(item);
  return item;
}

// Use the clock of the fleet snapshot. A failed poll can leave online=true for one interval.
// The wire snapshot does not contain pollSeconds, so use the maximum collector freshness window.
function reading(node,now) {
  const seen=node.lastSeen;
  const age=now-seen;
  const known=valid(seen) && seen>0 && valid(now) && Number.isFinite(new Date(seen).getTime());
  const ago=!known?'No successful reading':age<0?'Check clock':age<60000?Math.floor(age/1000)+'s ago':
    age<3600000?Math.floor(age/60000)+'m ago':new Date(seen).toLocaleString();
  if (!node.online) return { state:!known && node.error==='Not read yet'?'Waiting':'Offline',ago };
  if (!known || age<0 || age>125000 || node.error) return { state:'Stale',ago };
  return { state:'Online',ago,live:true };
}

function meter(parent,label,symbol) {
  const cell=add(parent,'div','mo-meter');
  const caption=add(cell,'div','mo-caption');
  caption.innerHTML=icon(symbol);
  add(caption,'span','',label);
  const number=add(cell,'div','mo-value num');
  const bar=add(cell,'progress','');
  bar.setAttribute('aria-hidden','true');
  return (value,total,memory=false)=>{
    const known=valid(value) && (memory || value<=100);
    const scale=valid(total) && total>0;
    const used=known?(memory?gb(value):Math.round(value)+'%'):'—';
    text(number,used+(memory && scale?' / '+gb(total):''));
    cell.classList.toggle('mo-missing',!known);
    bar.hidden=!known || !scale || value>total;
    if (!bar.hidden) { bar.max=total;bar.value=value; }
  };
}

function instance(parent) {
  const card=add(parent,'div','mo-instance');
  const line=add(card,'div','mo-line');
  const name=add(line,'h3','');
  const status=add(line,'span','mo-status');
  const time=add(line,'span','sub num');
  const scope=add(card,'div','sub mo-scope');
  const grid=add(card,'div','mo-readings');
  const cpu=meter(grid,'CPU','cpu'), ram=meter(grid,'RAM','ram');
  const gpu=meter(grid,'GPU','gpu'), vram=meter(grid,'GPU memory','gpu'), npu=meter(grid,'NPU','npu');
  const details=add(card,'details','mo-details');
  add(details,'summary','','Hardware details');
  const info=add(details,'div','sub');
  return { card, update(node,kind,now) {
    const { state,ago,live }=reading(node,now);
    const specs=node.specs;
    const m=live?node.meters??{}:{};
    text(name,node.name||node.id);
    text(time,ago);
    text(status,state);
    status.dataset.state=state;
    const mismatch=kind && node.machine && kind!==node.machine;
    const type=kinds[kind||node.machine];
    text(scope,[mismatch?'Instance scope · Machine type mismatch':type?type+' · Instance view':'Instance view · Machine type unknown',
      node.production?'Production':'',node.maintenanceUntil?'Maintenance':'',
      specs?.sharedMemory?'Shared GPU memory':''].filter(Boolean).join(' · '));
    cpu(m.cpu,100);
    ram(m.ram,live?node.ramTotal:null,true);
    gpu(m.gpu,100);
    vram(m.gpuMem,live?node.gpuMemTotal:null,true);
    npu(node.hasNpu===false || node.npuUsable===false?null:m.npu,100);
    const hardware=[specs?.cpu,...(specs?.gpus??[]).map(g=>g.name),specs?.npuFamily,
      node.hasNpu && node.npuUsable===false?'No usable NPU backend':'',specs?.osDetail||specs?.os,
      node.version?'Lemonade '+node.version:''].filter(Boolean);
    text(info,(live?'':'Last reported · ')+(hardware.join(' · ')||'Hardware not reported'));
  }};
}

function group(parent,heading,detail,kind) {
  const card=add(parent,'article','card mo-group');
  const header=add(card,'div','mo-line mo-header');
  add(header,'span','mo-icon').innerHTML=icon(kinds[kind]?kind:'system');
  const title=add(header,'div','mo-title');
  add(title,'h2','',heading);
  add(title,'div','sub',detail);
  const total=add(header,'span','mo-total num');
  const note=add(card,'p','sub mo-note');
  return { card,total,note,rows:new Map() };
}

function paint(group,nodes,kind,now,missing=0) {
  const current=new Set(nodes.map(n=>n.id));
  for (const [id,row] of group.rows) if (!current.has(id)) { row.card.remove();group.rows.delete(id); }
  for (const node of nodes) {
    if (!group.rows.has(node.id)) group.rows.set(node.id,instance(group.card));
    group.rows.get(node.id).update(node,kind,now);
  }
  const up=nodes.filter(n=>reading(n,now).live).length;
  text(group.total,count(nodes.length,'instance')+(nodes.length?' · '+up+' online':''));
  text(group.note,missing?count(missing,'link')+' missing or changed. Review the machine registration.':
    nodes.length?'':'No Lemonade instance linked yet.');
  group.note.hidden=!group.note.textContent;
}

/** One registry lookup on entry. Fleet refreshes update the existing instance elements in place. */
export function machineOverview(container,fleet) {
  const root=document.createElement('div');
  root.className='machine-overview';
  container.replaceChildren(root);
  root.innerHTML=`<div class="head"><div><h1>Machines</h1>
    <p class="sub">Lemonade readings by instance. Guest and container values do not establish host totals.</p></div>
    <a class="btn main" href="#settings-machines">Add or register a machine</a></div>
    <div class="mo-summary"></div><p class="sub mo-message" role="status">Reading the machine registry…</p>
    <div class="mo-groups"></div>
    <p class="sub mo-foot">Times are relative to the latest fleet snapshot. A dash means no current reading. Shared memory may also appear in RAM.</p>`;
  const message=root.querySelector('.mo-message'), groups=root.querySelector('.mo-groups');
  const summary=root.querySelector('.mo-summary');
  const counts=['Registered machines','Instances','Online','Unassigned'].map(label=>{
    const box=add(summary,'div','');
    const value=add(box,'b','num','—');
    add(box,'span','sub',label);
    return value;
  });
  let registry, failed=false;
  const cards=new Map();
  function update(nextFleet) {
    if (!root.isConnected) return;
    fleet=nextFleet;
    const nodes=fleet.nodes, byId=new Map(nodes.map(n=>[n.id,n]));
    const assigned=new Set();
    const rows=registry?.rows??[];
    const instances=new Map((registry?.instances??[]).map(n=>[n.node,n]));
    const now=fleet.t;
    for (const machine of rows) {
      const linked=machine.links.flatMap(link=>{
        const node=byId.get(link.node), current=instances.get(link.node);
        if (!node || !current?.endpoint || current.endpoint!==link.endpoint || assigned.has(node.id)) return [];
        assigned.add(node.id);
        return [node];
      });
      if (!cards.has(machine.id)) {
        const host=rows.find(m=>m.id===machine.parent);
        const description=[kinds[machine.kind],machine.os,host?'Parent · '+host.name:''].filter(Boolean).join(' · ');
        cards.set(machine.id,group(groups,machine.name,description,machine.kind));
      }
      paint(cards.get(machine.id),linked,machine.kind,now,machine.links.length-linked.length);
    }
    const rest=nodes.filter(n=>!assigned.has(n.id));
    if (rest.length) {
      if (!cards.has(null)) cards.set(null,group(groups,registry?'Unassigned instances':'Lemonade instances',
        registry?'No current machine link':'Machine assignments unavailable'));
      paint(cards.get(null),rest,null,now);
    } else if (cards.has(null)) {
      cards.get(null).card.remove();cards.delete(null);
    }
    const online=nodes.filter(n=>reading(n,now).live).length;
    [registry?rows.length:'—',nodes.length,online,registry?rest.length:'—'].forEach((value,i)=>text(counts[i],String(value)));
    if (registry || failed) text(message,failed?'Machine registry unavailable. Instance readings are shown without assignments.':
      !rows.length && !nodes.length?'No machines or servers yet. You can register a machine before installing Lemonade.':'');
    message.hidden=!message.textContent;
  }
  update(fleet);
  void send('POST','api/settings/machines',{action:'list'}).then(data=>{
    if (!root.isConnected) return;
    if (!Array.isArray(data.rows) || !Array.isArray(data.instances) || !data.rows.every(m=>
      typeof m?.id==='string' && Array.isArray(m.links) && m.links.every(l=>typeof l?.node==='string')) ||
      !data.instances.every(n=>typeof n?.node==='string')) throw Error();
    registry=data;
    // Regroup without losing disclosures opened while the registry request was pending.
    const pending=cards.get(null);
    if (pending) {
      const retained=pending.rows;
      const focus=[...retained].find(([,row])=>row.card.contains(document.activeElement))?.[0];
      pending.card.remove();cards.delete(null);
      update(fleet);
      for (const card of cards.values()) for (const [id,row] of card.rows) {
        if (retained.get(id)?.card.querySelector('details').open) row.card.querySelector('details').open=true;
        if (id===focus) row.card.querySelector('summary').focus({preventScroll:true});
      }
    } else update(fleet);
  }).catch(()=>{
    if (!root.isConnected) return;
    registry=null;failed=true;update(fleet);
  });
  return update;
}
