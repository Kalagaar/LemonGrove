import { send } from './login.js';

const metrics = [
  ['cpu', 'CPU', '%'], ['gpu', 'GPU', '%'], ['npu', 'NPU', '%'], ['gpuMem', 'GPU memory', ' GB'],
  ['ram', 'RAM', ' GB'], ['read', 'Tokens read', ' tokens/s'], ['tps', 'Tokens written', ' tokens/s'], ['requests', 'Requests', ''],
];
const periods = [['1h', '1 hour', 0], ['24h', '24 hours', 1], ['7d', '7 days', 7], ['30d', '30 days', 30]];
const descriptions = { online: 'Back online', offline: 'Offline', loaded: 'Loaded', unloaded: 'Unloaded', 'unloaded-idle': 'Unloaded after inactivity',
  'maintenance-start': 'Maintenance started', 'maintenance-end': 'Maintenance ended' };
const stamp = (t) => new Date(t).toLocaleString('en-GB');
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

function exportCsv(data) {
  const keys = metrics.map(([key]) => key);
  const lines = data.points.map((r) => [new Date(r.t).toISOString(), ...keys.map((key) => r[key])].join(','));
  const csv = ['interval_start_utc,' + keys.join(','), ...lines].join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  link.download = data.node + '-' + new Date(data.now).toISOString().slice(0, 10) + '.csv';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function plot(box, data, [key, label, unit]) {
  const { points, since, now, step } = data;
  const values = points.map((p) => p[key]).filter((v) => v != null);
  if (!values.length) {
    box.innerHTML = '<p class="sub"></p>';
    box.firstChild.textContent = points.length ? label + ' was not reported during this period.' : 'No readings in this period yet.';
    return;
  }
  const format = (v) => number.format(v) + unit;
  const peak = Math.max(...values);
  const top = unit === '%' ? 100 : Math.max(1, peak * 1.05);
  const width = now - since;
  const x = (t) => (t - since) / width * 1000;
  let stroke = '', fill = '', run = [];
  function flush() {
    if (!run.length) return;
    const path = 'M' + run.map(([a, b]) => a.toFixed(2) + ',' + b.toFixed(2)).join(' L');
    stroke += path + (run.length === 1 ? 'h0.7' : '');
    fill += path + ' V200 H' + run[0][0].toFixed(2) + ' Z';
    run = [];
  }
  let previous;
  for (const p of points) {
    if (p[key] == null || p.t - previous > step) flush();
    if (p[key] != null) run.push([x(p.t), 198 - 196 * Math.min(1, Math.max(0, p[key] / top))]);
    previous = p.t;
  }
  flush();
  const interval = step < 60000 ? step / 1000 + ' s' : step / 60000 + ' min';
  const date = (t) => new Date(t).toLocaleString('en-GB', width > 86400000 ? { day: 'numeric', month: 'short' } : { hour: '2-digit', minute: '2-digit' });
  const expected = Math.floor(now / step) - Math.floor(since / step) + 1;
  box.innerHTML = `<div class="trend-head num"><h2>${label}</h2><span>Mean <b>${format(values.reduce((sum, v) => sum + v, 0) / values.length)}</b></span>
    <span>Highest <b>${format(peak)}</b></span><span class="sub">${values.length} of ${expected} intervals · ${interval} averages</span></div>
    <div class="history-chart"><svg viewBox="0 0 1000 200" preserveAspectRatio="none" aria-hidden="true">
    <path d="M0 0H1000 M0 50H1000 M0 100H1000 M0 150H1000 M0 200H1000" class="base" fill="none"/>
    <path class="area" d="${fill}"/><path class="ln" d="${stroke}"/></svg>
    <span class="cur"></span><input type="range" min="0" max="${expected - 1}" aria-label="Inspect ${label} by interval"></div>
    <div class="ax num">${[0, 0.25, 0.5, 0.75, 1].map((v) => '<span>' + date(since + v * width) + '</span>').join('')}</div>
    <output class="trend-readout num"></output>`;
  const input = box.querySelector('input');
  const map = new Map(points.map((p) => [Math.floor(p.t / step), p[key]]));
  function inspect(i) {
    const index = Math.floor(since / step) + i;
    const t = Math.max(since, index * step);
    const v = map.get(index);
    const text = stamp(t) + ' – ' + new Date(Math.min(now, (index + 1) * step)).toLocaleTimeString('en-GB') + ' · ' + (v == null ? 'No data' : format(v));
    box.querySelector('output').textContent = text;
    box.querySelector('.cur').style.left = x(t) / 10 + '%';
    input.setAttribute('aria-valuetext', text);
    input.value = i;
  }
  input.oninput = () => inspect(input.valueAsNumber);
  input.onpointermove = (e) => {
    const { left, width: pixels } = input.getBoundingClientRect();
    const t = since + Math.min(1, Math.max(0, (e.clientX - left) / pixels)) * width;
    inspect(Math.floor(t / step) - Math.floor(since / step));
  };
  inspect(Math.floor(points.findLast((p) => p[key] != null).t / step) - Math.floor(since / step));
}

/** The live stream still updates the other views. This one only needs a periodic reading. */
export function historyView(root, fleet, selected) {
  const ranges = periods.filter(([, , days]) => days <= fleet.historyDays);
  root.innerHTML = `<div class="head"><div><h1>History</h1><p class="sub">Readings and events in local time. Gaps indicate missing data. Retention is ${fleet.historyDays} ${fleet.historyDays === 1 ? 'day' : 'days'}.</p></div></div>`;
  if (!fleet.nodes.length) {
    root.insertAdjacentHTML('beforeend', '<p>No servers to show yet.</p>');
    return () => {};
  }
  const panel = document.createElement('div');
  root.append(panel);
  panel.innerHTML = `<div class="history-tools"><select aria-label="Server"></select>
    <div class="pick" role="group" aria-label="History range">${ranges.map(([k, label]) => `<label><input type="radio" name="range" value="${k}"${k === '24h' ? ' checked' : ''}><span>${label}</span></label>`).join('')}</div>
    <button class="btn" data-export disabled>Export CSV</button></div>
    <div class="card"><div class="history-series" role="group" aria-label="Metric">${metrics.map(([key, label]) => `<button data-key="${key}">${label}</button>`).join('')}</div>
    <div data-plot></div><div class="sub" role="status"></div></div>
    <section><div class="sh"><h2>Server events</h2><span class="sub" data-count></span></div><div class="card history-events"><ul class="log"></ul></div></section>`;
  const server = panel.querySelector('select');
  for (const n of fleet.nodes) server.add(new Option(n.name, n.id, false, n.id === selected));
  const box = panel.querySelector('[data-plot]');
  const status = panel.querySelector('[role=status]');
  const download = panel.querySelector('[data-export]');
  const events = panel.querySelector('.log');
  const count = panel.querySelector('[data-count]');
  const buttons = panel.querySelectorAll('[data-key]');
  let data, last = 0, request = 0, chosen = metrics[0];
  const draw = () => {
    for (const button of buttons) button.setAttribute('aria-pressed', String(button.dataset.key === chosen[0]));
    if (data) plot(box, data, chosen);
  };
  for (const button of buttons) button.onclick = () => {
    chosen = metrics.find(([key]) => key === button.dataset.key);
    draw();
  };
  download.onclick = () => { if (data) exportCsv(data); };
  async function load(reset = false) {
    if (reset) {
      data = null;
      box.replaceChildren();
      events.replaceChildren();
      count.textContent = '';
      download.disabled = true;
      status.textContent = 'Reading history…';
    }
    const mine = ++request;
    last = Date.now();
    const range = panel.querySelector(':checked[type=radio]').value;
    try {
      const result = await send('GET', 'api/trends?' + new URLSearchParams({ node: server.value, range }));
      if (request !== mine || !panel.isConnected) return;
      data = result;
      status.textContent = 'Updated ' + stamp(data.now);
      download.disabled = !data.points.length;
      draw();
      count.textContent = data.moreEvents ? 'Latest 100 events' : '';
      events.replaceChildren();
      for (const ev of data.events) {
        const li = document.createElement('li');
        const time = document.createElement('span');
        time.className = 'sub num';
        time.textContent = stamp(ev.t);
        const what = document.createElement('span');
        what.textContent = (descriptions[ev.kind] ?? ev.kind) + (ev.model ? ' · ' + ev.model : '');
        if (ev.kind === 'offline') what.className = 'bad';
        if (ev.kind === 'online') what.className = 'ok';
        li.append(time, what);
        events.append(li);
      }
      if (!data.events.length) events.innerHTML = '<li class="sub">No events in this period.</li>';
    } catch (e) {
      if (request === mine) status.textContent = 'Could not refresh history. ' + e.message;
    }
  }
  server.onchange = () => {
    history.replaceState(history.state, '', '#history-' + encodeURIComponent(server.value));
    void load(true);
  };
  for (const radio of panel.querySelectorAll('[name=range]')) radio.onchange = () => load(true);
  draw();
  void load(true);
  return () => {
    if (Date.now() - last >= 60000 && !box.contains(document.activeElement) && !box.matches(':hover')) return load();
  };
}
