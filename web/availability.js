import { send } from './login.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rate = (v) => v == null ? '—' : v.toFixed(2) + '%';
const duration = (v) => v == null ? '—' : v === 0 ? '0s' : v < 60000 ? Math.ceil(v / 1000) + 's'
  : v < 3600000 ? Math.floor(v / 60000) + 'm' : Math.floor(v / 3600000) + 'h ' + Math.floor(v / 60000) % 60 + 'm';

function exportRows({ since, now, rows }) {
  const csv = [['server','required_model','start_utc','end_utc','uptime_pct','up_ms','down_ms','unknown_ms','maintenance_ms','outages','mttr_ms']];
  for (const n of rows) {
    for (const r of [n, ...n.models]) csv.push([n.name, r.model ?? '', new Date(since).toISOString(),
      new Date(now).toISOString(), r.uptime, r.up, r.down, r.unknown, r.maintenance, r.outages, r.mttr]);
  }
  const cell = (v) => '"' + String(v ?? '').replace(/^(?=\s*[=+@-])/, "'").replaceAll('"','""') + '"';
  const blob = new Blob([csv.map((r) => r.map(cell).join(',')).join('\r\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'availability-' + new Date(now).toISOString().slice(0, 10) + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function calendar(row) {
  return `<div class="days">${row.calendar.map((day) => {
    const date = new Date(day.start).toISOString().slice(0, 10);
    const label = date + ' UTC · ' + rate(day.uptime) + ' uptime · ' + duration(day.down) + ' offline · ' +
      duration(day.maintenance) + ' maintenance · ' + duration(day.unknown) + ' unknown';
    const kind = day.down ? 'down' : day.maintenance ? 'maint' : day.up ? 'up' : '';
    return `<button class="${kind}" title="${label}" aria-label="${label}"></button>`;
  }).join('')}</div>`;
}

export function availabilityView(root, fleet) {
  const periods = [...new Set([1, 7, 30, 90].map((d) => Math.min(d, fleet.historyDays)))];
  root.innerHTML = `<div class="head"><div><h1>Availability</h1><p class="sub">Maintenance and unknown time are excluded from uptime.</p></div>
    <div class="pick">${periods.map((d) => `<label><input type="radio" name="days" value="${d}"${d === Math.min(7, fleet.historyDays) ? ' checked' : ''}><span>${d}d</span></label>`).join('')}</div>
    <button class="btn" disabled>Export CSV</button><button class="btn" data-retry hidden>Refresh</button></div><div role="status" class="sub"></div><div class="availability"></div>`;
  const panel = root.querySelector('.availability'), status = root.querySelector('[role=status]'), download = root.querySelector('button');
  const retry = root.querySelector('[data-retry]');
  retry.onclick = () => load(true);
  let last = 0, version = 0;
  async function load(force = false) {
    if (!force && (Date.now() - last < 60000 || panel.contains(document.activeElement))) return;
    last = Date.now();
    const id = ++version;
    const days = root.querySelector('input:checked').value;
    retry.hidden = true;
    download.disabled = true;
    download.onclick = null;
    if (force) {
      panel.replaceChildren();
      status.textContent = 'Reading availability…';
    }
    try {
      const report = await send('GET', 'api/availability?days=' + days);
      if (id !== version || !panel.isConnected) return;
      const { rows, since, now } = report;
      const sum = (field) => rows.reduce((a, r) => a + r[field], 0);
      const measured = sum('up') + sum('down');
      const eligible = rows.length * (now - since) - sum('maintenance');
      const coverage = eligible > 0 ? 100 * measured / eligible : null;
      const tiny = coverage > 0 && coverage < 0.01;
      download.onclick = () => exportRows(report);
      download.disabled = !rows.length;
      status.textContent = new Date(since).toLocaleString('en-GB') + ' – ' + new Date(now).toLocaleString('en-GB');
      panel.innerHTML = `<div class="card overview num">
        <div class="kpi"><b>${rate(measured ? 100 * sum('up') / measured : null)}</b><span>Fleet uptime</span></div>
        <div class="kpi"><b>${tiny ? '&lt;0.01%' : rate(coverage)}</b><span>Coverage</span></div>
        <div class="kpi"><b>${sum('outages')}</b><span>Outages</span></div>
        <div class="kpi"><b>${duration(sum('down'))}</b><span>Total offline</span></div></div>
        ${tiny ? '<p class="warn">Limited coverage. Uptime reflects only the brief time observed.</p>' : ''}
        <div class="sh later"><h2>Server availability</h2><span class="sub">MTTR averages fully observed outages</span></div>
        <div class="card scroll"><table><thead><tr><th>Server</th><th>Uptime</th><th>Online</th><th>Offline</th><th>Outages</th><th>MTTR</th><th>Maintenance</th><th>Unknown</th></tr></thead>
        <tbody>${rows.map((n) => `<tr class="num"><td><a href="#node-${n.node}">${esc(n.name)}</a></td><td><b>${rate(n.uptime)}</b></td><td>${duration(n.up)}</td><td class="${n.down ? 'bad' : ''}">${duration(n.down)}</td>
          <td>${n.outages}</td><td>${duration(n.mttr)}</td><td>${duration(n.maintenance)}</td><td>${duration(n.unknown)}</td></tr>`).join('')}</tbody></table></div>
        <div class="sh later"><h2>Daily history · UTC</h2><span class="sub"><span class="ok">● Online</span> · <span class="bad">● Outage</span> · <span class="warn">● Maintenance</span> · ○ No data</span></div>
        <div class="card">${rows.map((n) => `<div class="dayrow"><b>${esc(n.name)}</b>${calendar(n)}</div>`).join('')}
        <p class="sub" data-day>Select a day to inspect coverage. The most recent day is on the right.</p></div>
        <div class="sh later"><h2>Required models</h2><span class="sub">Offline servers count as unavailable</span></div>
        <div class="card scroll"><table><thead><tr><th>Server</th><th>Model</th><th>Availability</th><th>Loaded</th><th>Unavailable</th></tr></thead>
        <tbody>${rows.flatMap((n) => n.models.map((m) => `<tr class="num"><td>${esc(n.name)}</td><td>${esc(m.model)}</td><td>${rate(m.uptime)}</td><td>${duration(m.up)}</td><td>${duration(m.down)}</td></tr>`)).join('') || '<tr><td colspan="5" class="sub">No observations of required models yet.</td></tr>'}</tbody></table></div>`;
      for (const b of panel.querySelectorAll('.days button')) b.onfocus = b.onclick = () => {
        panel.querySelector('[data-day]').textContent = b.closest('.dayrow').querySelector('b').textContent + ' · ' + b.title;
      };
    } catch (e) {
      if (id !== version || !panel.isConnected) return;
      panel.replaceChildren();
      status.textContent = e.message;
      retry.hidden = false;
    }
  }
  for (const radio of root.querySelectorAll('input')) radio.onchange = () => load(true);
  void load();
  return () => load();
}
