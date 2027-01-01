import { send } from './login.js';
import { matchesFunction, workloadFilter } from './workloads.js';
import { esc, evidence, modelDetails, resources } from './resources.js';

const gb = v => v == null ? 'Unknown' : (v / 1e9).toFixed(2) + ' GB';
const table = (heads, rows, empty) => `<div class="scroll"><table><thead><tr>${heads.map(s => `<th>${s}</th>`).join('')}</tr></thead>
  <tbody>${rows.join('') || `<tr><td colspan="${heads.length}" class="sub">${empty}</td></tr>`}</tbody></table></div>`;
const tabs = ['Library', 'Downloads', 'Storage', 'Hosts', 'Agents', 'Placement', 'Distribution', 'Benchmark'];
const button = (text, action, i, enabled = true) => `<button class="btn" data-action="${action}" data-i="${i}" ${enabled ? '' : 'disabled'}>${text}</button>`;

export async function modelTools(root, fleet, selection = {}) {
  const $ = s => root.querySelector(s);
  let servers;
  try { ({ servers } = await send('GET', 'api/settings')); }
  catch (e) { root.textContent = e.message; return; }
  if (!root.isConnected || !servers.length) return;
  root.innerHTML = `<div class="history-tools"><div class="model-tabs">${tabs.map(t => `<button class="btn" data-tab="${t}">${t === 'Benchmark' ? 'Benchmark Lab' : t}</button>`).join('')}</div>
    <select aria-label="Model server" data-node>${servers.map((n,i) => `<option value="${i}">${esc(n.name)}</option>`).join('')}</select>
    <button class="btn" data-refresh>Refresh</button></div>
    <div class="card"><div data-panel></div><div role="status" class="said" data-status></div></div>`;
  let inference;
  let tab = selection.tab ?? tabs[0], generation = 0, timer, profile = 'Default', picked = '', location = 'shared';
  const panel = $('[data-panel]'), status = $('[data-status]');
  const server = $('[data-node]');
  if (selection.id) {
    const index = servers.findIndex(n => n.id === selection.id && n.url === selection.url);
    if (index < 0) server.add(new Option('Select a server', '', false, true), 0);
    else server.value = String(index);
  }
  const current = () => server.value === '' ? null : servers[+server.value];
  const choose = name => { picked = name; };
  function open(t, id) {
    if (id && id !== current()?.id) {
      const index = servers.findIndex(n => n.id === id);
      if (index < 0) { status.textContent = 'Refresh the server list.'; return; }
      inference = undefined;
      server.value = index;
      selection.filters = null;
      picked = '';
    }
    status.textContent = '';
    switchTab(t);
  }
  const api = (s, action, data = {}) => send('POST', 'api/settings/models', { node: s.id, url: s.url, volume: s.modelVolume ?? null, action, ...data });

  function review(s, action, data, message) {
    clearTimeout(timer);
    const dialog = document.createElement('dialog');
    root.append(dialog);
    dialog.innerHTML = `<form class="fields"><h2>${esc(s.name)} · ${esc(data.model)}</h2>
      <p>${esc(message)}</p>${s.production ? `<strong class="warn">Production · ${esc(s.production)}</strong>` : ''}
      <label>Type ${esc(s.name)} to confirm<input required autocomplete="off"></label>
      <p class="said bad" role="status"></p><div class="acts"><button class="btn" type="button">Cancel</button>
      <button class="btn main" type="submit">Confirm ${action}</button></div></form>`;
    dialog.querySelector('button').onclick = () => dialog.close();
    dialog.onclose = () => { dialog.remove(); if (root.isConnected) void refresh(); };
    dialog.querySelector('form').onsubmit = async e => {
      e.preventDefault();
      const submit = dialog.querySelector('[type=submit]');
      submit.disabled = true;
      try {
        const answer = await api(s, action, { ...data, confirm: dialog.querySelector('input').value });
        status.textContent = action === 'benchmark' ? 'Measured in ' + Math.round(answer.duration) + ' ms' :
          action === 'read' ? answer.mbps.toFixed(1) + ' MB/s · random p95 ' + answer.p95ms.toFixed(2) + ' ms' :
          action === 'move' || action === 'switch' ? 'Checking files. Follow progress in Distribution.' : 'Server job · ' + answer.status;
        if (action === 'pull') {
          tab = selection.tab = 'Downloads';
          for (const b of root.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed', b.dataset.tab === tab);
        }
        dialog.close();
      } catch (err) {
        dialog.querySelector('.bad[role=status]').textContent = err.message;
        submit.disabled = false;
      }
    };
    dialog.showModal();
  }

  function advice(comparisons, name, streaming) {
    const result = comparisons.find(r => r.model === name)?.result;
    if (result) return `Historical samples · ${esc(result.profile)} · check current evidence in Placement`;
    return streaming ? 'Test local storage for disk streaming' : 'No matched measurements';
  }

  function library(s, { items, free }, comparisons) {
    const target = inference ?? s;
    const peers = s.modelVolume ? servers.filter(v => v.modelVolume === s.modelVolume).map(v => v.name) : [];
    panel.innerHTML = `<div class="history-tools"><input type="search" placeholder="Search models" aria-label="Search models">
      ${workloadFilter('Model')}
      <select aria-label="Model state"><option>Compatible</option><option>Installed</option><option>Available</option><option>Runtime diagnostics</option></select>
      ${peers.length > 1 ? '<label>Inference server<select data-inference>' +
        servers.filter(v => v.modelVolume === s.modelVolume).map(v =>
          '<option value="' + esc(v.id) + '"' + (v === target ? ' selected' : '') + '>' + esc(v.name) + '</option>').join('') +
        '</select></label>' : ''}
      <button class="btn" data-clear-filters>Clear filters</button>
      <span class="sub">${gb(free)} free · ${esc(s.modelVolume || 'Volume unspecified')}</span></div>
      ${target !== s ? '<p class="sub">Download compatibility for ' + esc(target.name) +
        '. Shared volume labels do not verify physical access. Installed inventory belongs to ' + esc(s.name) + '.</p>' : ''}
      <div data-rows></div><p class="sub">Registered models download into the server’s configured directory.
      ${s.modelDownloads ? '' : 'Enable model downloads in Settings → Servers.'}</p>`;
    const filter = $('input[type=search]'), state = $('[aria-label="Model state"]');
    const kind = $('[data-function]');
    if (selection.filters) {
      filter.value = selection.filters.query;
      state.value = selection.filters.state;
      kind.value = selection.filters.kind;
    }
    function paint() {
      $('[data-clear-filters]').hidden = !filter.value && !kind.value && state.selectedIndex === 0;
      selection.filters = { query: filter.value, state: state.value, kind: kind.value };
      const shown = items.map((item, i) => ({ ...item, i })).filter(m =>
        matchesFunction(m, $('[data-function]').value) &&
        (state.selectedIndex === 1 || state.selectedIndex === 3 || ['ready','install'].includes(m.hardware?.state)) &&
        [m.name, m.type, m.recipe].join(' ').toLowerCase().includes(filter.value.toLowerCase()) &&
        (state.selectedIndex === 3 ? m.hardware?.state !== 'ready' : !state.selectedIndex || m.installed === (state.selectedIndex === 1)));
      const loaded = fleet().nodes.find(n => n.id === s.id)?.models ?? [];
      $('[data-rows]').innerHTML = table(['Model', 'Recipe', 'Size', 'State', 'Action'], shown.map(m => {
        const on = loaded.some(l => l.name === m.name);
        const streaming = ['ds4','halogen','strata'].includes(m.recipe);
        const title = m.installed ? `<button class="model-name" data-action="details" data-i="${m.i}">${esc(m.name)}</button>` : `<b>${esc(m.name)}</b>`;
        return `<tr><td>${title}<div class="sub">${esc(m.type)}${s.requiredModels?.includes(m.name) ? ' · required' : ''}</div>
          <div class="sub">${advice(comparisons, m.name, streaming)}</div>
          <div class="sub">${esc(m.hardware?.reason ?? '')}</div></td>
          <td>${esc(m.recipe ?? '—')}${streaming ? '<div class="sub">Storage streaming capable</div>' : ''}</td>
          <td>${m.size == null ? '—' : m.size + ' GB'}</td><td>${on ? 'Loaded' : m.installed ? 'Installed' : 'Available'}${!on && m.pinned ? ' · saved pin' : ''}</td>
          <td>${m.installed ? button('Advise', 'placement', m.i, target === s && m.hardware?.state === 'ready') + (target === s && m.hardware?.state === 'ready' && on && m.type === 'llm' ? button('Compare', 'compare', m.i) : '') : m.eligible ? button('Download', 'pull', m.i, !!s.modelDownloads && m.size > 0 && free >= m.size * 1e9) : m.blocked ? 'Repository policy' : 'Manual'}</td></tr>`;
      }), 'No matching models');
    }
    if ($('[data-inference]')) $('[data-inference]').onchange = e => {
      inference = servers.find(v => v.id === e.target.value);
      picked = '';
      void refresh();
    };
    filter.oninput = state.onchange = kind.onchange = paint;
    $('[data-clear-filters]').onclick = () => {
      filter.value = '';
      state.selectedIndex = kind.selectedIndex = 0;
      paint();
      filter.focus();
    };
    paint();
    panel.onclick = e => {
      const b = e.target.closest('[data-action]');
      if (!b) return;
      const m = items[b.dataset.i];
      picked = m.name;
      if (b.dataset.action === 'details') {
        const seq = ++generation;
        status.textContent = 'Reading model details…';
        api(s,'intelligence').then(data => {
          if (seq !== generation || !root.isConnected) return;
          status.textContent = '';
          modelDetails(root,data,m.name,open);
        }).catch(e => { if (seq === generation) status.textContent = e.message; });
        return;
      }
      if (m.installed) switchTab(b.dataset.action === 'compare' ? 'Benchmark' : 'Placement');
      else review(s, 'pull', { model: m.name, size: m.size, inferenceNode: target.id, inferenceUrl: target.url },
        `Download approximately ${m.size} GB to ${s.modelVolume || 'the default model directory'} with ${gb(free)} free. ${peers.length ? 'Volume users: ' + peers.join(', ') : 'Shared mounts are unknown.'} Inference server · ${target.name}. This does not load the model.`);
    };
  }

  function downloads(s, jobs, audit) {
    panel.innerHTML = `<h2>Server downloads</h2><p class="sub">Includes jobs started outside Lemon Grove. To retry a paused download, request the model again in Library.</p>` +
      table(['Model', 'State', 'Progress', 'Actions'], jobs.map((j,i) => `<tr><td>${esc(j.model)}</td><td>${esc(j.status)}</td>
      <td>${j.total ? gb(j.received) + ' / ' + gb(j.total) : 'Size pending'}${j.percent == null ? '' : `<progress max="100" value="${j.percent}"></progress>`}</td>
      <td>${j.running ? button('Pause','pause',i,!!s.modelDownloads) + button('Cancel','cancel',i,!!s.modelDownloads) : '—'}</td></tr>`), 'No model jobs reported') +
      activity(audit.filter(a => ['pull','pause','cancel'].includes(a.action)));
    panel.onclick = e => {
      const b = e.target.closest('[data-action]');
      if (b) {
        const j = jobs[b.dataset.i];
        review(s, b.dataset.action, { job: j.id, model: j.model }, 'Control this server job, including any external clients using it.');
      }
    };
  }

  function activity(rows) {
    return '<h3>Recent operations</h3>' + table(['Model','Time','Operator','Action','Result'], rows.slice(0,12).map(a =>
      `<tr><td>${esc(a.model)}</td><td>${new Date(a.t).toLocaleString()}</td><td>${esc(a.who)}</td><td>${esc(a.action)} ${esc(['move','switch'].includes(a.action) ? a.data.target : '')}</td><td>${esc(a.data.status)}</td></tr>`), 'No operations recorded');
  }

  function storage(s, { agent, offline }) {
    if (!agent) {
      if (offline) panel.insertAdjacentHTML('beforeend','<p class="warn">Storage agent unavailable</p>');
      return;
    }
    const m = agent.memory;
    panel.insertAdjacentHTML('beforeend', `<h2>${esc(s.name)} · ${esc(agent.platform)}</h2>
      <p>Memory · ${esc(m.scope)} · ${gb(m.available)} available · ${gb(m.free)} free of ${gb(m.total)}</p>
      <p>${agent.kind === 'direct' ? 'Direct share' : agent.kind === 'view' ? 'Local view · ' + gb(agent.local?.free) + ' free' : 'Unverified view'} · Shared ${esc(agent.volume)} · ${gb(agent.shared?.free)} free</p>
      <p class="sub">Resolved repository roots at ${new Date(agent.at).toLocaleString()}. Volumes may overlap. ${agent.truncated ? 'First 1,000 entries only.' : ''}</p>` +
      table(['Repository','Location','Entry'],agent.entries.map(r =>
        `<tr><td>${esc(r.repo)}</td><td>${esc(r.location)}</td><td>${r.linked ? 'Link' : 'Direct'}</td></tr>`),'No repositories'));

  }

  function distribution(s, { storage, move, audit, comparisons, agent, offline, unresolved, intelligence }) {
    const canReview = model => !move && !unresolved && !s.production && s.modelPlacement === true &&
      intelligence && !intelligence.pending && !intelligence.stale &&
      intelligence.models.find(m => m.model === model)?.advisor.eligible === true;
    panel.innerHTML = `<h2>Managed routes</h2><p class="sub">Each route switches a single unloaded model. The previous file remains available for rollback. Configure LEMON_GROVE_PLACEMENT to enable routes.</p>
      ${move ? `<div class="alert">${esc(move.model)} · copying and verifying ${gb(move.bytes)} / ${gb(move.total)}</div>` : ''}` +
      table(['Model','Shared volume / nodes','Current','Destination free','Action'], storage.map((r,i) => {
        const d = r.detail;
        return `<tr><td>${esc(r.model)}${r.model === picked ? ' · selected' : ''}<div class="sub">${advice(comparisons, r.model, false)}</div></td><td>${esc(r.volume)}<div class="sub">${esc(r.peers.join(', '))}</div></td>
          <td>${d?.current ?? 'Unavailable'}</td><td>${gb(d?.free)}</td><td>${d ? button('Switch to ' + d.target,'move',i,d.fits && canReview(r.model)) : 'Check mounts'}</td></tr>`;
      }), 'No configured routes on this server') + activity(audit.filter(a => ['move','switch','read'].includes(a.action)));
    const mapped = storage.length ? [] : agent?.models ?? [];
    if (offline) panel.insertAdjacentHTML('beforeend','<p class="warn">Storage agent unavailable</p>');
    if (unresolved) panel.insertAdjacentHTML('beforeend','<p class="warn">Unresolved switch. Writes are blocked until the agent confirms the result.</p>');
    if (mapped.length) panel.insertAdjacentHTML('beforeend', '<h2>Repository placement</h2>' +
      '<p class="sub">Read tests require an empty server and can warm the file cache. Allow a minute between tests.</p>' +
      table(['Model','Repository','Current','Actions'],mapped.map((m,i) =>
        `<tr><td>${esc(m.model)}${picked === m.model ? ' · selected' : ''}</td><td>${esc(m.repo)}</td><td>${esc(m.location)}</td>
        <td>${button('Test reads','read',i,agent.reads === true && s.commands === true && !s.production && !move && !intelligence?.pending && !intelligence?.stale &&
          intelligence?.nodes.find(n => n.id === s.id)?.reads === true && ['local','shared'].includes(m.location))}
        ${button('Review switch','switch',i,canReview(m.model) && agent.moves === true && ['local','shared'].includes(m.location))}</td></tr>`),'') +
      table(['Read test','Time','Storage','Sequential','Random p95'],audit.filter(a => a.action === 'read' && a.data.status === 'measured').slice(0,12).map(a =>
        `<tr><td>${esc(a.model)}</td><td>${new Date(a.t).toLocaleString()}</td><td>${esc(a.data.location)}</td>
        <td>${Number(a.data.mbps).toFixed(1)} MB/s</td><td>${Number(a.data.p95ms).toFixed(2)} ms</td></tr>`),'No read tests'));
    panel.onclick = e => {
      const b = e.target.closest('[data-action]');
      if (!b) return;
      if (b.dataset.action === 'read') return review(s,'read',{ model: mapped[b.dataset.i].model },
        'Read up to 64 MiB sequentially and 128 random blocks of up to 64 KiB. This may warm the cache.');
      if (b.dataset.action === 'switch') {
        const { model, repo } = mapped[b.dataset.i], seq = generation;
        b.disabled = true;
        api(s,'cachePlan',{ model }).then(plan => {
          if (seq !== generation) return;
          if (!plan.fits) throw Error('Insufficient or unknown local space');
          const target = plan.location === 'shared' ? 'local' : 'shared';
          review(s,'switch',{ model, target, revision: plan.revision },
            `Switch the entire ${repo} repository to ${target}. Verify ${gb(plan.repositoryBytes)}, copy ${gb(plan.needed)}. Both copies remain. Stop external writers, sync tasks and model loads first.`);
        }).catch(e => { if (seq === generation) status.textContent = e.message; }).finally(() => { b.disabled = false; });
        return;
      }
      const r = storage[b.dataset.i], { target, bytes, existing } = r.detail;
      review(s, 'move', { model: r.model, target, bytes, existing },
        `${existing == null ? 'Copy and verify' : 'Verify existing'} ${gb(bytes)} on ${target} storage. Switch the managed link and retain the original. Shared users: ${r.peers.join(', ')}. Stop external loads during this operation.`);
    };
  }

  function benchmark(s, { storage, audit, comparisons, agent, offline, intelligence }) {
    const loaded = fleet().nodes.find(n => n.id === s.id)?.models.filter(m => m.type === 'llm' && m.status === 'ready') ?? [];
    const rows = audit.filter(a => a.action === 'benchmark');
    const names = [...new Set([...(intelligence?.checkable ?? []), ...rows.map(a => a.model)])];
    if (!names.includes(picked)) picked = names[0] ?? '';
    const route = storage.find(r => r.model === picked);
    const mapped = !route && agent?.models.find(m => m.model === picked);
    if (!mapped && location === 'unknown') location = 'shared';
    if (route?.detail) location = route.detail.current;
    else if (mapped) location = mapped.location;
    const cohort = intelligence?.benchmarks.find(b => b.model === picked);
    const c = intelligence ? cohort?.result : comparisons.find(r => r.model === picked)?.result;
    const live = loaded.find(m => m.name === picked && intelligence?.checkable?.includes(m.name));
    panel.innerHTML = `<h2>Placement benchmark</h2><p class="sub">One fixed chat request, up to 64 output tokens. Repeat at least three times per location with the same model, profile and context. Allow one minute between runs.</p>
      <div class="history-tools"><select aria-label="Benchmark model" data-model>${names.map(name => `<option ${name === picked ? 'selected' : ''}>${esc(name)}</option>`).join('')}</select>
      <select data-location aria-label="Storage location" ${route || mapped ? 'disabled' : ''}>${location === 'unknown' ? '<option selected>Unknown</option>' : ''}<option value="shared">Shared</option><option value="local" ${location === 'local' ? 'selected' : ''}>Local</option></select>
      <input data-profile aria-label="Execution profile" maxlength="64" value="${esc(profile)}">
      ${button('Measure','benchmark',0,!!live && s.commands === true && !s.production && !offline && !intelligence?.pending && location !== 'unknown' && (!route || !!route.detail))}</div>
      ${s.production ? '<p class="warn">Production workload protected</p>' : ''}
      <p class="sub">${live ? esc(live.recipe) + ' · context ' + (live.contextTokens ?? 'unknown') : 'Load an idle chat model to measure.'}
      · ${route ? 'Managed link' : offline ? 'Agent unavailable' : mapped ? 'Agent · ' + esc(location) : 'Operator-declared storage'} · Name the active profile, e.g. Layered MoE. This label does not change runtime options.</p>
      ${c ? `<div class="alert"><b>Balanced choice · ${c.balanced}</b> Fastest · ${c.fastest} · ${esc(c.profile)} · ${c.tokens} tokens
      ${c.payback == null ? '' : ' · Local copy pays off after about ' + c.payback + ' requests'}</div>
      ${table(['Location','Runs','Median total','First token','End-to-end'], ['shared','local'].map(k => `<tr><td>${k}</td><td>${c[k].count}</td><td>${Math.round(c[k].duration)} ms</td><td>${Math.round(c[k].ttft)} ms</td><td>${c[k].rate.toFixed(1)} tok/s</td></tr>`))}
      <p class="sub">Prefer shared storage within 10% of the fastest median. The latest sample defines the comparison group.</p>` :
      '<p class="warn">Insufficient matching measurements for a recommendation.</p>'}
      ${evidence(cohort)}
      <h3>Recorded samples · including excluded runs</h3>
      ${table(['Profile','Time','Storage','First token','Total','Tokens','Disk read / network RX / major faults'], rows.filter(a => a.model === picked).slice(0,30).map(a =>
        `<tr><td>${esc(a.data.profile)}</td><td>${new Date(a.t).toLocaleString()}</td><td>${esc(a.data.location)} · ${a.data.managed ? 'link' : a.data.io ? 'agent' : 'declared'}</td><td>${Math.round(a.data.ttft)} ms</td><td>${Math.round(a.data.duration)} ms</td><td>${a.data.tokens ?? '—'}</td>
        <td>${a.data.io ? esc(a.data.scope ?? 'unknown') + ' · ' + gb(a.data.io.disk) + ' / ' + gb(a.data.io.rx) + ' / ' + esc(a.data.io.faults ?? '—') : '—'}</td></tr>`), 'No measurements yet')}
        <p class="sub">Host counters include other workloads. Container RX may exclude shared storage traffic. Disk and major faults are hidden outside host scope. Missing or reset counters are unknown.</p>`;
    $('[data-model]').onchange = e => { picked = e.target.value; void refresh(); };
    $('[data-location]').onchange = e => { location = e.target.value; };
    $('[data-profile]').oninput = e => { profile = e.target.value; };
    $('[data-action]').onclick = () => review(s, 'benchmark', { model: picked, profile, location },
      `Send one inference request on ${location} storage with profile “${profile}”. Verify the active weights and cache conditions first.`);
  }

  async function refresh(progressOnly = false) {
    clearTimeout(timer);
    if (!root.isConnected) return;
    const seq = ++generation, s = current();
    panel.onclick = null;
    panel.scrollTop = 0;
    panel.dataset.section = tab;
    selection.tab = tab;
    if (!s) {
      panel.textContent = 'The previous server is no longer available. Select a server to continue.';
      return;
    }
    selection.id = s.id;
    selection.url = s.url;
    panel.textContent = 'Reading…';
    try {
      if (['Storage','Hosts','Agents','Placement'].includes(tab)) {
        const data = tab === 'Storage' ? await api(s,'inspect',{ intelligence:true }) : { intelligence: await api(s,'intelligence') };
        if (seq !== generation) return;
        if (data.intelligence) resources(panel, tab, data.intelligence, picked, choose, open);
        else panel.textContent = 'Resource inventory unavailable.';
        if (tab === 'Storage') storage(s,data);
        return;
      }
      if (tab === 'Library') {
        const [result, summary] = await Promise.all([api(s, 'library', { inferenceNode: inference?.id, inferenceUrl: inference?.url }), api(s, 'summary')]);
        if (seq === generation) library(s, result, summary.comparisons);
        return;
      }
      const data = tab === 'Downloads' ? await api(s,'activity') : await api(s,'inspect',{ intelligence: !progressOnly });
      if (seq !== generation) return;
      if (tab === 'Downloads') {
        const jobs = await api(s, 'jobs');
        if (seq !== generation) return;
        downloads(s, jobs.items, data.audit);
        if (data.watching || jobs.items.some(j => j.running)) timer = setTimeout(refresh, 3000);
      } else if (tab === 'Distribution') {
        distribution(s, data);
        if (data.move) timer = setTimeout(() => refresh(true), 2000);
        else if (progressOnly) status.textContent = 'Operation finished. Refresh the inventory to review further actions.';
      } else benchmark(s, data);
    } catch (e) { if (seq === generation) panel.textContent = e.message; }
  }
  function switchTab(t) {
    tab = t;
    for (const b of root.querySelectorAll('[data-tab]')) b.setAttribute('aria-pressed', b.dataset.tab === t);
    void refresh();
  }
  for (const b of root.querySelectorAll('[data-tab]')) b.onclick = () => { status.textContent = ''; switchTab(b.dataset.tab); };
  server.onchange = () => { selection.filters = null; inference = undefined; status.textContent = ''; picked = ''; location = 'shared'; profile = 'Default'; void refresh(); };
  $('[data-refresh]').onclick = () => { status.textContent = ''; void refresh(); };
  switchTab(tab);
}
