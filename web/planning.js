import { nasView } from './nas.js';
import { send } from './login.js';

const esc = v => String(v).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const gib = n => n == null ? 'Unknown' : (n / 2 ** 30).toLocaleString('en-US', {maximumFractionDigits: 2}) + ' GiB';
const options = list => list.map(([value, name]) => `<option value="${esc(value)}">${esc(name)}</option>`).join('');
const when = t => t ? new Date(t).toLocaleString() : 'No observation';
const storagePath = 'api/settings/storage';

export async function planningView(box, section) {
  const storage = section === 'storage';
  box.innerHTML = `<section class="planning"><div class="sh"><h2>${storage ? 'Storage registry' : 'Configuration profiles'}</h2>
    <button class="btn" data-refresh>Refresh</button></div>
    <p class="sub">${storage ? 'Map model folders to physical volumes. Saving changes only the console registry. Paths are never opened or sent to servers.' :
      'Compare reported launch options for loaded llama.cpp chat models. This preview never changes a server or runs a benchmark.'}</p>
    <p role="status" aria-live="polite">Reading…</p><div data-workspace></div></section>`;
  const root = box.querySelector('.planning');
  const status = root.querySelector('[role=status]');
  const refresh = root.querySelector('[data-refresh]');
  const panel = root.querySelector('[data-workspace]');
  refresh.onclick = () => planningView(box,section);
  refresh.disabled = true;
  try {
    const data = await (storage ? send('POST',storagePath,{}) : send('GET','api/settings/profiles'));
    if (!root.isConnected) return;
    status.textContent = '';
    if (storage) registry(panel,data,status,refresh);
    else profiles(panel,data.servers);
  } catch (e) { status.className = 'bad'; status.textContent = e.message; }
  finally { refresh.disabled = false; }
}

const modes = [['direct','Direct share'],['filtered','Filtered view'],['mixed','Mixed view'],['local','Local disk'],['block','Block volume (LUN)']];
function registry(panel, data, status, refresh) {
  const { servers, pools } = data;
  const stored = JSON.stringify(data.rows);
  const rows = [...data.rows];
  const find = row => servers.find(s => s.node === row.node && s.endpoint === row.endpoint);
  const observed = servers.map(s => `<li><strong>${esc(s.name)}</strong><span>${esc(s.declared || 'No volume ID')}</span>
    <span>${esc(s.status)}${s.pool ? ' · ' + esc(s.pool) + ' · ' + esc(s.kind) : ''}</span><small>${esc(when(s.at))}</small></li>`).join('');
  panel.innerHTML = `<div class="sh"><h3>Model folders</h3><button class="btn" data-add ${servers.length ? '' : 'disabled'}>Add mapping</button></div>
    <div data-list></div><div data-editor></div>
    <div class="plan-actions"><button class="btn main" data-save disabled>Save registry</button>
    <button class="btn" data-reset disabled>Discard changes</button><span class="sub" data-delta></span></div>
    <h3>Server evidence</h3><p class="sub">Compare the configured volume ID with the agent report. A matching ID does not verify individual paths.</p>
    <ul class="card plan-table"><li class="sub"><span>Server</span><span>Declared volume</span><span>Agent</span><span>Last agent report</span></li>
    ${observed || '<li>Add a server first.</li>'}</ul><div data-nas></div>`;
  void nasView(panel.querySelector('[data-nas]'), data.revision);
  const get = selector => panel.querySelector(selector);
  const editor = get('[data-editor]'), add = get('[data-add]'), save = get('[data-save]'), reset = get('[data-reset]');
  function render() {
    editor.replaceChildren();
    const dirty = JSON.stringify(rows) !== stored;
    save.disabled = reset.disabled = !dirty;
    add.disabled = !servers.length;
    refresh.disabled = dirty;
    get('[data-delta]').textContent = dirty ? `Review changes · ${data.rows.length} → ${rows.length} mappings` : `Revision ${data.revision}`;
    const ids = new Set([...rows.map(r => r.pool), ...pools.map(p => p.id)]);
    get('[data-list]').innerHTML = Array.from(ids, id => {
      const p = pools.find(p => p.id === id);
      const conflict = p?.conflict || (p?.total != null && rows.some(r => r.pool === id && ['local','block'].includes(r.mode)));
      const capacity = conflict ? 'Conflicting reports' : p?.free != null ? `${gib(p.free)} free of ${gib(p.total)}` : 'Capacity unknown';
      const links = rows.map((r,i) => {
        if (r.pool !== id) return '';
        const s = find(r);
        const info = !s ? 'Disconnected' : ['local','block'].includes(r.mode) || s.status !== 'ready' ? 'Declared only' :
          s.pool !== id ? 'Different agent volume' : (s.kind === 'direct') !== (r.mode === 'direct') ? 'Check access mode' : 'Volume matches';
        return `<li><div><strong>${esc(s?.name ?? r.node)}</strong><small>${esc(r.root)}</small></div>
          <div>${esc(r.protocol)} · ${esc(r.mode)}<small>${esc(r.path)}</small></div>
          <span>${info}</span><div class="plan-actions"><button class="btn" data-edit="${i}">Edit</button>
          <button class="btn" data-remove="${i}">Remove</button></div></li>`;
      }).join('');
      return `<article class="card"><div class="sh"><h3>${esc(id)}</h3><span class="${conflict ? 'bad' : 'sub'}">${capacity}</span></div>
        ${links ? `<ul class="plan-table">${links}</ul>` : '<p class="sub">No folders mapped.</p>'}</article>`;
    }).join('') || '<p class="card">No registered volumes. Add the first model folder to get started.</p>';
    for (const b of panel.querySelectorAll('[data-edit]')) b.onclick = () => edit(Number(b.dataset.edit));
    for (const b of panel.querySelectorAll('[data-remove]')) b.onclick = () => {
      rows.splice(Number(b.dataset.remove),1);
      status.textContent = 'Mapping removed from the draft. No files are affected.';
      render();
    };
  }
  function edit(index) {
    const r = rows[index];
    const ids = [...new Set([...pools.map(p => p.id), ...rows.map(r => r.pool)])];
    editor.innerHTML = `<form class="card fields"><h3>${r ? 'Edit' : 'New'} mapping</h3>
      <p class="sub">Reuse a volume ID for the same capacity pool. Assign a root ID to each distinct cache. Never include credentials.</p>
      <label>Volume ID<input name="pool" required maxlength="64" list="pool-list" placeholder="model-storage"></label>
      <datalist id="pool-list">${options(ids.map(id => [id,id]))}</datalist>
      <label>Cache root ID<input name="root" required maxlength="64" placeholder="hub"></label>
      <label>Mapped server<select name="node" required><option value="">Select server</option>${options(servers.map(s => [s.node,s.name]))}</select></label>
      <label>Protocol<select name="protocol"><option>NFS</option><option>SMB</option><option>Local</option><option value="iSCSI">iSCSI</option><option value="FC">Fibre Channel</option></select></label>
      <label>Access mode<select name="mode">${options(modes)}</select></label>
      <label>Folder on server<input name="path" maxlength="240" required placeholder="/srv/models"></label>
      <p class="sub">For a LUN, enter the mounted folder and a unique volume ID. No connection is made. Filtered views can omit repositories.</p>
      <div class="plan-actions"><button class="btn main">Preview mapping</button><button type="button" class="btn" data-cancel>Cancel</button></div></form>`;
    const form = editor.querySelector('form');
    if (r) for (const [k,v] of Object.entries(r)) if (form.elements.namedItem(k)) form.elements.namedItem(k).value = v;
    if (r && !find(r)) form.elements.namedItem('node').value = '';
    const protocol = form.elements.namedItem('protocol'), mode = form.elements.namedItem('mode');
    protocol.onchange = () => {
      if (protocol.value === 'Local') mode.value = 'local';
      else if (['iSCSI','FC'].includes(protocol.value)) mode.value = 'block';
      else if (['local','block'].includes(mode.value)) mode.value = 'direct';
    };
    mode.onchange = () => {
      if (mode.value === 'local') protocol.value = 'Local';
      else if (mode.value === 'block') {
        if (protocol.value !== 'FC') protocol.value = 'iSCSI';
      } else if (!['NFS','SMB'].includes(protocol.value)) protocol.value = 'NFS';
    };
    add.disabled = save.disabled = reset.disabled = refresh.disabled = true;
    for (const b of panel.querySelectorAll('[data-edit],[data-remove]')) b.disabled = true;
    get('[data-cancel]').onclick = render;
    form.onsubmit = event => {
      event.preventDefault();
      const entry = Object.fromEntries(new FormData(form));
      entry.endpoint = servers.find(s => s.node === entry.node).endpoint;
      rows[index] = entry;
      status.textContent = 'Preview only. Save the registry to keep these mappings.';
      render();
    };
    form.elements.namedItem('pool').focus();
  }
  add.onclick = () => edit(rows.length);
  reset.onclick = () => { rows.splice(0,rows.length,...data.rows); status.textContent = ''; render(); };
  save.onclick = async () => {
    for (const b of panel.querySelectorAll('button:not([data-nas] button)')) b.disabled = true;
    try {
      const next = await send('PUT',storagePath,{ revision:data.revision,rows });
      if (!panel.isConnected) return;
      status.className = 'ok';
      status.textContent = 'Registry saved. Server settings unchanged.';
      registry(panel,{...data,...next},status,refresh);
    } catch (e) {
      status.className = 'bad';
      status.textContent = e.message;
      render();
    }
  };
  render();
}

function profiles(panel, servers) {
  const presets = [['Interactive',4096,1],['Throughput',4096,4],['Long context',16384,1],['Custom',4096,1]];
  panel.innerHTML = `<form class="card fields"><div class="plan-controls">
    <label>Profile<select name="preset">${options(presets.map(([label]) => [label,label]))}</select></label>
    <label>Target server<select name="target"><option value="">All servers</option>${options(servers.map(s => [s.id,s.name]))}</select></label>
    <label>Context tokens<input type="number" min="1" max="1048576" required name="context" value="4096"></label>
    <label>Parallel requests<input type="number" min="1" max="32" required name="parallel" value="1"></label></div>
    <p class="sub">Example targets for comparison only. Additional slots can increase memory use. A matching value does not guarantee capacity or performance.</p></form>
    <div data-results aria-live="polite"></div>`;
  const form = panel.querySelector('form');
  const { preset,target,context,parallel } = form.elements;
  function compare() {
    const results = panel.querySelector('[data-results]');
    if (!form.checkValidity()) { results.textContent = 'Enter a valid context and parallel request count.'; return; }
    const metric = (label, actual, desired) => {
      const known = Number.isSafeInteger(actual) && actual > 0;
      const delta = desired - actual;
      const change = !known ? 'Unknown' : !delta ? 'Matches' : `${delta > 0 ? '+' : ''}${delta} to target`;
      return `<div><small>${label} · observed → target</small><strong>${known ? actual : '—'} → ${desired}</strong><small>${change}</small></div>`;
    };
    results.innerHTML = servers.filter(s => !target.value || s.id === target.value).map(s => {
      const rows = s.models.map(m => `<li><div><strong>${esc(m.name)}</strong><small>${esc(m.backend ?? 'Backend unknown')}</small></div>
        ${metric('Context',m.context,context.valueAsNumber)}${metric('Parallel',m.parallel,parallel.valueAsNumber)}
        <span>${m.busy ? 'Busy' : 'Idle'}</span></li>`).join('');
      return `<article class="card"><div class="sh"><h3>${esc(s.name)}${s.production ? ' · Production' : ''}</h3>
        <span class="sub">${esc(when(s.seen))}</span></div>
        ${rows ? `<ul class="plan-table">${rows}</ul>` : `<p class="sub">${s.fresh ? 'No loaded llama.cpp chat model.' : 'Waiting for a fresh observation.'}</p>`}</article>`;
    }).join('') || '<p>Add a server first.</p>';
  }
  form.onsubmit = event => event.preventDefault();
  preset.onchange = () => {
    if (preset.value !== 'Custom') {
      const [,ctx,slots] = presets.find(([name]) => name === preset.value);
      context.value = ctx;
      parallel.value = slots;
    }
    compare();
  };
  context.oninput = parallel.oninput = () => { preset.value = 'Custom'; compare(); };
  target.onchange = compare;
  compare();
}
