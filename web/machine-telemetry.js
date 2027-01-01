import { icon } from './icons.js';
import { send } from './login.js';

const GiB=2**30;
const number=n=>n.toLocaleString('en',{maximumFractionDigits:2});
const time=t=>new Date(t).toLocaleTimeString('en-GB');
const has=n=>Number.isFinite(n)&&n>=0;
const metrics=[
  ['cpu','CPU','cpu','%'],['ramUsed','RAM','ram','GiB','ramTotal'],
  ['gpu','GPU','gpu','%'],['npu','NPU','npu','%'],
  ['diskUsed','Disk','disk','GiB','diskTotal'],['rx','Network in','read','rate'],
  ['gpuUsed','GPU memory','gpuMem','GiB','gpuTotal'],['read','Disk read','read','rate'],
  ['write','Disk write','disk','rate'],['tx','Network out','up','rate']
];
const rateUnits=['B/s','KiB/s','MiB/s','GiB/s','TiB/s','PiB/s'];
function display(n,unit){
  if(unit!=='rate')return [number(unit==='GiB'?n/GiB:n),unit];
  let i=0;
  while(n>=1024&&i<rateUnits.length-1){n/=1024;i++;}
  return [number(n),rateUnits[i]];
}
function show(n,unit){
  if(!has(n))return '—';
  const [value,label]=display(n,unit);
  return value+(label==='%'?'':' ')+label;
}
const period=900000;
export function machineState(machine,info,now){
  if(!machine.pair)return info?.configured?'Ready to verify':'Not paired';
  if(machine.pair.node!=='@machine')return 'Inventory only';
  if(machine.pair.suspended)return 'Suspended';
  if(!info?.eligible)return 'Unavailable';
  const s=info.latest;
  if(!s)return 'Waiting';
  if(s.error||s.source!=='agent'||s.scope!==machine.pair.scope)return 'Check failed';
  if(!has(s.t)||s.t>now+30000||now-s.t>90000||!has(s.at)||s.at>now+30000||now-s.at>90000)return 'Stale';
  return 'Connected';
}

// The chart uses the console clock for spacing. Never bridge a missing
// sample or mix measurements from different scopes or services.
function plot(root,samples,now,windowMs,metric,scope) {
  const [key,label,,unit,total]=metric;
  const start=now-windowMs;
  const points=samples.filter(p=>p.t>=start && p.t<=now);
  const known=p=>!p.error&&p.scope===scope&&p.source==='agent'&&has(p[key])&&(unit!=='%'||p[key]<=100);
  const valid=points.filter(known);
  if(!valid.length){
    root.textContent='No '+label+' samples in this period. Missing measurements are unknown.';
    return;
  }
  const ceiling=unit==='%'?100:Math.max(1,...valid.map(s=>Math.max(s[key],has(s[total])?s[total]:0)));
  const [maximum,axisUnit]=display(ceiling,unit);
  const x=p=>1000*(p.t-start)/windowMs;
  const y=p=>150-150*p[key]/ceiling;
  const runs=[];
  let previous;
  for(const p of points) {
    if(!known(p)){previous=null;continue;}
    if(!previous||p.t-previous.t>60000)runs.push([]);
    runs.at(-1).push(p);
    previous=p;
  }
  const paths=runs.map(run=>{
    const d='M'+run.map(p=>x(p).toFixed(2)+' '+y(p).toFixed(2)).join('L');
    return `<path d="${d} V150 H${x(run[0])}Z" fill="var(--fill)"/>
      <path d="${d}${run.length===1?'v.01':''}" fill="none" stroke="var(--series)" stroke-width="${run.length===1?6:2}" stroke-linecap="round" vector-effect="non-scaling-stroke"/>`;
  }).join('');
  root.innerHTML=`<div class="mo-line"><b>${key==='rx'?'Network in':key==='diskUsed'?'Filesystem used':label} · ${axisUnit}</b><output class="num"></output></div>
    <div class="mt-plot"><span>${maximum}</span><span>0</span>
      <svg viewBox="0 0 1000 150" preserveAspectRatio="none" aria-hidden="true">${paths}</svg>
      <i></i><input aria-label="Explore ${label} samples" type="range" min="0" max="${points.length-1}" value="${points.length-1}"></div>
    <div class="mt-axis sub num">${[0,.5,1].map(f=>`<span>${time(start+windowMs*f)}</span>`).join('')}</div>`;
  const slider=root.querySelector('input');
  const select=i=>{
    const p=points[i];
    const value=time(p.t)+' · '+(known(p)?show(p[key],unit):'No data');
    root.querySelector('output').textContent=value;
    root.querySelector('i').style.left=(x(p)/10)+'%';
    slider.setAttribute('aria-valuetext',value);
    slider.value=String(i);
  };
  slider.oninput=()=>select(Number(slider.value));
  slider.onpointermove=e=>{
    if(e.pointerType!=='mouse')return;
    const target=start+windowMs*e.offsetX/slider.clientWidth;
    const i=points.findIndex(p=>p.t>=target);
    select(i<0?points.length-1:i===0||points[i].t-target<target-points[i-1].t?i:i-1);
  };
  select(points.length-1);
}

/** Fetch persisted history only for the selected machine. Fleet ticks never contact agents. */
export function telemetry(root,machine,revision) {
  const windows=machine.os==='Windows';
  let index=0,windowMs=period,samples=[],lastRead=-Infinity,pending=false,latest,clock,failed=false,loaded=false;
  root.innerHTML=`<div class="mo-line"><h3>Machine telemetry</h3>
    <div class="mt-period">${['15 min','1 hour','24 hours'].map(t=>`<button type="button">${t}</button>`).join('')}</div></div>
    <div class="mt-quality">${['Connection','Identity','Telemetry'].map(name=>`<div>${name}<b></b></div>`).join('')}</div>
    <p class="sub mt-source"></p><div class="mt-metrics"></div><div class="mt-chart"></div>
    <p class="sub mt-note"></p>`;
  const source=root.querySelector('.mt-source'), chart=root.querySelector('.mt-chart');
  const note=root.querySelector('.mt-note');
  const periods=[...root.querySelectorAll('.mt-period button')];
  periods.forEach((b,i)=>b.onclick=()=>{windowMs=period*[1,4,96][i];draw();});
  const tiles=metrics.map(([,label,symbol],i)=>{
    const b=document.createElement('button');
    b.type='button';
    b.innerHTML=`<span>${icon(symbol)} ${label}</span><b class="num"></b>`;
    b.onclick=()=>{index=i;draw();};
    root.querySelector('.mt-metrics').append(b);
    return b;
  });
  function draw(){
    const state=machineState(machine,latest,clock);
    const sample=latest?.latest;
    const current=state==='Connected'&&sample.scope!=='unknown'?sample:null;
    const noMetrics=!current||!metrics.some(([key])=>has(current[key]));
    const network=windows&&latest?.networkConfigured;
    const partial=!has(current?.cpu)||!has(current?.ramUsed)||(windows&&(
      !has(current?.diskUsed)||!has(current?.diskTotal)||!has(current?.ramTotal)||
      (network!==false&&(!has(current?.rx)||!has(current?.tx)))));
    const previous=current&&samples.findLast(s=>s.t<current.t);
    const ready=previous&&!previous.error&&previous.scope===current.scope&&previous.source==='agent'&&current.t-previous.t<=90000;
    const waiting=loaded&&!failed&&current&&!noMetrics&&!ready&&clock-current.t<60000&&
      has(current.ramUsed)&&['cpu','rx','tx','write','read'].every(key=>!has(current[key]));
    const quality=state!=='Connected'?'No current data':noMetrics?'No metrics':waiting?'Waiting for second sample':partial?'Partial':ready?'Active':'First reading';
    const trust=machine.pair.suspended?'Review before resume':state==='Connected'?'Verified':state==='Waiting'?'Paired':'Check required';
    const labels=[state,trust,quality];
    root.querySelectorAll('.mt-quality b').forEach((el,i)=>{
      el.textContent=labels[i];
      el.dataset.ok=String(i===2?quality==='Active':!!current);
    });
    const capacity=has(current?.diskTotal)?'Filesystem · '+show(current.diskUsed,'GiB')+' used of '+show(current.diskTotal,'GiB')+' · Mount unverified.':'';
    const last=samples.findLast(s=>!s.error&&s.scope===machine.pair.scope);
    source.textContent=['Machine agent '+machine.pair.version,windows?'Manual startup':'',machine.pair.scope,state,
      current?'Sample '+time(current.at):last?'Last reading '+new Date(last.t).toLocaleString():''].filter(Boolean).join(' · ');
    note.textContent=[failed&&loaded?'History unavailable. Showing previous samples.':'',
      latest?.reason||sample?.error||(state==='Stale'?'No recent sample. Check the agent and clock.':''),
      state==='Connected'&&(noMetrics?'Check the declared scope and available counters.':waiting?'Rates need two readings about 30 seconds apart.':partial?'Check guest limits and sensor access.':
        !ready?'Rates may need two consecutive readings about 30 seconds apart.':''),
      windows&&network===false?'Network collection disabled.':
        windows&&current&&network&&!waiting&&(!has(current.rx)||!has(current.tx))?'Check the selected adapter and link state.':'',
      windows&&has(current?.ramTotal)?'RAM visible to Windows · '+show(current.ramTotal,'GiB')+'.':'',
      capacity,'A dash means no current value.'].filter(Boolean).join(' ');
    periods.forEach((b,i)=>b.setAttribute('aria-pressed',String(period*[1,4,96][i]===windowMs)));
    tiles.forEach((b,i)=>{
      const [key,,,unit,total]=metrics[i];
      b.hidden=windows?!['cpu','ramUsed','diskUsed','rx','tx'].includes(key)||
        (['rx','tx'].includes(key)&&network!==true&&!samples.some(s=>has(s[key]))):
        i>5 && !has(current?.[key]) && !samples.some(s=>has(s[key]));
      b.setAttribute('aria-pressed',String(i===index));
      b.querySelector('b').textContent=show(current?.[key],unit);
      const label=windows&&key==='ramUsed'?'RAM visible to Windows · ':'Total ';
      b.title=has(current?.[total])?label+show(current[total],unit):'';
    });
    const slider=chart.querySelector('input');
    const focused=slider && document.activeElement===slider;
    const selected=focused?slider.getAttribute('aria-valuetext'):null;
    if(!loaded)chart.textContent=failed?'History unavailable. Waiting to retry.':'Reading history…';
    else if(waiting&&['cpu','rx','tx','write','read'].includes(metrics[index][0])&&!has(current[metrics[index][0]])&&
      !samples.some(s=>s.t>=clock-windowMs&&s.scope===current.scope&&!s.error&&has(s[metrics[index][0]])))
      chart.textContent='Waiting for second sample. Rates need two readings about 30 seconds apart.';
    else plot(chart,samples,clock,windowMs,metrics[index],machine.pair.scope);
    const next=chart.querySelector('input');
    if(focused&&next){
      next.focus({preventScroll:true});
      const point=samples.filter(p=>p.t>=clock-windowMs&&p.t<=clock).findIndex(p=>selected?.startsWith(time(p.t)));
      if(point>=0){next.value=String(point);next.oninput();}
    }
  }
  return (info,now,force=false)=>{
    const next=info?.latest?.t;
    const shifted=Number.isFinite(next)&&next>now&&next-now<=30000?next:now;
    const changed=!latest||next!==latest.latest?.t||machineState(machine,latest,clock)!==machineState(machine,info,shifted);
    clock=shifted;latest=info;
    if(changed)draw();
    if(pending||(!force&&!changed&&now-lastRead<30000)||!root.isConnected)return;
    pending=true;lastRead=now;
    void send('POST','api/settings/machines',{action:'telemetry',id:machine.id,revision}).then(data=>{
      if(!Array.isArray(data.samples))throw Error();
      samples=data.samples;
      failed=false;loaded=true;
    }).catch(()=>{failed=true;}).finally(()=>{
      pending=false;
      if(root.isConnected)draw();
    });
  };
}
