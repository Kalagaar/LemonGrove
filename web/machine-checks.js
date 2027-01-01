// Diagnostics are observations only. Never send local files or use them as a pairing ticket.
import { credentials, destination, setupGuide, sourceField } from './agent-setup.js';
import { icon } from './icons.js';

export const escapeText=value=>String(value??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const esc=escapeText;

export function machineHref(id,manage=false) {
  const route=manage?'#machines/manage':'#machines';
  return id&&!id.startsWith(':')?route+'?id='+encodeURIComponent(id):route;
}
export function syncMachine(id,manage=false) {
  if(location.hash.split('?')[0]!==machineHref('',manage))return;
  const href=machineHref(id,manage);
  if(location.hash!==href)history.replaceState(history.state,'',href);
}
export const windowsHost=m=>m.os==='Windows'&&['bare-metal','vm'].includes(m.kind);
export const supportsAgent=m=>m.os==='Linux'||windowsHost(m);

// Only use a single verified platform-specific build. Linux archives can share the same version.
export function windowsPackage(data){
  const list=data.windowsPackages;
  if(list?.length!==1)return;
  const [pkg]=list;
  if(pkg?.target==='win32-x64'&&pkg.protocol===2&&pkg.detached?.signature&&
     /^[a-f0-9]{64}$/.test(pkg.detached.signer)&&/^[a-f0-9]{64}$/.test(pkg.sha256))return pkg;
}

const label={platform:'Platform',account:'User account',acl:'File permissions',runtime:'Node.js',config:'Configuration',enrollment:'Enrollment',
  identity:'Agent identity',connection:'Connection',tls:'Mutual TLS',protocol:'Protocol',grants:'Permissions',
  time:'Report time',scope:'Measurement scope',trust:'Approved identity',cpu:'CPU',ram:'RAM',gpu:'GPU',
  npu:'NPU',disk:'Disk',network:'Network'};
const result={pass:'Passed',fail:'Blocked',warn:'Limited',skip:'Not checked'};
const localIds=['platform','runtime','config','tls','scope','cpu','ram','gpu','npu','disk','network'];
const invalid='Choose a preflight JSON report from the machine agent. Keep configuration and certificate files private.';

export function renderChecks(report,local=false,windows=false){
  const checks=report?.checks;
  const required=windows?['platform','runtime','account','acl','config','tls','disk','cpu','ram','network']:localIds;
  if(!Number.isSafeInteger(report?.checkedAt)||!Number.isFinite(new Date(report.checkedAt).getTime())||
    !Array.isArray(checks)||!checks.length||checks.length>24||new Set(checks.map(c=>c?.id)).size!==checks.length||
    (local&&!(windows&&checks.at(-1)?.state==='fail')&&!required.every(id=>checks.some(c=>c?.id===id)))||
    (local&&windows&&checks.some(c=>!required.includes(c?.id)))||
    checks.some(c=>!c||typeof c.id!=='string'||typeof c.state!=='string'||!Object.hasOwn(label,c.id)||!Object.hasOwn(result,c.state)||
      !['observed','expected','remediation'].every(k=>typeof c[k]==='string'&&c[k].length<=512)))throw Error(invalid);
  const optional=c=>c.state==='skip'&&c.note==='optional'&&['gpu','npu','disk','network'].includes(c.id);
  const waiting=c=>c.state==='skip'&&c.note==='waiting'&&['cpu','disk','network'].includes(c.id);
  const state=['fail','warn','skip','pass'].find(s=>checks.some(c=>c.state===s&&!optional(c)))??'skip';
  const title={fail:'Action required',warn:'Review limitations',skip:checks.some(waiting)?'Waiting for a second sample':'Some checks unavailable',pass:'Checks passed'}[state];
  return `<div class="join-result" data-outcome="${state}"><b>${title}</b><span>${local?'Local file':'Console'} · ${esc(new Date(report.checkedAt).toLocaleString())}</span></div>
    ${checks.map(c=>`<details class="join-check" data-outcome="${c.state}" ${['fail','warn'].includes(c.state)||waiting(c)?'open':''}>
      <summary><b>${label[c.id]}</b><span>${optional(c)?'Optional':waiting(c)?'Waiting':result[c.state]}</span></summary>
      <p>${esc(c.observed)}</p><p class="sub">Expected · ${esc(c.expected)}</p>
      ${c.remediation?`<p>${esc(c.remediation)}</p>`:''}</details>`).join('')}`;
}

export function localInstructions(windows=false){
  return `<p>From the extracted agent package, run the local check as ${windows?'a standard user in PowerShell':'the service account'}.</p>
    <code>${windows?'node .\\src\\agent.ts preflight C:\\Grove\\machine.json | Set-Content -Encoding utf8 preflight.json':'node src/agent.ts preflight /etc/grove/machine.json &gt; preflight.json'}</code>
    <label>Review local preflight JSON<input type="file" accept=".json" data-report></label>
    <p class="sub">Optional. Select only the generated report. This file stays in the browser. Results are advisory and cannot authorize pairing.</p>
    <div data-local role="status"></div>`;
}

export function localReport(root,windows=false) {
  const field=root.querySelector('[data-report]'),out=root.querySelector('[data-local]');
  field.onchange=async()=>{
    const file=field.files[0];
    out.replaceChildren();
    if(!file)return;
    try{
      if(file.size>32768)throw Error();
      const data=JSON.parse(await file.text());
      if(field.files[0]===file)out.innerHTML=renderChecks(data,true,windows);
    }catch{if(field.files[0]===file)out.textContent=invalid;}
  };
}

export const scopeFor=kind=>kind==='bare-metal'?'host':kind==='vm'?'vm':'container';
export function steps(n){
  const titles=['Machine','Prerequisites','Configuration','Identity','Telemetry'];
  return `<ol class="join-progress" aria-label="Connection steps">${titles.map((name,i)=>
    `<li class="${i+1<n?'complete':''}" ${i+1===n?'aria-current="step"':''}><span>${i+1}</span>${name}</li>`).join('')}</ol>`;
}
export function summary(machine){
  const scope=scopeFor(machine.kind);
  const note={host:'Host counters only. Keep guest totals separate.',vm:'Only the resources allocated to this guest.',
    container:'Use a dedicated namespace and finite cgroup v2 limits. Host accelerators and disk rates are excluded.'};
  return `<aside class="join-summary"><div>${icon(machine.kind)}<b>${esc(machine.name)}</b></div>
    <p>${esc(machine.id)} · ${esc(machine.os)} · ${scope}</p><p class="sub">${note[scope]}</p>
    ${windowsHost(machine)?'<div>'+icon('play')+'<b>Manual startup</b></div><p class="sub">Keep the terminal open. Start the agent again after a reboot.</p>':''}
    <div>${icon('key')}<b>Read-only telemetry</b></div>
    <p class="sub">No model access, commands or storage permissions.</p></aside>`;
}

export function configuration(machine,values){
  if(windowsHost(machine))return `<p>Use a unique UUIDv4 per installation. Keep the existing UUID when adopting an agent.</p>
    <div class="join-config">
    <label>Agent hostname or IPv4<input name="host" autocomplete="off" maxlength="253" value="${esc(values.host)}" placeholder="desktop.example"></label>
    <label>Local IPv4<input name="bind" autocomplete="off" maxlength="15" value="${esc(values.bind)}" placeholder="192.0.2.43"></label>
    <label>Agent port<input name="port" inputmode="numeric" maxlength="5" value="${esc(values.port??'9443')}"></label>
    <label>Agent UUID<input name="agentId" maxlength="36" autocomplete="off" value="${esc(values.agentId)}"></label>
    <label>Certificate source<select name="mode"><option value="existing">Locally provisioned mTLS</option></select></label>
    </div><p class="sub">The console connects to the hostname. The agent listens on the local IP. Cover both in the server certificate. Keep private keys on their respective systems.</p>
    <h3>CPU, memory and storage</h3><div class="join-config">
    <label>Fixed drive letter<input name="volume" maxlength="4" value="${esc(values.volume??'C')}"></label>
    <label>Network adapter (optional)<input name="interface" maxlength="128" value="${esc(values.interface)}" placeholder="Ethernet"></label></div>
    <p class="sub">Choose a fixed local drive. Mapped shares and UNC paths are unsupported. Preflight checks the actual drive. Leave the adapter blank to skip network rates.</p>
    <div data-preview></div>`;
  const input=(key,title,hint='')=>`<label>${title}<input autocomplete="off" name="${key}" maxlength="${key==='diskPath'?256:64}" value="${esc(values[key])}" placeholder="${hint}"></label>`;
  return `<p>Use a unique UUIDv4 per installation. Keep the existing UUID when adopting an agent. Enter the exact hostname or IPv4 address in the server certificate.</p>
    <div class="join-config">
    <label>Agent hostname or IPv4<input name="host" autocomplete="off" maxlength="253" required value="${esc(values.host)}"></label>
    <label>Agent port<input name="port" inputmode="numeric" maxlength="5" value="${esc(values.port??'9443')}"></label>
    ${sourceField(values.mode)}${input('agentId','Agent UUID')}
    ${input('interface','Network interface','eth0')}${input('diskPath','Filesystem directory','/data')}
    ${scopeFor(machine.kind)==='container'?'':input('device','Block device','vda')+input('gpu','GPU device','card0')+input('npu','NPU device','accel0')}</div>
    <p class="sub">All sensors are optional. Use names from this machine. Check the mount separately and omit shared network interfaces. Disk rates use a block device, independently of the directory.</p>
    <div data-preview></div>`;
}

export function templates(machine,registry,fields){
  const {agentId,device,diskPath,gpu,npu}=fields;
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(agentId))
    throw Error('Enter a lowercase UUIDv4 for this agent.');
  if(registry.rows.some(r=>r.id!==machine.id && r.pair?.agentId===agentId)||
     Object.entries(registry.standalone??{}).some(([id,info])=>id!==machine.id&&info?.agentId===agentId))
    throw Error('Duplicate UUID. Give the clone its own UUID, key and certificate.');
  const configured=registry.standalone?.[machine.id]?.agentId;
  if(configured&&configured!==agentId)throw Error('UUID differs from enrollment. Check the existing identity first.');
  if([device,!windowsHost(machine)&&fields.interface].some(n=>n&&!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(n))||
    (gpu&&!/^card\d{1,4}$/.test(gpu))||(npu&&!/^accel\d{1,4}$/.test(npu)))
    throw Error('Use a device name such as vda, eth0, card0 or accel0.');
  if(diskPath&&diskPath!=='/'&&(!diskPath.startsWith('/')||diskPath.slice(1).split('/').some(s=>!s||s==='.'||s==='..')))
    throw Error('Use a canonical absolute directory without relative segments.');
  const {host,port}=destination(fields);
  const common={machine:machine.id,agentId};
  const agent={protocol:2,...common,scope:scopeFor(machine.kind),bind:host,port,...credentials('agent',fields)};
  for(const key of ['interface','diskPath','device','gpu','npu'])if(fields[key])agent[key]=fields[key];
  const entry={...common,endpoint:'https://'+host+':'+port,...credentials('console',fields)};
  const json=(data,name)=>`<pre>${esc(JSON.stringify(data,null,2))}</pre><button type="button" class="btn" data-file="${name}">Save ${name}</button>`;
  if(windowsHost(machine)){
    const volume=fields.volume.toUpperCase();
    if(!/^[A-Z]$/.test(volume))throw Error('Use one fixed local drive letter without a colon or path.');
    const bind=fields.bind;
    if(!/^\d+(\.\d+){3}$/.test(bind)||bind==='0.0.0.0'||bind.split('.').some(v=>String(+v)!==v||+v>255))
      throw Error('Enter the local IPv4 address of the Windows machine.');
    const base='C:\\Grove\\';
    Object.assign(agent,{volume,bind,ca:base+'client-ca.pem',cert:base+'server.pem',key:base+'server-key.pem'});
    return `<h3>1 · On Windows</h3><p>Save as <code>C:\\Grove\\machine.json</code>. Match paths to your local credentials outside the package. Limit file access to your account, SYSTEM and Administrators.</p>
      ${json(agent,'machine.json')}${localInstructions(true)}
      <p>Resolve any blocking checks, then start the agent manually.</p>
      <code>node .\\src\\agent.ts serve C:\\Grove\\machine.json</code>
      <h3>2 · On the console host</h3><p>Check client credential paths. Append the entry to the private LEMON_GROVE_ENROLLMENT array, keeping existing entries.</p>
      ${json([entry],'enrollment-entry.json')}<p>After a console restart, return to Machines → Connect agent to verify both identities.</p>`;
  }
  return `${setupGuide(fields,host)}<p class="warn">Templates only. Check the address and paths locally. Never share private keys.</p>
    <h3>1 · Agent</h3><p>Save as <code>/etc/grove/machine.json</code> on the machine. Keep keys outside the package.</p>${json(agent,'machine.json')}
    ${localInstructions()}
    <p>Resolve blocking checks, then start the agent under its dedicated account.</p>
    <code>node src/agent.ts serve /etc/grove/machine.json</code>
    <h3>2 · Console</h3><p>Append only this entry to the private <code>LEMON_GROVE_ENROLLMENT</code> array. Keep other entries.</p>
    ${json([entry],'enrollment-entry.json')}<p>Restart the console after changing the file. Reopen Machines and choose Connect agent.</p>`;
}
