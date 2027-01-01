import { send } from './login.js';
import { review } from './management.js';
import { matchesFunction, workloadFilter } from './workloads.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
const path = 'api/settings/backends';
const labels = { installed: 'Installed', installable: 'Installable', update_available: 'Update available',
  update_required: 'Update required', action_required: 'Action required', unsupported: 'Unsupported' };
const options = (values) => [...new Set(values.filter(Boolean))].sort().map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');
const key = (b) => b.recipe + ':' + b.backend;
const actions = (b) => {
  if (['system', 'auto'].includes(b.backend)) return [];
  if (b.state === 'installable') return ['install'];
  if (b.state.startsWith('update_')) return ['update', 'uninstall'];
  return b.state === 'installed' ? ['uninstall'] : [];
};
const title = { install: 'Install', uninstall: 'Uninstall', update: 'Update', compare: 'Compare backends' };
const fmt = (n) => Math.round(n * 10) / 10;
const mb = (n) => fmt(n / 1e6) + ' MB';

function results(task) {
  if (!task.results?.length) return '';
  return `<div class="scroll"><table aria-label="Comparison results"><thead><tr><th>Backend</th><th>First token</th><th>Elapsed</th>
    <th>Tokens</th><th>Tokens/s incl. first token</th></tr></thead><tbody>${task.results.map((r) =>
      `<tr><td>${esc(r.backend)} · ${esc(r.version ?? '—')}</td><td>${fmt(r.ttft)} ms</td><td>${fmt(r.duration)} ms</td>
      <td>${r.tokens ?? '—'}</td><td>${r.tokens && r.duration ? fmt(1000 * r.tokens / r.duration) : '—'}</td></tr>`).join('')}</tbody></table></div>`;
}

export async function backendView(box, ask, dialog, initial = '') {
  const get = (s) => box.querySelector(s);
  let data;
  try { data = await send('GET', path); }
  catch (e) { box.textContent = e.message; return; }
  if (!box.isConnected) return;
  const { nodes } = data;
  const serverOptions = nodes.map((n) => `<option value="${esc(n.id)}">${esc(n.name)}</option>`).join('');
  box.innerHTML = `<div class="sh"><h2>Backend manager</h2><button class="btn" data-refresh>Refresh</button></div>
    <div class="fields management backends"><div role="status"></div>
    <div class="card fields"><div class="schedule-fields">
    <label>Server<select data-node-filter><option value="">All servers</option>${serverOptions}</select></label>
    ${workloadFilter('Backend')}
    <label>Runtime<select data-key><option value="">All backends</option></select></label>
    </div>
    <details><summary>More filters <span data-extra></span></summary><div class="schedule-fields">
    <label>Group<select data-group><option value="">All groups</option>${options(nodes.map((n) => n.group))}</select></label>
    <label>Tag<select data-tag><option value="">All tags</option>${options(nodes.flatMap((n) => n.tags ?? []))}</select></label>
    <label>State<select data-state><option value="">All states</option>${Object.entries(labels).filter(([v]) => !['unsupported','action_required'].includes(v)).map(([v, name]) => `<option value="${v}">${name}</option>`).join('')}</select></label></div>
    <label class="line"><input type="checkbox" data-common>Common runtimes only</label></details>
    <span class="sub" data-function-note></span>
    <details><summary>Runtime diagnostics</summary><div data-excluded class="sub"></div></details>
    <span class="sub" data-coverage></span>
    <div class="scroll"><table aria-label="Backend catalog"><thead><tr><th>Server</th><th>Runtime</th><th>State</th><th>Actions</th></tr></thead><tbody data-catalog></tbody></table></div>
    <p class="sub">Manage permissions in <a href="#settings-servers">Servers → Edit</a>. For bulk actions choose a runtime and action, then select up to ten eligible servers. Preview checks each server again.</p>
    <div class="acts"><label class="line"><input type="checkbox" data-all>Select eligible</label>
      <select aria-label="Bulk action" data-action><option value="install">Install</option><option value="update">Update</option><option value="uninstall">Uninstall</option></select>
      <button class="btn main" data-bulk>Preview selected</button></div></div>
    <div class="card fields"><h3>Compare backends</h3><span class="sub">Use an empty test server with model and backend commands enabled, no required models and no synthetic checks. One fixed chat request per runtime. Load time is excluded. Each test model is unloaded afterwards.</span>
    <div class="schedule-fields"><label>Test server<select data-test-node>${serverOptions}</select></label><label>Chat model<select data-model></select></label></div>
    <div class="acts" data-choices></div><div><button class="btn main" data-compare>Preview comparison</button></div></div>
    <div class="card"><div class="sh"><h3>Backend history</h3><span class="sub">Latest 100 operations · filtered by server</span></div>
    <div data-history></div></div></div>`;
  const filter = get('[data-node-filter]'), testNode = get('[data-test-node]'), model = get('[data-model]');
  if (nodes.some((n) => n.id === initial)) filter.value = testNode.value = initial;
  const action = get('[data-action]'), runtime = get('[data-key]'), all = get('[data-all]');
  const status = get('[role=status]');
  const selected = () => [...box.querySelectorAll('[data-row]:checked')].map((e) => e.value);
  const count = () => {
    const n = selected().length, total = box.querySelectorAll('[data-row]:enabled').length;
    all.checked = n === total && n > 0;
    all.indeterminate = n > 0 && n < total;
    all.disabled = !total;
    get('[data-bulk]').disabled = !n || n > 10;
    get('[data-bulk]').textContent = `Preview selected (${n})`;
  };
  let pending = false;
  async function preview(params) {
    if (pending) return;
    pending = true;
    status.textContent = 'Checking server state…';
    try {
      const plan = await send('POST', 'api/settings/preview', { operation: 'backend', ...params });
      status.textContent = '';
      if (box.isConnected) review(dialog, plan, title[params.action], async (msg) => {
        status.textContent = msg;
        await refresh();
        get('[data-history]').scrollIntoView({ block: 'nearest' });
      });
    } catch (e) { status.textContent = e.message; status.scrollIntoView({ block: 'nearest' }); }
    finally { pending = false; }
  }
  function catalog() {
    const group = get('[data-group]').value, tag = get('[data-tag]').value, state = get('[data-state]').value;
    const kind = get('[data-function]').value, common = get('[data-common]').checked;
    const extras = [group, tag, state, common].filter(Boolean).length;
    get('[data-extra]').textContent = extras ? `(${extras})` : '';
    get('[data-function-note]').textContent = kind
      ? 'Based on explicit labels of downloaded models in fresh inventories. Missing labels do not establish incompatibility.'
      : 'Choose a function to match downloaded models. All functions also shows runtimes without model evidence.';
    const rows = [], excluded = [];
    const scope = data.nodes.filter(n => (!filter.value || filter.value === n.id) &&
      (!group || group === n.group) && (!tag || n.tags?.includes(tag)));
    const offered = (n, b) => n.verified && b.state !== 'unsupported' && b.state !== 'action_required' &&
      (!state || b.state === state) && actions(b).length && matchesFunction(b,kind);
    const last = runtime.value;
    const sets = scope.map(n => new Set(n.items.filter(b => offered(n,b)).map(key)));
    const keys = [...new Set(sets.flatMap(s=>[...s]))].filter(k=>!common || sets.every(s=>s.has(k)));
    const visible = new Set(keys);
    runtime.innerHTML = '<option value="">All backends</option>' + options(keys);
    if (keys.includes(last)) runtime.value = last;
    for (const n of scope) {
      const note = !n.online ? 'Offline' : !n.enabled ? 'Read only' : n.blocked ? 'Downloads disabled' : '';
      if (!n.items.length) rows.push(`<tr><td>${esc(n.name)}</td><td colspan="3">${note || 'No catalog reported'}</td></tr>`);
      for (const b of n.items) {
        if (kind && !matchesFunction(b,kind) && n.verified && actions(b).length) continue;
        if (!offered(n,b)) {
          if (!state || state === b.state) excluded.push(n.name + ' · ' + key(b) + ' · ' +
            (n.verified ? [labels[b.state], b.message, b.action].filter(Boolean).join(' · ') : 'Unverified. Refresh inventory.'));
          continue;
        }
        if (!visible.has(key(b)) || (runtime.value && key(b) !== runtime.value)) continue;
        const eligible = n.online && n.enabled ? actions(b).filter((a) => !n.blocked || a === 'uninstall') : [];
        const info = [b.version, b.format, b.tier, b.publisher].filter(Boolean).join(' · ');
        rows.push(`<tr><td><label class="line"><input type="checkbox" data-row value="${n.id}" ${runtime.value && eligible.includes(action.value) ? '' : 'disabled'}>${esc(n.name)}</label>
          <div class="sub">${note}</div></td><td><b>${esc(key(b))}</b><div class="sub">${esc(info)}</div></td>
          <td><span class="${b.state === 'installed' ? 'ok' : b.state.startsWith('update_') ? 'warn' : ''}">${labels[b.state]}</span>
          ${b.message || b.action ? `<details><summary>Requirements</summary>${esc([b.message, b.action].filter(Boolean).join(' · '))}</details>` : ''}</td>
          <td><div class="acts">${eligible.map((a) => `<button class="btn ${a === 'uninstall' ? 'danger' : ''}" data-single="${a}" data-id="${n.id}" data-runtime="${esc(key(b))}">${title[a]}</button>`).join('')}</div></td></tr>`);
      }
    }
    const skipped = scope.filter(n => !n.verified || !n.enabled || !n.items.some(b =>
      offered(n,b) && key(b) === runtime.value && actions(b).includes(action.value) &&
      (!n.blocked || action.value === 'uninstall')));
    get('[data-coverage]').textContent = runtime.value && skipped.length ?
      'Excluded for runtime, state or permission · ' + skipped.map(n => n.name).join(', ') : '';
    get('[data-excluded]').textContent = excluded.join(' / ') || 'No excluded runtimes in this view.';
    get('[data-catalog]').innerHTML = rows.join('') || '<tr><td colspan="4">No matching backends</td></tr>';
    count();
  }
  const submit = (ids, key, action) => {
    const [recipe, backend] = key.split(':');
    void preview({ ids, action, recipe, backend });
  };
  get('[data-catalog]').onclick = (e) => {
    const b = e.target.closest('[data-single]')?.dataset;
    if (b) submit([b.id], b.runtime, b.single);
  };
  get('[data-catalog]').onchange = count;
  get('[data-bulk]').onclick = () => submit(selected(), runtime.value, action.value);
  all.onchange = () => { for (const el of box.querySelectorAll('[data-row]:enabled')) el.checked = all.checked; count(); };
  for (const s of [runtime, action, get('[data-state]'), get('[data-tag]'), get('[data-group]'),
    get('[data-function]'), get('[data-common]')]) s.onchange = catalog;
  function choices() {
    const n = data.nodes.find((s) => s.id === testNode.value);
    const variant = n?.models.find(m => m.name === model.value);
    const backends = n?.items.filter(b => b.recipe === variant?.recipe && variant.backends.includes(b.backend)) ?? [];
    get('[data-choices]').innerHTML = backends.map((b) =>
      `<label class="line"><input type="checkbox" value="${esc(b.backend)}">${esc(b.backend)}</label>`).join('') || 'No downloaded chat model with two installed backends';
    get('[data-compare]').disabled = !n?.online || !n.enabled || !n.commands || backends.length < 2;
  }
  function models() {
    const n = data.nodes.find((s) => s.id === testNode.value);
    model.innerHTML = options(n?.models.map((m) => m.name) ?? []);
    choices();
  }
  testNode.onchange = models;
  model.onchange = choices;
  get('[data-compare]').onclick = () => preview({ ids: [testNode.value], action: 'compare', model: model.value,
    backends: [...box.querySelectorAll('[data-choices] input:checked')].map((el) => el.value) });
  function history() {
    const tasks = [...new Map([...data.active, ...data.history].map((t) => [t.id, t])).values()];
    get('[data-history]').innerHTML = tasks.filter((t) => !filter.value || filter.value === t.node).map((t) => {
      const name = data.nodes.find((n) => n.id === t.node)?.name ?? t.node;
      const time = new Date(t.t).toLocaleString('en-GB');
      const detail = [t.version, t.after].filter(Boolean).join(' → ');
      return `<div class="entry"><div class="window"><b>#${t.id} · ${esc(name)} · ${esc(title[t.action])} · ${esc(t.recipe)}:${esc(t.backend)}</b>
        <span class="${t.status === 'failed' ? 'bad' : t.status === 'completed' ? 'ok' : ''}">${esc(t.status)}</span></div>
        <div class="sub">${esc([time, t.who, t.model, detail, t.detail, t.control].filter(Boolean).join(' · '))}</div>
        ${!t.ended && t.job ? `<div class="acts"><progress max="100" value="${t.percent ?? 0}"></progress>
        <span>${t.percent ?? 0}% · ${mb(t.received ?? 0)}${t.total ? ' / ' + mb(t.total) : ''}</span>
        ${['pause','cancel'].map((a) => `<button class="btn" data-task="${t.id}" data-control="${a}">${a === 'pause' ? 'Pause' : 'Cancel'}</button>`).join('')}</div>` : ''}
        ${results(t)}</div>`;
    }).join('') || '<span class="sub">No operations recorded yet.</span>';
  }
  get('[data-history]').onclick = (e) => {
    const b = e.target.closest('[data-control]')?.dataset;
    if (!b) return;
    ask('Change this download?', 'Request ' + b.control + ' for operation #' + b.task + ' on Lemonade.', 'Confirm', async () => {
      try { await send('POST', path + '/control', { id: Number(b.task), action: b.control }); await refresh(); }
      catch (err) { status.textContent = err.message; }
    });
  };
  let request = 0, timer;
  async function refresh() {
    clearTimeout(timer);
    const current = ++request;
    try {
      const result = await send('GET', path + '?node=' + encodeURIComponent(filter.value));
      if (!box.isConnected || current !== request) return;
      const changed = JSON.stringify(data.nodes) !== JSON.stringify(result.nodes);
      data = result;
      history();
      if (changed) { catalog(); models(); }
    } catch (e) { status.textContent = e.message; }
    if (box.isConnected && current === request && data.active.length) timer = setTimeout(() => { if (box.isConnected) void refresh(); }, 2000);
  }
  filter.onchange = () => {
    window.history.replaceState(window.history.state, '', filter.value ? '#backends-' + encodeURIComponent(filter.value) : '#backends');
    catalog();
    if (filter.value) { testNode.value = filter.value; models(); }
    void refresh();
  };
  get('[data-refresh]').onclick = refresh;
  catalog();
  models();
  history();
  if (data.active.length) void refresh();
}
