import { icon } from './icons.js';

export const esc = v => String(v ?? 'Unknown').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const gib = n => Number.isFinite(n) ? (n / 2**30).toLocaleString('en-US', { maximumFractionDigits: 2 }) + ' GiB' : 'Unknown';
const time = t => t ? new Date(t).toLocaleString() : 'Unknown';
const flag = v => v === true ? 'Enabled' : v === false ? 'Disabled' : 'Unknown';
const list = rows => rows?.length ? `<ul>${rows.map(r => `<li>${esc(r)}</li>`).join('')}</ul>` : '';
const facts = rows => `<dl class="resource-facts">${rows.map(([k,v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
const option = (v, i, selected) => `<option value="${i}" ${selected ? 'selected' : ''}>${esc(v)}</option>`;
const link = (tab, text) => `<button type="button" class="btn" data-open="${tab}">${text}</button>`;
const meter = (n, max) => Number.isFinite(n) && max > 0 && n <= max ?
  `<meter min="0" max="${max}" value="${n}" aria-label="Available fraction"></meter>` : '';
const device = `<svg viewBox="0 0 202 156" aria-hidden="true" class="device">
<defs>
<linearGradient id="grove-top" x1="0" x2=".95" y1="0" y2=".6"><stop stop-color="#898e8f"/><stop offset=".46" stop-color="#5a6062"/><stop offset="1" stop-color="#41474b"/></linearGradient>
<linearGradient id="grove-right" x2=".78" y2=".15"><stop stop-color="#303537"/><stop offset="1" stop-color="#14191c"/></linearGradient>
<linearGradient id="grove-front" x2=".2" y2="1"><stop stop-color="#555b60"/><stop offset=".55" stop-color="#3d4347"/><stop offset="1" stop-color="#282e32"/></linearGradient>
<linearGradient id="grove-bay" x2="1" y2=".2"><stop stop-color="#262b2c"/><stop offset=".75" stop-color="#3c4246"/><stop offset="1" stop-color="#252a2d"/></linearGradient>
<filter id="grove-shadow" x="-35%" y="-70%" width="180%" height="250%"><feGaussianBlur stdDeviation="5"/></filter>
<pattern id="grove-grid" width="4" height="4" patternUnits="userSpaceOnUse"><circle cx="2" cy="2" r="1.25" fill="#060b0e"/></pattern>
<g id="grove-drive"><rect x=".5" y=".5" width="20" height="67" rx="2.8" fill="#131819" stroke="#70787b" stroke-width=".6"/><rect x="2.6" y="2.7" width="15.6" height="61" rx="2" fill="url(#grove-bay)" stroke="#0a0d0e"/><rect x="5" y="5" width="10" height="1" rx=".45" fill="#707779"/><rect x="5" y="45" width="11" height="5" rx="1.6" fill="#14171b"/><rect x="5" y="52" width="11" height="8" rx="1.4" fill="#505759"/><path d="M7 56H14" stroke="#2c3032" stroke-width="1.4"/><rect x="7" y="11" width="6" height="2.2" fill="#91e4aa" rx="1"/></g>
</defs>
<path d="M12 114L118 145 194 117 85 91Z" fill="#262b26" opacity=".27" filter="url(#grove-shadow)"/>
<path d="M18 106L18 118 32 122 42 119V106 M99 128V139L115 143 126 139V123 M162 108V121L176 117V106" fill="#181d1e"/>
<path d="M13 34Q13 30 18 29L75 9Q80 7 87 9L184 29Q190 30 190 36L190 111Q190 115 185 117L127 140Q122 142 116 140L18 116Q13 115 13 109Z" fill="#181d1e"/>
<path d="M14 34Q14 31 19 30L76 10Q81 8 86 10L184 30Q189 31 188 34L123 57Z" fill="url(#grove-top)"/>
<path d="M122 57L188 33V110Q188 114 185 115L124 139Z" fill="url(#grove-right)"/>
<path d="M14 34L123 57V139L18 115Q14 114 14 109Z" fill="url(#grove-front)"/>
<path d="M14 34L123 57L188 33" stroke="#a8adaf" stroke-width="1.4" fill="none"/>
<g transform="matrix(1 .218 0 1 19 42)"><use href="#grove-drive"/><use href="#grove-drive" x="21"/><use href="#grove-drive" x="42"/><use href="#grove-drive" x="63"/>
<rect x="87" width="13.8" height="67" rx="2" fill="#202528"/><path d="M90 10q0-5 7-5 0 8-7 7z" fill="#ffdb45"/>
<g fill="#a5ef9e"><rect x="92" y="22" width="4" height="2" rx="1"/><rect x="92" y="27" width="4" height="2" rx="1"/></g>
<rect x="92" y="32" width="4" height="2" rx="1" fill="#ffda40"/>
<circle cx="94" cy="55" r="4" fill="#121517" stroke="#71797b"/><circle cx="94" cy="55" r="1.8" fill="#ffda40"/></g>
<g transform="matrix(1 -.38 0 1 134 67)"><rect width="44" height="46" rx="3" fill="url(#grove-grid)"/><path d="M0 55H44" stroke="#4a5050"/></g>
<path d="M95 27c4-5 13-6 18-3-2 6-14 8-18 3z" fill="#383f42" opacity=".8"/>
</svg>`;

// The volume and the members live in different grid columns. Draw in the
// map's coordinate space so the member list cannot clip the connections.
function connectVolume(map) {
  const links = map.querySelector('.volume-links');
  const source = map.querySelector('.device, .ic');
  const list = map.querySelector('.volume-members');
  const members = [...list.querySelectorAll('[data-linked]')];
  if (!members.length) return;
  const draw = () => {
    if (!map.isConnected) { observer.disconnect(); return; }
    const rect = map.getBoundingClientRect();
    const image = source.getBoundingClientRect();
    const clip = list.getBoundingClientRect();
    // The side panel ends at x=190 in the NAS illustration's 202-unit viewBox.
    const x = image.left - rect.left + image.width * (source.matches('.device') ? 190/202 : 20/24);
    const y = image.top - rect.top + image.height / 2;
    const paths = members.map(button => {
      const box = button.getBoundingClientRect();
      const center = box.top + box.height / 2;
      if (center < clip.top || center > clip.bottom) return '';
      const end = box.left - rect.left, row = center - rect.top, mid = (x + end) / 2;
      return `<path d="M${x} ${y} C${mid} ${y} ${mid} ${row} ${end} ${row}"/><circle cx="${end}" cy="${row}" r="3"/>`;
    }).join('');
    links.innerHTML = paths ? paths + `<circle cx="${x}" cy="${y}" r="4"/>` : '';
  };
  const observer = new ResizeObserver(draw);
  for (const element of [map, source, list, ...list.children]) observer.observe(element);
  list.addEventListener('scroll', draw, { passive:true });
}

function storage(panel, data, open, choose) {
  const { nodes, volumes } = data;
  const name = id => nodes.find(n => n.id === id)?.name ?? id;
  const label = v => v.id.startsWith(v.kind + ':') ? name(v.id.slice(v.kind.length+1)) : v.id;
  const title = v => v.kind + ' · ' + label(v);
  const primary = volumes.find(v => v.kind === 'shared' && v.nodes.includes(data.node)) ??
    volumes.find(v => v.nodes.includes(data.node));
  const selected = Math.max(0, volumes.indexOf(primary));
  panel.innerHTML = `<div class="resource-grid">
    <section class="resource-box"><div class="resource-line"><h2>Storage topology</h2>
      <select aria-label="Inspect volume">${volumes.map((v,i) => option(title(v),i,i === selected)).join('')}</select></div>
      <div data-map></div></section>
    <section class="resource-box" data-capacity></section></div>
    <div class="resource-line"><h3>Download volumes</h3>
      <select aria-label="Volume filter"><option value="">All volumes</option><option value="shared">Shared</option>
      <option value="local">Local</option><option value="reported">Reported</option></select></div>
    <p class="sub">Count a shared ID once. Server reports may overlap and do not establish a physical location. Select a member to inspect its agent.</p>
    <div class="scroll"><table><thead><tr><th>Volume</th><th>Members</th><th>Free</th><th>Capacity</th><th>Evidence</th></tr></thead>
    <tbody>${volumes.map((v,i) => `<tr data-kind="${esc(v.kind)}"><td><button class="btn" data-volume="${i}">${esc(title(v))}</button></td>
      <td>${esc(v.nodes.map(name).join(', '))}</td><td>${gib(v.free)}</td><td>${gib(v.total)}</td>
      <td>${v.conflict ? 'Conflicting reports' : v.stale ? 'Stale' : v.kind === 'reported' ? 'Unverified' : 'Agent'}</td></tr>`).join('')}</tbody></table></div>
    <div class="resource-line"><h3>Model locations · ${esc(name(data.node))}</h3>
      <select aria-label="Checkpoint filter"><option value="">All checkpoints</option>
        <option value="local">Local</option><option value="shared">Shared</option><option value="unknown">Unknown location</option>
        <option value="loaded">Loaded</option><option value="aliases">Aliases</option><option value="split">Split files</option>
        <option value="missing">Missing files</option></select></div>
    <div class="scroll"><table><thead><tr><th>Model</th><th>Location</th><th>Source</th><th>File set</th><th>Workload</th></tr></thead>
      <tbody data-checkpoints></tbody></table></div>`;
  const [select, filter] = panel.querySelectorAll('select');
  const paint = () => {
    const v = volumes[+select.value];
    const members = nodes.filter(n => v?.nodes.includes(n.id));
    const linked = n => !v.stale && !v.conflict && n.fresh && n.agent === 'ready' &&
      (v.kind === 'shared' ? n.volume === v.id && ['direct','view'].includes(n.kind) :
        v.kind === 'local' && n.kind === 'view' && v.id === 'local:' + n.id);
    const access = n => !linked(n) ? 'Unverified' : v.kind === 'local' ? 'Local cache' :
      n.kind === 'direct' ? 'Direct share' : 'Shared + local';
    const valid = v && !v.conflict && !v.stale && v.total > 0 && Number.isFinite(v.free) && v.free <= v.total;
    const percent = valid ? 100 * v.free / v.total : null;
    panel.querySelector('[data-map]').innerHTML = `<div class="resource-map">
      <div>${v?.kind === 'shared' ? device : icon('disk')}<strong>${esc(v ? label(v) : null)}</strong><small>${esc(v?.kind)}</small></div>
      <div class="volume-members">${members.map(n => `<button class="btn" data-agent="${nodes.indexOf(n)}" ${linked(n) ? 'data-linked' : 'data-unverified'}>${icon('system')}<span>${esc(n.name)}
        <small>${n.fresh ? access(n) : 'Stale'}${linked(n) ? '' : ' · agent '+esc(n.agent)}</small></span></button>`).join('')}</div>
      <svg class="volume-links" aria-hidden="true"></svg></div>
      ${v?.kind==='shared' && members.some(n=>linked(n) && n.kind==='direct') ?
        '<p class="sub">Direct access uses only the shared model cache.</p>' : ''}`;
    connectVolume(panel.querySelector('.resource-map'));
    panel.querySelector('[data-capacity]').innerHTML = `<h2>${v?.kind === 'shared' ? 'Shared' : v?.kind === 'local' ? 'Local' : 'Reported'} capacity</h2>
      <div class="resource-ring" style="--pct:${percent ?? 0}%"><div><strong>${valid ? percent.toFixed(1)+'%' : '—'}</strong>Free space</div></div>
      <div class="resource-line">${[['Free',v?.free],['Used',valid ? v.total-v.free : null],['Total',v?.total]].map(([k,x]) =>
        `<div><small>${k}</small><b>${gib(x)}</b></div>`).join('')}</div>
      ${valid ? '' : '<p class="warn">Missing, stale or inconsistent readings. Check the volume before planning a copy.</p>'}`;
    for (const b of panel.querySelectorAll('[data-agent]')) b.onclick = () => open('Agents', nodes[+b.dataset.agent].id);
  };
  select.onchange = paint;
  filter.onchange = () => {
    for (const row of panel.querySelectorAll('[data-kind]')) row.hidden = !!filter.value && filter.value !== row.dataset.kind;
  };
  for (const b of panel.querySelectorAll('[data-volume]')) b.onclick = () => {
    select.value = b.dataset.volume;
    paint();
    select.focus();
  };
  paint();
  const filterModels = panel.querySelector('[aria-label="Checkpoint filter"]');
  const rows = panel.querySelector('[data-checkpoints]');
  function showModels() {
    const filter = filterModels.value;
    rows.innerHTML = data.models.map((m,i) => {
      if (filter && !(filter === 'aliases' ? m.aliases.length : filter === 'loaded' ? m.loaded :
        filter === 'split' || filter === 'missing' ? m.state === filter : m.location === filter)) return '';
      return `<tr><td><button class="model-name" data-index="${i}">${esc(m.model)}</button></td>
        <td>${esc(m.location)}</td><td>${esc(m.locationSource)}</td><td>${esc(m.state)}</td>
        <td>${m.loaded ? 'Loaded' : m.required ? 'Required' : esc(m.advisor.workload)}</td></tr>`;
    }).join('') || '<tr><td colspan="5">No matching checkpoints.</td></tr>';
  }
  rows.onclick = e => {
    const b = e.target.closest('[data-index]');
    if (!b) return;
    const m = data.models[+b.dataset.index];
    choose(m.model);
    modelDetails(panel.closest('#model-tools'),data,m.model,open);
  };
  filterModels.onchange = showModels;
  showModels();
}

function hostDetails(box, n) {
  const m = n.memory;
  const available = n.scope === 'host' && n.fresh && n.agent === 'ready' ? m?.available : null;
  box.innerHTML = `<h2>${esc(n.name)} · memory</h2>
    ${facts([['Memory scope',n.scope],['Physical host available',gib(available)],['Reported total',gib(m?.total)],
      ['Reported available',gib(m?.available)],['Reported free',gib(m?.free)],
      ['Server RAM',Number.isFinite(n.serverRamGb) ? n.serverRamGb + ' GB' : null],
      ['Server RAM used',Number.isFinite(n.serverUsedGb) ? n.serverUsedGb + ' GB' : null],
      ['Shared GPU memory',n.sharedMemory == null ? null : n.sharedMemory ? 'Yes' : 'No'],['Last seen',time(n.lastSeen)]])}
    <p class="sub">Container memory can exclude integrated GPU allocations. Host disk and fault counters include other workloads. Container RX may miss host-mounted storage.</p>
    <h3>Memory what-if</h3><p class="sub">Enter hypothetical weights and KV cache per 4k tokens per request. Runtime overhead is excluded.</p>
    <div class="resource-inputs">
      <label>Weights · GiB<input type="number" min="0.1" max="65536" step="any" value="4"></label>
      <label>KV · GiB<input type="number" min="0" max="1024" step="any" value="0.5"></label>
      <label>Context · tokens<input type="number" min="1" max="4194304" value="8192"></label>
      <label>Parallel requests<input type="number" min="1" max="1024" value="1"></label>
    </div><output class="resource-result"></output>`;
  const inputs = [...box.querySelectorAll('input')];
  const calculate = () => {
    const [weights,kv,context,parallel] = inputs.map(x => x.valueAsNumber);
    const bytes = (weights + kv * context / 4096 * parallel) * 2**30;
    box.querySelector('output').textContent = inputs.some(x => !x.value || !x.validity.valid) ? 'Check all values.' :
      'Estimate · ' + gib(bytes) + ' required. ' + (!Number.isFinite(available) ? 'Host headroom unknown.' :
        available >= bytes ? gib(available-bytes) + ' remaining before overhead.' : 'Exceeds host availability by ' + gib(bytes-available) + '.');
  };
  for (const input of inputs) input.oninput = calculate;
  calculate();
}

function nodesView(panel, tab, data, open) {
  const hosts = tab === 'Hosts';
  panel.innerHTML = `<div class="resource-grid"><section class="resource-box"><h2>${hosts ? 'Host resources' : 'Storage agents'}</h2>
    <p class="sub">${hosts ? 'Available / total by reporting scope' : 'Read-only diagnostics. Configure trust outside the console.'}</p>
    ${data.nodes.map((n,i) => `<button class="resource-node" data-server="${i}" aria-pressed="${n.id === data.node}">
      ${icon(hosts ? 'ram' : 'system')}<span><b>${esc(n.name)}</b><small>${n.production ? 'Production · ' : ''}${n.fresh ? esc(n.kind) : 'Stale'}</small></span>
      <span>${hosts ? gib(n.memory?.available) + ' / ' + gib(n.memory?.total) + meter(n.memory?.available,n.memory?.total) +
        '<small>' + esc(n.scope) + '</small>' : esc(n.agent) + '<small>' + esc(n.volume) + '</small>'}</span></button>`).join('')}</section>
    <section class="resource-box" data-focus></section></div>`;
  for (const b of panel.querySelectorAll('[data-server]')) b.onclick = () => open(tab,data.nodes[+b.dataset.server].id);
  const box = panel.querySelector('[data-focus]');
  const n = data.nodes.find(r => r.id === data.node);
  if (!n) return;
  if (hosts) return hostDetails(box,n);
  box.innerHTML = `<h2>${esc(n.name)} · readiness</h2>
    ${facts([['Agent',n.agent],['Agent report',time(n.at)],['Platform',n.platform],['Last seen',time(n.lastSeen)],['Storage route',n.kind],['Volume',n.volume],
      ['Local free',gib(n.localFree)],['Shared free',gib(n.sharedFree)],['Read tests',flag(n.reads)],
      ['Repository switches',flag(n.moves)],['Console downloads',flag(n.downloads)]])}
    ${list(n.diagnostics)}<p class="sub">Agent capabilities alone cannot authorize an operation. Check the server policy and workload in Placement.</p>
    <details><summary>Connection checklist</summary><ul><li>Node.js 24 and a dedicated service identity</li>
      <li>Dedicated server and console certificates with mutual TLS and console-only network access</li>
      <li>Check mount identity, effective permissions and link targets as the service account. Verify other writers and sync tasks separately.</li></ul></details>
    <div class="resource-line">${link('Placement','Inspect placement')}<a class="btn" href="#settings-servers">Server settings</a></div>`;
}

export function evidence(b) {
  if (!b) return '<p class="sub">No comparable samples recorded.</p>';
  const rows = b.reads ?? [];
  return `<h3>Benchmark Lab · evidence</h3><p>${esc(b.local)} local · ${esc(b.shared)} shared samples included
    · ${esc(b.profile)} · ${esc(b.tokens)} tokens</p>
    ${list(b.excluded.map(r => 'Excluded · ' + r.count + ' × ' + r.reason))}
    <p class="sub">Use identical weights, runtime, context, parallelism and cache conditions. Keep the profile label consistent.
    The latest cohort needs 3–15 matches per location and at least 16 output tokens. Operator declarations are not physical verification.</p>
    <details><summary>Cold load and storage reads (${rows.length})</summary>
      <p>Cold load · ${Number.isFinite(b.coldLoadMs) ? b.coldLoadMs+' ms' : 'Not measured'}. Warm inference does not measure a cold start.</p>
      ${rows.length ? `<div class="scroll"><table><thead><tr><th>Time</th><th>Storage</th><th>Sequential</th><th>Random p95</th></tr></thead>
        <tbody>${rows.map(r => `<tr><td>${time(r.at)}</td><td>${esc(r.location)}</td><td>${Number(r.mbps).toFixed(1)} MB/s</td><td>${Number(r.p95ms).toFixed(2)} ms</td></tr>`).join('')}</tbody></table></div>` : '<p>No read tests.</p>'}
      <p class="sub">Run approved read tests in Distribution. Reads may warm the cache. They never enter the inference comparison.</p></details>`;
}

export function modelDetails(root, data, name, open) {
  const m = data.models.find(r => r.model === name);
  const dialog = document.createElement('dialog');
  dialog.className = 'resource-detail';
  dialog.setAttribute('aria-labelledby','model-title');
  dialog.innerHTML = `<div class="resource-line"><h2 id="model-title">${esc(name)}</h2><button class="btn" data-close>Close</button></div>
    ${data.stale ? '<p class="warn">Stale inventory</p>' : ''}
    ${m ? facts([['Recipe',m.recipe],['Runtime',m.hardware?.reason || m.hardware?.state],['Size estimate',m.sizeGb == null ? null : m.sizeGb + ' GB'],['Repository',m.repo],
      ['Revision',m.revision],['File set',m.state],['Location',m.location],['Evidence',m.locationSource],
      ['Loaded',flag(m.loaded)],['Required',flag(m.required)],['Mapping',flag(m.mapped)]]) +
      '<h3>Checkpoint files</h3>' + (list(m.files.map(f => [f.role,f.format,f.parts ? 'part '+f.shard+' of '+f.parts : '',
        f.present === true ? 'reported present' : f.present === false ? 'missing' : 'unverified'].filter(Boolean).join(' · '))) || '<p>Unknown</p>') +
      '<h3>Aliases</h3>' + (list(m.aliases) || '<p class="sub">None identified from current evidence.</p>') +
      '<p class="sub">A repository can include accessory files. Catalog presence is not a digest check.</p>' +
      '<div class="resource-line">'+link('Placement','Review placement')+link('Benchmark','Benchmark Lab')+'</div>' :
      `<p>${esc(data.inventoryError ?? 'No installed checkpoint reported. Verify availability before routing a request.')}</p>`}`;
  root.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.querySelector('[data-close]').onclick = () => dialog.close();
  for (const b of dialog.querySelectorAll('[data-open]')) b.onclick = () => { dialog.close(); open(b.dataset.open); };
  dialog.showModal();
}

// A disposable capacity exercise. Never reuse its state for a command or a permission decision.
function copyPreview(box, localFree, size) {
  const details = document.createElement('details');
  details.className = 'resource-preview';
  details.innerHTML = `<summary>Simulate copy and rollback</summary>
    <p class="sub">What-if only. Assume a shared source and a new local copy. Enter the size of the whole repository, including accessories. This does not change the live route or any grants.</p>
    <div class="resource-inputs"><label>Local free · GiB<input type="number" min="0" max="10000000" step="any"></label>
      <label>Repository · GiB<input type="number" min="0.001" max="10000000" step="any"></label></div>
    <div class="resource-line"><select aria-label="Simulation conditions">
      <option value="">Normal conditions</option><option>Shared volume offline</option>
      <option>Incomplete file set</option><option>Unknown switch outcome</option></select></div>
    <output class="resource-result"></output>
    <div class="resource-line"><button class="btn" type="button" data-simulate></button>
      <button class="btn" type="button" data-reset>Reset estimate</button></div>`;
  box.append(details);
  const [free, bytes] = details.querySelectorAll('input');
  const conditions = details.querySelector('select');
  const toggle = details.querySelector('[data-simulate]');
  let state;
  function reset() {
    free.value = Number.isFinite(localFree) ? String(Math.floor(localFree / 2**30 * 1000)/1000) : '';
    bytes.value = Number.isFinite(size) ? String(Math.ceil(size / 2**30 * 1000)/1000) : '';
    conditions.selectedIndex = 0;
    state = 'shared';
    paint();
  }
  function paint() {
    const invalid = [free,bytes].some(x => !x.value || !x.validity.valid);
    const reason = conditions.value || (invalid ? 'Enter both capacities' :
      free.valueAsNumber < bytes.valueAsNumber ? 'Insufficient local space' : '');
    toggle.disabled = !!reason;
    toggle.textContent = state === 'local' ? 'Simulate rollback' : state === 'parked' ? 'Simulate reuse' : 'Simulate copy';
    free.disabled = bytes.disabled = state !== 'shared';
    const remaining = free.valueAsNumber - (state === 'shared' ? 0 : bytes.valueAsNumber);
    details.querySelector('output').textContent = 'Simulation · ' + (reason ? reason + '. Action blocked.' :
      (state === 'parked' ? 'Shared route restored. Local copy retained' : state === 'local' ? 'Local copy active' : 'Shared source') +
      ' · ' + gib(remaining * 2**30) + ' free');
  }
  toggle.onclick = () => { state = state === 'local' ? 'parked' : 'local'; paint(); };
  free.oninput = bytes.oninput = conditions.onchange = paint;
  details.querySelector('[data-reset]').onclick = reset;
  reset();
}

function placement(panel, data, picked, choose) {
  const items = data.models;
  if (!items.length) { panel.textContent = 'No installed models to review.'; return; }
  const index = Math.max(0, items.findIndex(m => m.model === picked));
  panel.innerHTML = `<div class="resource-line"><h2>Placement advisor</h2>
    <select aria-label="Placement model">${items.map((m,i) => option(m.model,i,i===index)).join('')}</select></div>
    <div class="resource-grid"><section class="resource-box" data-strategy></section>
    <section class="resource-box" data-review></section></div>`;
  const select = panel.querySelector('select');
  const box = panel.querySelector('[data-strategy]');
  const paint = () => {
    const m = items[+select.value], a = m.advisor;
    choose(m.model);
    const b = data.benchmarks.find(x => x.model === m.model);
    const c = b?.result;
    const locked = data.pending || data.stale || a.eligible !== true;
    panel.querySelector('[data-review]').innerHTML = `<h2>Placement review</h2>
      ${facts([['Current location',m.location],['Workload',a.workload],['Target',a.target],['Destination free',gib(a.free)],
        ['Additional space',gib(a.needed)],['Fits',a.fits == null ? 'Unknown' : a.fits ? 'Yes' : 'No'],['Assessment',a.status]])}
      <strong class="${locked ? 'warn' : 'ok'}">${locked ? 'Blocked' : 'Ready for plan review'}</strong>
      ${list(a.reasons)}<p class="sub">A recommendation never grants permission. Check the full repository size and stop other writers before confirming a switch. Returning to shared storage retains the local copy.</p>
      <div class="resource-line">${link('Agents','Agent checks')}${link('Distribution','View distribution')}</div>`;
    box.innerHTML = `<h2>Placement strategy</h2>
      <div class="resource-line">${['Performance','Balanced','Storage saving'].map((k,i) => `<button class="btn" data-choice="${i}" aria-pressed="${i===1}">${k}</button>`).join('')}</div>
      <div class="resource-inputs"><label>Expected requests<input type="number" min="1" max="1000000" value="100"></label>
        <label>Copy seconds<input type="number" min="0" max="1000000" step="any" placeholder="Use history"></label></div>
      <output class="resource-result"></output>
      ${c ? ['shared','local'].map(k => `<div class="resource-duration">${k}<meter min="0" max="${Math.max(c.local.duration,c.shared.duration)}" value="${c[k].duration}"></meter>${Math.round(c[k].duration)} ms</div>`).join('') : ''}
      <p class="sub">Compare median request times. Balanced favors shared within 10% or when copying costs more than the expected savings. Inputs affect only this estimate.</p>
      ${link('Benchmark','Benchmark Lab')}${evidence(b)}`;
    copyPreview(panel.querySelector('[data-review]'),data.nodes?.find(n => n.id === data.node)?.localFree,
      a.target === 'local' && a.needed > 0 ? a.needed : null);
    const [uses,copy] = box.querySelectorAll('input');
    const choices = [...box.querySelectorAll('[data-choice]')];
    const output = box.querySelector('output');
    const calculate = () => {
      if (!uses.value || !uses.validity.valid || !copy.validity.valid) { output.textContent = 'Check the request count and copy time.'; return; }
      const i = choices.findIndex(x => x.getAttribute('aria-pressed') === 'true');
      const delta = c ? c.shared.duration - c.local.duration : 0;
      const payback = copy.value && delta > 0 ? Math.ceil(copy.valueAsNumber*1000/delta) : a.payback;
      let target = [a.performance,a.balanced,a.storageSaving][i];
      if (i===1 && target==='local' && payback != null && uses.valueAsNumber < payback) target = 'shared';
      output.textContent = (c ? 'Matched medians' : 'Unmeasured') + ' · ' + (target ?? 'Insufficient evidence') +
        (payback == null ? ' · Payback unknown' : ' · Local copy breaks even after ' + payback + ' requests') +
        (copy.value ? ' (what-if)' : '') + (locked ? '. Planning only.' : '');
    };
    for (const b of choices) b.onclick = () => {
      for (const item of choices) item.setAttribute('aria-pressed',String(item===b));
      calculate();
    };
    uses.oninput = copy.oninput = calculate;
    calculate();
  };
  select.onchange = paint;
  paint();
}

export function resources(panel, tab, data, picked, choose, open) {
  const body = document.createElement('div');
  body.className = 'resources';
  panel.replaceChildren(body);
  if (tab === 'Storage') storage(body,data,open,choose);
  else if (tab === 'Placement') placement(body,data,picked,choose);
  else nodesView(body,tab,data,open);
  body.insertAdjacentHTML('afterbegin', `<div class="resource-line"><span class="sub">Snapshot · ${time(data.at)}</span>
    <button class="btn" data-export>Export JSON</button></div>
    ${data.pending ? '<p class="warn">Switch outcome pending. Storage writes are blocked.</p>' : ''}
    ${data.stale ? '<p class="warn">Selected server data may be stale.</p>' : ''}
    ${data.inventoryError ? `<p class="warn">${esc(data.inventoryError)}</p>` : ''}`);
  body.querySelector('[data-export]').onclick = () => {
    const a = document.createElement('a');
    a.download = 'model-inventory.json';
    a.href = URL.createObjectURL(new Blob([JSON.stringify(data,null,2)], { type:'application/json' }));
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href),5000);
  };
  body.addEventListener('click', e => {
    const b = e.target.closest('[data-open]');
    if (b) open(b.dataset.open);
  });
}
