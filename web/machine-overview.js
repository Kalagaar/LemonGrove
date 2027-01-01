import { icon } from './icons.js';
import { certificateCenter, certificateAlerts } from './agent-life.js';
import { machineHref, syncMachine, supportsAgent } from './machine-checks.js';
import { onboard, hasDraft } from './machine-onboarding.js';
import { machineState, telemetry } from './machine-telemetry.js';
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

/** The fleet stream can be silent before the first Lemonade server is installed. */
export function machineOverview(container,fleet,dialog,initialId='') {
  const root=document.createElement('div');
  root.className='machine-overview';
  container.replaceChildren(root);
  root.innerHTML=`<div class="head"><div><h1>Machines</h1>
    <p class="sub">Monitor hosts and guests independently of Lemonade.</p></div>
    <div class="acts"><a class="btn" data-manage href="#machines/manage">Manage</a>
    <button class="btn" data-certs disabled>Certificates</button><button class="btn" data-refresh>Refresh</button><button class="btn main" data-add disabled>Add machine</button></div></div>
    <button class="btn" data-resume hidden>Resume draft</button>
    <div class="mo-summary"></div><p class="sub mo-message" role="status">Reading the machine registry…</p>
    <div class="mo-layout"><div class="mo-index" hidden><select aria-label="Select machine"></select><label>Find a machine<input type="search" placeholder="Name or ID"></label>
      <div class="mo-picker"></div></div><div class="mo-groups"></div></div>
    <p class="sub mo-foot">Service readings come from Lemonade. Shared GPU memory may also appear in RAM. Host and guest totals are separate.</p>`;
  const message=root.querySelector('.mo-message'), groups=root.querySelector('.mo-groups');
  const summary=root.querySelector('.mo-summary');
  const counts=['Registered machines','Connected machine agents','Online services / total','Unassigned services'].map(label=>{
    const box=add(summary,'div','');
    const value=add(box,'b','num','—');
    add(box,'span','sub',label);
    return value;
  });
  let registry, failed=false,selected=initialId,notice='',clockAt=performance.now(),readingAt=0,requestId=0,pendingRead=false;
  const index=root.querySelector('.mo-index'), picker=root.querySelector('.mo-picker');
  const manage=root.querySelector('[data-manage]');
  manage.href=machineHref(selected,true);
  const find=index.querySelector('input'),compact=index.querySelector('select');
  compact.onchange=()=>{find.value='';choose(compact.value);};
  const open=(mode,machine)=>onboard(dialog,registry,(result,id,msg)=>{
    if(!root.isConnected)return;
    ++requestId;pendingRead=false;
    notice=msg;
    if(id){selected=id;find.value='';syncMachine(id);}
    accept(result);
    if(id)cards.get(id)?.card.scrollIntoView({block:'nearest'});
  },mode,machine);
  root.querySelector('[data-add]').onclick=()=>open('choose');
  root.querySelector('[data-resume]').onclick=()=>open('resume');
  const certs=root.querySelector('[data-certs]');
  certs.onclick=()=>certificateCenter(registry,dialog,body=>send('POST','api/settings/machines',body),
    (data,id)=>{
      if(!root.isConnected)return;
      ++requestId;pendingRead=false;selected=id;find.value='';syncMachine(id);
      const last=data.rows.find(r=>r.id===id)?.pair;
      notice=last?.suspended?'Collection suspended. Verify and resume after checking both certificates.':'Certificate status updated. Check the latest reading.';
      accept(data,true);
    },()=>load(true));
  root.querySelector('[data-refresh]').onclick=()=>load(true);
  function matches(id,title) {
    return !id || title.toLowerCase().includes(find.value.toLowerCase().trim());
  }
  find.oninput=()=>{
    const active=Array.from(picker.children).find(b=>b.dataset.id===selected);
    if(active && !matches(selected,active.firstElementChild.textContent)) {
      notice='';
      selected='';
      syncMachine('');
    }
    update(fleet);
  };
  function choose(id){
    if(!id) find.value='';
    selected=id;notice='';
    syncMachine(id);
    update(fleet);
  }
  const cards=new Map();
  function update(nextFleet,force=false) {
    if (!root.isConnected) return;
    if(nextFleet!==fleet)clockAt=performance.now();
    fleet=nextFleet;
    const nodes=fleet.nodes, byId=new Map(nodes.map(n=>[n.id,n]));
    const assigned=new Set();
    const rows=registry?.rows??[];
    const instances=new Map((registry?.instances??[]).map(n=>[n.node,n]));
    const now=fleet.t+Math.trunc(performance.now()-clockAt);
    const missing=registry && selected && selected!==':free' && !rows.some(m=>m.id===selected);
    index.hidden=!rows.length&&!missing;
    compact.value=selected;
    manage.href=machineHref(selected,true);
    let connected=0,visible=0;
    for(const b of picker.children){
      b.hidden=!matches(b.dataset.id,b.firstElementChild.textContent);
      b.setAttribute('aria-pressed',String(b.dataset.id===selected));
    }
    for (const machine of rows) {
      const linked=machine.links.flatMap(link=>{
        const node=byId.get(link.node), current=instances.get(link.node);
        if (!node || !current?.endpoint || current.endpoint!==link.endpoint || assigned.has(node.id)) return [];
        assigned.add(node.id);
        return [node];
      });
      if (!cards.has(machine.id)) {
        const host=rows.find(m=>m.id===machine.parent);
        const description=[machine.id,kinds[machine.kind],machine.os,host?'Parent · '+host.name:''].filter(Boolean).join(' · ');
        const c=group(groups,machine.name,description,machine.kind);
        cards.set(machine.id,c);
        const bar=add(c.card,'div','mo-actions');
        c.state=add(bar,'span','mo-agent');
        const controls=add(bar,'div','acts');
        const command=(name,fn)=>{add(controls,'button','btn',name).onclick=fn;};
        if(!machine.pair && supportsAgent(machine) && !machine.links.some(l=>instances.get(l.node)?.reserved||instances.get(l.node)?.production)) command('Connect agent',()=>open('pair',machine));
        if(machine.pair?.node==='@machine')command('Diagnostics',()=>open('diagnostics',machine));
        if(!machine.pair||machine.pair.node==='@machine')command('Link Lemonade',()=>open('link',machine));
        if(machine.pair?.node==='@machine'){
          c.panel=add(c.card,'div','mt-panel');
          c.draw=telemetry(c.panel,machine,registry.revision);
          c.view=add(controls,'button','btn','View telemetry');
          c.view.onclick=()=>choose(machine.id);
        }
      }
      const c=cards.get(machine.id);
      const info=registry.standalone?.[machine.id];
      const state=!machine.pair && machine.links.some(l=>instances.get(l.node)?.legacy)?'Existing binding':machineState(machine,info,now);
      if(state==='Connected')connected++;
      text(c.state,'Agent · '+state);
      c.state.dataset.state=state==='Connected'?'Online':state;
      const item=c.item??=Array.from(picker.children).find(b=>b.dataset.id===machine.id);
      if(item)text(item.lastElementChild,state);
      c.card.hidden=!!item?.hidden || (!!selected && selected!==machine.id);
      if(!c.card.hidden)visible++;
      if(c.panel) {
        c.panel.hidden=machine.id!==selected;
        c.view.hidden=!c.panel.hidden;
        if(!c.panel.hidden)c.draw(info,now,force);
      }
      paint(c,linked,machine.kind,now,machine.links.length-linked.length);
    }
    const rest=nodes.filter(n=>!assigned.has(n.id));
    if (rest.length) {
      if (!cards.has(null)) cards.set(null,group(groups,registry?'Unassigned instances':'Lemonade instances',
        registry?'No current machine link':'Machine assignments unavailable'));
      cards.get(null).card.hidden=(!failed && !!selected && selected!==':free') || !matches(':free','Unassigned instances');
      if(!cards.get(null).card.hidden)visible++;
      paint(cards.get(null),rest,null,now);
    } else if (cards.has(null)) {
      cards.get(null).card.remove();cards.delete(null);
    }
    const free=picker.querySelector('[data-id=":free"]');
    if(free){
      free.hidden=free.hidden||!rest.length;
      const option=compact.options[compact.options.length-1];
      option.hidden=option.disabled=!rest.length;
    }
    if(registry&&!rest.length&&selected===':free'){selected='';return update(fleet);}
    const online=nodes.filter(n=>reading(n,now).live).length;
    [registry?rows.length:'—',registry?connected:'—',online+' / '+nodes.length,registry?rest.length:'—'].forEach((value,i)=>text(counts[i],String(value)));
    certs.disabled=!registry||!dialog;
    const alerts=certificateAlerts(registry);
    text(certs,alerts?'Certificates · '+alerts:'Certificates');
    certs.classList.toggle('warn',alerts>0);
    root.querySelector('[data-add]').disabled=!registry||!dialog;
    root.querySelector('[data-resume]').hidden=!registry||!hasDraft()||!dialog;
    if (registry || failed) text(message,failed?'Machine registry unavailable. Instance readings are shown without assignments.':
      missing?'Requested machine unavailable. Choose another machine or show all machines.':
      !visible&&find.value.trim()?'No matching machines or unassigned instances. Clear the search to show all.':
      notice?notice:!rows.length && !nodes.length?'No machines or servers yet. You can register a machine before installing Lemonade.':'');
    message.hidden=!message.textContent;
  }
  function accept(data,force=false){
    const same=registry && registry.revision===data.revision &&
      JSON.stringify(registry.instances.map(n=>[n.node,n.endpoint]))===JSON.stringify(data.instances.map(n=>[n.node,n.endpoint]));
    const retained=new Map([...cards.values()].flatMap(c=>[...c.rows]));
    const focus=[...retained].find(([,row])=>row.card.contains(document.activeElement))?.[0];
    const initial=!registry;
    registry=data;failed=false;
    if(!same){
      cards.clear();groups.replaceChildren();picker.replaceChildren();compact.replaceChildren();
      if(initial&&!selected&&!focus)selected=data.rows.find(m=>m.pair?.node==='@machine')?.id||'';
      const item=(id,title,sub)=>{
        compact.add(new Option(title,id));
        const b=add(picker,'button','');
        b.dataset.id=id;b.onclick=()=>choose(id);
        add(b,'b','',title);add(b,'small','sub',sub);
      };
      item('','All machines',count(data.rows.length,'registered machine'));
      for(const row of data.rows)item(row.id,row.name+' · '+row.id,'');
      item(':free','Unassigned instances','Lemonade');
    }
    update(fleet,force);
    if(!same)for(const card of cards.values())for(const [id,row] of card.rows){
      if(retained.get(id)?.card.querySelector('details').open)row.card.querySelector('details').open=true;
      if(id===focus)row.card.querySelector('summary').focus({preventScroll:true});
    }
  }
  async function load(manual=false){
    if(pendingRead)return;
    const id=++requestId;
    readingAt=performance.now();pendingRead=true;
    if(manual)notice='';
    try {
      const data=await send('POST','api/settings/machines',{action:'list'});
      if(id!==requestId||!root.isConnected)return;
      if(!Array.isArray(data.rows)||!Array.isArray(data.instances)||!data.rows.every(m=>
        typeof m?.id==='string'&&Array.isArray(m.links)&&m.links.every(l=>typeof l?.node==='string'))||
        !data.instances.every(n=>typeof n?.node==='string'))throw Error();
      accept(data,manual);
    } catch {
      if(id!==requestId||!root.isConnected)return;
      registry=null;failed=true;cards.clear();groups.replaceChildren();picker.replaceChildren();compact.replaceChildren();update(fleet);
    } finally {if(id===requestId)pendingRead=false;}
  }
  update(fleet);
  void load();
  update.poll=()=>{
    if(!root.isConnected)return;
    update(fleet);
    if(performance.now()-readingAt>=30000)void load();
  };
  return update;
}
