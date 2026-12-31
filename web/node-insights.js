import { esc } from './resources.js';
import { send } from './login.js';

const time=t=>Number.isFinite(t)?esc(new Date(t).toLocaleString()):'No sample';
const machineCall=body=>send('POST','api/settings/machines',body);

function events(requests,orders,agent=[]) {
  // Requests are polling intervals. Do not present them as individual prompts.
  const entries=[
    ...requests.map(r=>({t:r.t,source:'Lemonade',text:`${r.model} · ${r.count} completed in interval`})),
    ...orders.recent.map(c=>({t:c.ended??c.t,source:'Console',
      text:`${c.action} · ${c.model} · ${c.error?'failed':c.ended?'completed':'in progress'}`})),
    ...agent.map(e=>({t:e.t,source:'Machine registry',text:`${e.action} · ${e.result}`})),
  ].filter(e=>Number.isFinite(e.t)).sort((a,b)=>b.t-a.t).slice(0,40);
  return entries.length?`<ol class="wf-timeline">${entries.map(e=>
    `<li><small>${time(e.t)} · ${esc(e.source)}</small>${esc(e.text)}</li>`).join('')}</ol>`:
    '<p class="sub">No recent records from these sources.</p>';
}

export function nodeInsights(n,requests,orders) {
  const state=!n.online?'Check the service address, credentials and network.':
    n.warnings.length?'Review the current alerts and the last successful observation.':'Service reachable';
  const scope={vm:'VM',container:'Container',lxc:'LXC', 'bare-metal':'Bare metal'}[n.machine]||'Environment not declared';
  const ram=n.online && Number.isFinite(n.meters.ram)?n.meters.ram.toFixed(1)+' GB':'Unknown';
  return `<article class="card fields" data-insights>
    <div class="sh"><h2>Node diagnostics</h2><button class="btn" data-node-activity>Activity timeline</button></div>
    <div class="${n.online && !n.warnings.length?'ok':'warn'}">${state}</div>
    <dl class="wf-facts">
      <div><dt>Last good reading</dt><dd>${time(n.lastSeen)}</dd></div>
      <div><dt>Lemonade process · visible RAM</dt><dd>${ram} · ${esc(scope)}</dd></div>
      <div><dt>System logs</dt><dd>Not collected</dd></div>
    </dl>
    <details><summary>Recent requests and commands</summary>${events(requests,orders)}</details>
  </article>`;
}

// This is an explicit, point-in-time read of the console registry. It never polls an agent.
export async function nodeActivity(n,requests,orders) {
  const dialog=document.createElement('dialog');
  dialog.className='wf-activity';
  dialog.setAttribute('aria-label','Activity timeline');
  dialog.innerHTML=`<div class="fields"><div class="sh"><h2>${esc(n.name)} · Activity</h2>
    <button class="btn" type="button" autofocus>Close</button></div>
    <p class="sub">Snapshot of recent requests, commands and machine-wide events. System and service log files are not collected.</p>
    <div role="status">Reading the machine registry…</div><div data-events>${events(requests,orders)}</div></div>`;
  document.body.append(dialog);
  const close=()=>dialog.close();
  dialog.querySelector('button').onclick=close;
  window.addEventListener('hashchange',close);
  dialog.onclose=()=>{window.removeEventListener('hashchange',close);dialog.remove();};
  dialog.showModal();
  const status=dialog.querySelector('[role=status]');
  try {
    const {instances,rows,revision}=await machineCall({action:'list'});
    if (!dialog.open) return;
    const instance=instances.find(i=>i.node===n.id);
    const machine=instance && rows.find(m=>m.links.some(l=>l.node===n.id && l.endpoint===instance.endpoint));
    if (!machine) {
      status.textContent=instance?.reserved?'External binding. No registry history linked.':'No matching machine link. Check Settings → Machines.';
      return;
    }
    const result=await machineCall({action:'history',revision,id:machine.id});
    if (!dialog.open) return;
    status.textContent='Machine · '+machine.name+' · '+machine.links.length+' linked instance(s)';
    dialog.querySelector('[data-events]').innerHTML=events(requests,orders,result.events);
  } catch(e) {status.textContent='Machine history unavailable. '+e.message;}
}
