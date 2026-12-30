import { send } from './login.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const when = (t) => t ? new Date(t).toLocaleString('en-GB') : 'Never';
const post = (path, data) => send('POST', 'api/settings/' + path, data);
const options = (values) => [...new Set(values.filter(Boolean))].sort().map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
const lines = (v, sep) => v.split(sep).map((s) => s.trim()).filter(Boolean);
const names = { requiredModels: 'Required models', alerts: 'Alerts', rules: 'Rules', deviation: 'Anomaly threshold (%)',
  commands: 'Commands', synthetic: 'Synthetic checks', recovery: 'Recovery' };
const show = (v) => {
  if (Array.isArray(v)) return v.map(show).join(', ') || 'None';
  if (v == null || v === false) return 'Off';
  if (v === true) return 'On';
  if (typeof v === 'object') return Object.entries(v).map(([k, x]) => k + ' ' + x).join(' · ');
  return String(v);
};

function inventory(s) {
  const d = s.history[0]?.data;
  if (!d) return '<span class="sub">Waiting for system information</span>';
  const cpu = [d.cpu, d.cores && `${d.cores} cores`, d.threads && `${d.threads} threads`, d.ram && `${d.ram} GB RAM`];
  const devices = [...d.gpus.map((g) => g.name), d.gpuMemory && `${d.gpuMemory} GB GPU memory`, d.sharedMemory && 'Shared memory', d.hasNpu && (d.npuFamily || 'NPU')];
  const engines = d.engines.map((e) => `${esc(e.name)} · ${esc(e.on)} ${esc(e.version ?? '—')}${e.updateNeeded ? ' <b>Update needed</b>' : ''}`);
  const history = s.history.map(({ t, data }, i) => {
    const old = s.history[i + 1]?.data;
    const changes = old ? Object.keys(data).filter((k) => JSON.stringify(data[k]) !== JSON.stringify(old[k]))
      .map((k) => `<div>${esc(k)} · ${esc(show(old[k]))} → ${esc(show(data[k]))}</div>`).join('') : 'Oldest retained snapshot shown';
    return `<div class="entry"><b>${when(t)}</b>${changes}</div>`;
  });
  const join = (list) => esc(list.filter(Boolean).join(' · '));
  return `${join([d.os, d.osDetail])}<br>${join(cpu)}<br>${join(devices)}${d.diskTotal ? ' · ' + Math.round(d.diskTotal / 1e9) + ' GB disk' : ''}
    <div class="sub">${engines.join('<br>')}</div><details><summary>Inventory history (${history.length})</summary>${history.join('')}</details>`;
}

function drift(s, ref) {
  const base = ref.profile ? { ...ref.profile, ...ref.local } : ref;
  const own = { ...s.profile, ...s.local };
  const diff = Object.keys(names).filter((k) => k in base && JSON.stringify(base[k]) !== JSON.stringify(own[k]));
  return diff.length ? `<details><summary>${diff.length} difference${diff.length === 1 ? '' : 's'}</summary>${diff.map((k) =>
    `<div class="entry"><b>${names[k]}</b><div>Here · ${esc(show(own[k]))}</div><div>Reference · ${esc(show(base[k]))}</div></div>`).join('')}</details>` : 'Matches';
}

function fields(operation, templates) {
  if (operation === 'labels') return `<label>Group<input name="group" maxlength="40"></label><label>Tags<input name="tags" placeholder="Comma-separated"></label>
    <span class="sub">Replaces both fields. Empty fields clear existing labels.</span>`;
  if (operation === 'template') return `<label>Apply template<select name="template" required>${options(templates.map((t) => t.name))}</select></label>`;
  if (operation === 'required') return `<label>Required models<textarea name="models" rows="3" placeholder="One exact name per line"></textarea></label>
    <label>Common choices<select data-common></select></label>
    <span class="sub">Replaces the list. A change disables recovery.</span>`;
  if (operation === 'model') return `<label>Command<select name="action"><option>load</option><option>unload</option><option>pin</option><option>unpin</option></select></label>
    <label data-command-model>Model<select name="model" required></select></label><span class="sub">Up to 10 servers. Commands run independently. Servers in maintenance are skipped.</span>`;
  if (operation === 'end') return 'End current maintenance on all selected servers. Future windows are kept.';
  return `${operation === 'schedule' ? `<label>Local start<input name="start" type="datetime-local" required></label>
    <label>Repeat<select name="repeat"><option>once</option><option>daily</option><option>weekly</option></select></label>` : ''}
    <label>Minutes<input type="number" name="minutes" min="1" max="10080" value="60" required></label>
    <label>Note<input name="note" maxlength="120"></label>`;
}

export function review(dialog, { rows, token, expires }, title, done) {
  const d = dialog(`<form class="fields batch"><h2>${esc(title)}</h2><span class="sub">Preview expires at ${when(expires)}.</span>
    ${rows.map((r, i) => `<div class="entry"><b>${esc(r.name)}</b>${r.refusal ? `<p class="bad">Skipped · ${esc(r.refusal)}</p>` :
      r.effects.map((effect) => `<div>${esc(effect)}</div>`).join('') || '<div>No changes</div>'}
      ${r.confirm ? `<label>Type ${esc(r.confirm)} to confirm<input data-confirm="${i}" required autocomplete="off"></label>` : ''}</div>`).join('')}
    <div class="bad" role="alert"></div><div class="acts"><button class="btn" type="button" data-cancel autofocus>Cancel</button>
    <button class="btn main" ${rows.every((r) => r.refusal || !r.effects.length) ? 'disabled' : ''}>Confirm changes</button></div></form>`);
  d.querySelector('form').onsubmit = async (e) => {
    e.preventDefault();
    const btn = d.querySelector('.main');
    btn.disabled = true;
    try {
      const confirm = rows.map((r, i) => d.querySelector(`[data-confirm="${i}"]`)?.value);
      const result = await post('apply', { token, confirm });
      d.close();
      done(result.rows.map((r) => `${r.name} · ${r.result}`).join('\n'));
    } catch (err) { d.querySelector('[role=alert]').textContent = err.message; btn.disabled = false; }
  };
}

export async function managementView(box, ask, dialog, message = '') {
  box.textContent = 'Reading inventory…';
  let data;
  try { data = await send('GET', 'api/settings/management'); }
  catch (e) { box.textContent = e.message; return; }
  const { servers, templates, release, automatic } = data;
  const serverOptions = servers.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('');
  const refs = [...servers, ...templates];
  box.innerHTML = `<div class="sh"><h2>Fleet management</h2><button class="btn" data-refresh>Refresh</button></div>
    <div class="fields management"><div role="status">${esc(message)}</div>
    <div class="card fields"><div class="window"><div><b>Lemonade stable · ${esc(release.version ?? 'Unknown')}</b>
      <div class="sub">Last verified ${when(release.checked)} · ${automatic ? 'Daily checks' : 'Manual checks'} · GitHub</div></div>
      <button class="btn" data-check>Check for updates</button></div>
      ${release.error ? `<div class="bad">${esc(release.error)}. Showing last known results.</div>` : ''}
      <div class="schedule-fields"><label>Group<select data-group><option value="">All groups</option>${options(servers.map((s) => s.group))}</select></label>
      <label>Tag<select data-tag><option value="">All tags</option>${options(servers.flatMap((s) => s.tags ?? []))}</select></label>
      <label>Compare with<select data-ref>${refs.map((r, i) => `<option value="${i}">${r.id ? 'Server' : 'Template'} · ${esc(r.name)}</option>`).join('')}</select></label></div>
      <div class="scroll"><table aria-label="Fleet inventory"><thead><tr><th><label class="line"><input type="checkbox" data-all>Select visible</label></th>
      <th>Lemonade</th><th>Hardware &amp; software</th><th>Configuration</th></tr></thead><tbody></tbody></table></div>
      <span class="sub">Last known inventory · up to ten snapshots per server. Server comparisons include commands, recovery and synthetic checks.</span></div>
    <form class="card fields" data-batch><div class="window"><h3>Bulk actions</h3><span data-count></span></div>
      <label>Operation<select name="operation"><option value="labels">Set group and tags</option><option value="required">Set required models</option>
      <option value="template" ${templates.length ? '' : 'disabled'}>Apply template</option><option value="start">Start maintenance</option>
      <option value="schedule">Schedule maintenance</option><option value="end">End maintenance</option><option value="model">Run model command</option></select></label>
      <div class="fields" data-fields></div><div class="acts"><button class="btn main">Preview changes</button><span class="bad" role="alert"></span></div></form>
    <form class="card fields" data-template><h3>Monitoring templates</h3>
      <span class="sub">Copies alerts, rules, anomaly threshold and required models. Commands, recovery, scheduled checks and credentials stay local.</span>
      <div class="schedule-fields"><label>Source server<select name="node" required>${serverOptions}</select></label>
      <label>Template name<input name="title" maxlength="60" required></label></div>
      <div class="acts"><button class="btn">Save template</button><span class="bad" role="alert"></span></div>
      ${templates.map((t, i) => `<div class="window"><details><summary>${esc(t.name)}</summary>${Object.keys(t).filter((k) => k !== 'name').map((k) => `<div>${names[k]} · ${esc(show(t[k]))}</div>`).join('')}</details>
        <button type="button" class="btn danger" data-delete="${i}">Delete</button></div>`).join('')}</form></div>`;
  const get = (s) => box.querySelector(s);
  const refresh = (msg) => managementView(box, ask, dialog, msg);
  get('[data-refresh]').onclick = () => refresh();
  get('[data-check]').onclick = async (e) => {
    e.target.disabled = true;
    try { await post('updates', {}); await refresh(); }
    catch (err) { get('[role=status]').textContent = err.message; e.target.disabled = false; }
  };
  const all = get('[data-all]'), batch = get('[data-batch]');
  const selected = () => [...box.querySelectorAll('tbody input:checked')].map((c) => c.value);
  const count = () => {
    const n = selected().length, total = box.querySelectorAll('tbody input').length;
    all.checked = n === total && n > 0;
    all.indeterminate = n > 0 && n < total;
    get('[data-count]').textContent = `${n} of ${total} selected`;
    batch.querySelector('button').disabled = n === 0;
    common();
  };
  function render() {
    const group = get('[data-group]').value, tag = get('[data-tag]').value;
    const ref = refs[get('[data-ref]').value];
    get('tbody').innerHTML = servers.filter((s) => (!group || s.group === group) && (!tag || s.tags?.includes(tag))).map((s) =>
      `<tr><td><label class="line"><input type="checkbox" value="${s.id}">${esc(s.name)}</label>
        <div class="sub">${esc([s.group, ...(s.tags ?? [])].filter(Boolean).join(' · '))}</div></td>
        <td>${esc(s.installed ?? '—')}${s.online ? '' : ' · Offline'}<div class="sub">${esc(s.update)}</div></td>
        <td>${inventory(s)}</td><td>${s === ref ? 'Reference' : drift(s, ref)}</td></tr>`).join('') || '<tr><td colspan="4">No matching servers</td></tr>';
    count();
  }
  for (const el of box.querySelectorAll('[data-group],[data-tag],[data-ref]')) el.onchange = render;
  all.onchange = () => { for (const el of box.querySelectorAll('tbody input')) el.checked = all.checked; count(); };
  get('tbody').onchange = count;
  render();
  const operation = batch.elements.operation;
  function common() {
    const required = get('[data-common]');
    const command = get('[data-command-model]');
    if (!required && !command) return;
    if (command && batch.elements.action.value !== 'load') {
      command.innerHTML = 'Model<input name="model" required maxlength="256">';
      get('[data-exclusions]')?.remove();
      return;
    }
    const ids = selected();
    const groups = servers.filter(s => ids.includes(s.id)).map(s => required ? s.choices : s.loadable);
    const commonNames = (groups[0] ?? []).filter(name => groups.every(group => group.includes(name)));
    const excluded = [...new Set(groups.flat())].filter(name => !commonNames.includes(name));
    if (command) command.innerHTML = 'Model<select name="model" required></select>';
    const list = required || batch.elements.model;
    list.innerHTML = '<option value="">Choose a verified model…</option>' + options(commonNames);
    get('[data-exclusions]')?.remove();
    const note = document.createElement('span');
    note.dataset.exclusions = '';
    note.className = 'sub';
    note.textContent = !ids.length ? 'Select servers first.' :
      'Verified on all targets · ' + commonNames.length + '. Excluded for runtime, inventory or command prerequisites · ' +
      (excluded.join(', ') || 'None');
    list.parentElement.after(note);
    if (required) required.onchange = () => {
      const field = batch.elements.models;
      if (required.value) field.value = [...new Set([...lines(field.value, '\n'), required.value])].join('\n');
      required.value = '';
    };
  }
  operation.onchange = () => {
    get('[data-fields]').innerHTML = fields(operation.value, templates);
    const action = get('[name=action]');
    if (action) action.onchange = common;
    common();
  };
  operation.onchange();
  batch.onsubmit = async (e) => {
    e.preventDefault();
    get('[role=status]').textContent = '';
    const submit = batch.querySelector('button');
    submit.disabled = true;
    const input = Object.fromEntries(new FormData(batch));
    const op = input.operation;
    if (op === 'labels') input.tags = lines(input.tags, ',');
    if (op === 'required') input.requiredModels = lines(input.models, '\n');
    if (['start', 'schedule', 'end'].includes(op)) {
      Object.assign(input, { operation: 'maintenance', action: op, minutes: Number(input.minutes), zone: Intl.DateTimeFormat().resolvedOptions().timeZone });
      if (op === 'schedule') input.start = new Date(input.start).getTime();
    }
    const error = batch.querySelector('[role=alert]');
    error.textContent = '';
    try {
      const title = op === 'model' ? `${input.action} · ${input.model}` : operation.selectedOptions[0].textContent;
      const preview = await post('preview', { ...input, ids: selected() });
      if (box.isConnected) review(dialog, preview, title, refresh);
    } catch (err) { error.textContent = err.message; }
    finally { count(); }
  };
  const form = get('[data-template]');
  const save = async (input, message) => {
    try { await post('templates', input); await refresh(message); }
    catch (e) { form.querySelector('[role=alert]').textContent = e.message; }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    void save({ action: 'save', name: form.elements.title.value, node: form.elements.node.value }, 'Template saved');
  };
  for (const btn of box.querySelectorAll('[data-delete]')) btn.onclick = () => {
    const name = templates[btn.dataset.delete].name;
    ask(`Delete ${name}?`, 'Applied settings stay in place.', 'Delete template', () => save({ action: 'delete', name }, 'Template deleted'));
  };
}
