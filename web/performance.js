import { send } from './login.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (t) => t ? new Date(t).toLocaleString('en-GB') : '—';
const ms = (v) => v == null ? '—' : Math.round(v) + ' ms';
const path = 'api/settings/probes';
const options = (values) => values.map((v) => `<option value="${esc(v)}">${esc(v)}</option>`).join('');

function summary(items, name) {
  const rows = [...Map.groupBy(items, (r) => JSON.stringify([r.kind, r.model, r.node])).values()];
  if (!rows.length) return '';
  const percentile = (values, p) => ms(values[Math.ceil(values.length * p / 100) - 1]);
  return `<div class="card scroll"><table aria-label="Test summary"><thead><tr>
    <th>Workload</th><th>Model</th><th>Server</th><th>Passed / tried</th><th>Skipped</th><th>P95 / P99 elapsed</th>
    </tr></thead><tbody>${rows.map((group) => {
      const { kind, model, node } = group[0];
      const times = group.filter((r) => r.outcome === 'passed').map((r) => r.duration).sort((a, b) => a - b);
      const skipped = group.filter((r) => r.outcome === 'skipped').length;
      return `<tr><td>${esc(kind)}</td><td>${esc(model)}</td><td>${esc(name(node))}</td><td>${times.length} / ${group.length - skipped}</td>
        <td>${skipped}</td><td>${percentile(times, 95)} / ${percentile(times, 99)}</td></tr>`;
    }).join('')}</tbody></table>
    <p class="sub">Elapsed percentiles use successful runs in the displayed history only. Below 100 successes P99 is the maximum.</p></div>`;
}

function configure(s, models, dialog, saved) {
  const names = [...new Set(models)];
  const d = dialog(`<form class="fields"><h2>${esc(s.name)} · Performance</h2>
    <label>Anomaly threshold (%)<input type="number" name="deviation" min="0" max="90" value="${s.deviation ?? 0}" required>
      <span class="sub">Use 10–90% for slower generation or higher first-token latency. Zero disables these alerts.</span></label>
    <label>Synthetic check<select name="minutes"><option value="0">Off</option>
      ${[5,15,30,60,360,1440].map((n) => `<option value="${n}">Every ${n} min</option>`).join('')}</select></label>
    <div class="fields" data-check>
      ${s.synthetic && !names.includes(s.synthetic.model) ? '<span class="warn">Unavailable check · ' + esc(s.synthetic.model) + '. Disable it or select another model.</span>' : ''}
      <label>Chat model<select name="model">${options(names)}</select></label>
      <div class="sub">Sends a fixed prompt for up to 16 output tokens. A failed check opens a critical incident. Activity can delay idle unloading.</div>
      <label>Type ${esc(s.name)} to confirm<input name="confirm" autocomplete="off"></label>
    </div>
    ${!s.commands || !names.length ? '<div class="sub">Enable commands and load a chat model before scheduling checks.</div>' : ''}
    <div role="alert" class="bad"></div><div class="acts"><button type="button" class="btn" data-cancel>Cancel</button><button class="btn main">Save performance</button></div>
    </form>`);
  const form = d.querySelector('form'), f = form.elements;
  f.minutes.disabled = !s.synthetic && (!s.commands || !names.length);
  f.minutes.value = s.synthetic?.minutes ?? 0;
  if (s.synthetic) f.model.value = s.synthetic.model;
  f.minutes.onchange = () => {
    d.querySelector('[data-check]').hidden = f.minutes.value === '0';
    f.model.required = f.confirm.required = f.minutes.value !== '0';
  };
  f.minutes.onchange();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = form.querySelector('.main');
    button.disabled = true;
    try {
      const result = await send('PUT', 'api/settings/performance', { node: s.id, url: s.url, confirm: f.confirm.value,
        minutes: Number(f.minutes.value), model: f.model.value, deviation: f.deviation.valueAsNumber });
      d.close();
      saved(result.servers);
    } catch (e) { button.disabled = false; form.querySelector('[role=alert]').textContent = e.message; }
  };
}

export async function performanceView(box, servers, ask, dialog) {
  const container = document.createElement('div');
  box.replaceChildren(container);
  container.innerHTML = `<div class="sh"><h2>Benchmarks</h2><button class="btn" data-refresh>Refresh</button></div>
    <div class="fields card benchmark">
      <div>Compare up to three idle servers using the same counting prompt, temperature 0 and up to 64 output tokens per server.</div>
      <div class="sub">Requires commands and a loaded chat model. Busy servers, high load and maintenance skip the test. Inference uses resources and can reset the idle timer.</div>
      <label>Benchmark model<select name="benchmark"></select></label><div class="pick" data-targets></div>
      <div class="acts"><button class="btn main" data-run disabled>Run benchmark</button><a href="#models">View live percentiles</a></div>
    </div><p role="status" class="said"></p>
    <div class="sh later"><h2>Synthetic checks and anomalies</h2></div>
    <p class="sub">Anomaly alerts compare the latest 5 measured answers with the preceding 20 for each model. Scheduled checks send a short chat request.</p>
    <div class="card scroll"><table><thead><tr><th>Server</th><th>Anomaly threshold</th><th>Check</th><th>Next due</th><th>Actions</th></tr></thead><tbody data-policies></tbody></table></div>
    <div class="sh later"><h2>Test history</h2><select aria-label="Filter results by server"><option value="">All servers</option>${servers.map((s) => `<option value="${s.id}">${esc(s.name)}</option>`).join('')}</select></div>
    <p class="sub">Latest 100 results. First token measures visible text. Effective speed includes prompt and network time. A dash means no measurement.</p>
    <div data-summary></div><div class="card scroll probe-history later"></div>`;
  const $ = (selector) => container.querySelector(selector);
  const model = $('[name=benchmark]'), targets = $('[data-targets]'), run = $('[data-run]'), status = $('[role=status]');
  const filter = $('select[aria-label]');
  let version = 0, running = false;
  const name = (id) => servers.find((s) => s.id === id)?.name ?? id;
  function launch(kind, model, selected) {
    if (running) return;
    if (!selected.length || selected.length > 3) { status.textContent = 'Choose one to three servers.'; return; }
    const benchmark = kind === 'benchmark';
    const action = benchmark ? 'Start benchmark' : 'Start check';
    ask(action + '?', model + ' on ' + selected.map((s) => s.name + ' (' + s.url + ')').join(', ') +
      ' · one request per server, up to ' + (benchmark ? 64 : 16) + ' output tokens each.', action, async () => {
      running = true;
      run.disabled = true;
      status.textContent = 'Waiting for inference…';
      try {
        const { items } = await send('POST', path, { kind, model, targets: selected.map((s) => ({ node: s.id, confirm: s.name, url: s.url })) });
        status.textContent = items.map((i) => name(i.node) + ' · ' + i.outcome + (i.reason ? ' · ' + i.reason : '')).join(' / ');
        filter.value = '';
      } catch (e) { status.textContent = e.message; }
      finally { running = false; void load(); }
    });
  }
  async function load() {
    const current = ++version;
    try {
      const { nodes, items } = await send('GET', path + '?node=' + encodeURIComponent(filter.value));
      if (current !== version || !container.isConnected) return;
      const models = (s) => nodes.find((n) => n.id === s.id)?.models ?? [];
      const names = [...new Set(servers.filter((s) => s.commands).flatMap(models))].sort();
      const last = model.value;
      model.innerHTML = options(names);
      if (names.includes(last)) model.value = last;
      model.disabled = !names.length;
      model.onchange = () => {
        const eligible = servers.filter((s) => s.commands && models(s).includes(model.value));
        targets.innerHTML = eligible.map((s) => `<label><input type="checkbox" value="${s.id}"><span>${esc(s.name)}</span></label>`).join('') ||
          '<span class="sub">No eligible servers. Enable commands and load a chat model.</span>';
        run.disabled = running || !eligible.length;
        run.onclick = () => launch('benchmark', model.value, eligible.filter((s) => targets.querySelector('input[value="' + s.id + '"]').checked));
      };
      model.onchange();
      $('[data-policies]').innerHTML = servers.map((s) => {
        const n = nodes.find((v) => v.id === s.id);
        return `<tr><td>${esc(s.name)}</td><td>${s.deviation ? s.deviation + '%' : 'Off'}</td>
          <td>${s.synthetic ? esc(s.synthetic.model) + ' · ' + s.synthetic.minutes + ' min' : 'Off'}</td>
          <td>${n?.running ? 'Running' : when(n?.next)}</td>
          <td><div class="acts"><button class="btn" data-config="${s.id}" aria-label="Configure ${esc(s.name)}">Configure</button>
          ${s.synthetic ? `<button class="btn" data-test="${s.id}">Check now</button>` : ''}</div></td></tr>`;
      }).join('') || '<tr><td colspan="5">No servers configured.</td></tr>';
      for (const b of container.querySelectorAll('[data-config]')) b.onclick = () => {
        const s = servers.find((s) => s.id === b.dataset.config);
        configure(s, models(s), dialog, (updated) => { servers = updated; status.textContent = 'Performance settings saved'; void load(); });
      };
      for (const b of container.querySelectorAll('[data-test]')) b.onclick = () => {
        const s = servers.find((s) => s.id === b.dataset.test);
        launch('synthetic', s.synthetic.model, [s]);
      };
      $('[data-summary]').innerHTML = summary(items, name);
      $('.probe-history').innerHTML = items.length ? `<table aria-label="Test results"><thead><tr><th>Started</th><th>Test / batch</th><th>Server</th><th>Model</th><th>Outcome</th>
        <th>First token</th><th>Elapsed</th><th>Tokens</th><th>Effective tokens/s</th><th>By</th></tr></thead><tbody>
        ${items.map((r) => `<tr><td>${when(r.t)}</td><td>${esc(r.kind)} · ${esc(r.batch.slice(0, 8))}</td><td>${esc(name(r.node))}</td><td>${esc(r.model)}</td>
        <td class="${r.outcome === 'passed' ? 'ok' : r.outcome === 'failed' ? 'bad' : 'sub'}">${esc(r.outcome)} ${esc(r.reason ?? '')}</td>
        <td>${ms(r.ttft)}</td><td>${ms(r.duration)}</td><td>${r.tokens ?? '—'}</td><td>${r.tokens && r.duration ? (1000 * r.tokens / r.duration).toFixed(1) : '—'}</td><td>${esc(r.who ?? 'Auto')}</td></tr>`).join('')}</tbody></table>` : 'No tests recorded yet.';
    } catch (e) { status.textContent = e.message; }
  }
  filter.onchange = $('[data-refresh]').onclick = () => load();
  await load();
}
