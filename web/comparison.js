const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const rate = (v) => v.toLocaleString('en', { maximumFractionDigits: 1 });
const number = (v, suffix = '') => v == null ? '–' : rate(v) + suffix;
const free = (total, used) => total == null || used == null ? null : Math.max(0, total - used);
const few = (n) => n > 0 && n < 5 ? '<span class="warn">Few samples</span>' : '';
let selected = '';
let picked = false;
let order = 'speed';
const delta = (trend) => trend == null ? '–' : (trend.percent > 0 ? '+' : '') + rate(trend.percent) + '%';
const tails = (p95, p99, digits) => p95 == null ? '–' : p95.toFixed(digits) + ' / ' + p99.toFixed(digits);

/** Keep the two selectors in place while the live queue and memory figures change. */
export function comparison(root) {
  root.innerHTML = `<div class="sh"><h2>Compare servers</h2><span class="sub" data-period></span></div>
    <div class="history-tools"><label>Model <select aria-label="Model"></select></label>
    <label>Order by <select aria-label="Order by"><option value="speed">Highest median speed</option><option value="latency">Lowest time to first token</option>
    <option value="p95">Lowest P95 first token</option><option value="p99">Lowest P99 first token</option>
    <option value="queue">Shortest queue</option><option value="gpu">Most free GPU memory</option><option value="ram">Most free RAM</option></select></label></div>
    <div class="card scroll"><table aria-label="Server performance"><thead><tr>
    <th>Server</th><th>Model now</th><th>Median tokens/s</th><th>Best</th><th>First token</th>
    <th>P95 / P99 tokens/s</th><th>P95 / P99 first token (s)</th><th>Recent change</th><th>Samples</th>
    <th>Queued now</th><th>GPU free</th><th>RAM free</th></tr></thead><tbody></tbody></table>
    <p class="sub" data-note></p></div>`;
  const [model, sort] = root.querySelectorAll('select');
  const body = root.querySelector('tbody');
  const note = root.querySelector('[data-note]');
  const period = root.querySelector('[data-period]');
  sort.value = order;
  let previous = '';
  let render;
  model.onchange = () => { selected = model.value; picked = true; render(); };
  sort.onchange = () => { order = sort.value; render(); };

  return (fleet, catalog, speeds) => {
    const ids = new Set(fleet.nodes.map((n) => n.id));
    const measured = speeds.filter((s) => ids.has(s.node));
    const names = [...new Set([...catalog.map((m) => m.name), ...measured.map((s) => s.model),
      ...fleet.nodes.flatMap((n) => [...n.requiredModels, ...n.models.map((m) => m.name)])])].sort();
    if (!names.includes(selected)) picked = false;
    if (!picked) {
      const counts = new Map();
      for (const s of measured) counts.set(s.model, (counts.get(s.model) ?? 0) + 1);
      selected = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? names[0] ?? '';
    }
    const signature = JSON.stringify([names, selected]);
    if (signature !== previous) {
      previous = signature;
      model.replaceChildren(...names.map((name) => new Option(name, name, false, name === selected)));
      model.disabled = sort.disabled = !names.length;
    }
    period.textContent = 'Measured answers · last ' + fleet.historyDays + (fleet.historyDays === 1 ? ' day' : ' days');
    render = () => {
      if (!selected) {
        body.innerHTML = '<tr><td colspan="12" class="sub">No model to compare yet.</td></tr>';
        note.textContent = '';
        return;
      }
      const disk = catalog.find((m) => m.name === selected)?.nodes ?? [];
      const results = new Map(measured.filter((s) => s.model === selected).map((s) => [s.node, s]));
      const rows = fleet.nodes.map((n) => {
        const loaded = n.models.find((m) => m.name === selected);
        const s = results.get(n.id);
        const live = n.online && !n.error;
        const state = !n.online ? 'Offline' : !live ? 'Unknown' : loaded ? 'Loaded' : disk.includes(n.id) ? 'On disk' : 'Not listed';
        return { n, s, state, speed: s?.typical, latency: s?.ttft, p95: s?.ttftP95, p99: s?.ttftP99, queue: live ? loaded?.waiting : null,
          gpu: live ? free(n.gpuMemTotal, n.meters.gpuMem) : null, ram: live ? free(n.ramTotal, n.meters.ram) : null };
      });
      const direction = ['latency','p95','p99','queue'].includes(order) ? 1 : -1;
      rows.sort((a, b) => {
        const x = a[order], y = b[order];
        if (x == null || y == null) return Number(x == null) - Number(y == null);
        return (x - y) * direction;
      });
      const max = Math.max(1, ...rows.map((r) => r.speed ?? 0));
      body.innerHTML = rows.map(({ n, s, state, speed, latency, queue, gpu, ram }) => {
        const required = n.requiredModels.includes(selected);
        const missing = required && !n.maintenanceUntil && (state === 'On disk' || state === 'Not listed');
        return `<tr class="num"><td><a href="#node-${n.id}">${esc(n.name)}</a>
          ${n.maintenanceUntil ? '<div class="sub">Maintenance</div>' : ''}
          ${s ? `<div class="sub">Last sample ${new Date(s.last).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</div>` : ''}</td>
          <td><span class="${state === 'Loaded' ? 'ok' : missing ? 'warn' : 'sub'}">${state}</span>
          ${required ? `<div class="${missing ? 'warn' : 'sub'}">${missing ? '▲ Required' : 'Required'}</div>` : ''}</td>
          <td>${s ? `<b>${rate(speed)}</b><span class="gauge"><i style="width:${100 * speed / max}%"></i></span>` : '–'}</td>
          <td>${number(s?.best)}</td><td>${latency == null ? '–' : `${latency.toFixed(3)} s<div class="sub">${s.ttftAnswers} measured</div>`}</td>
          <td>${tails(s?.tpsP95, s?.tpsP99, 1)}</td><td>${tails(s?.ttftP95, s?.ttftP99, 3)}</td>
          <td>Speed ${delta(s?.trend?.speed)}<div class="sub">First token ${delta(s?.trend?.latency)}</div></td>
          <td>${s ? s.answers + '<br>' + few(s.answers) : '–'}</td>
          <td>${number(queue)}</td><td>${number(gpu, ' GB')}${gpu != null && n.specs?.sharedMemory ? '<div class="sub">Shared</div>' : ''}</td>
          <td>${number(ram, ' GB')}</td></tr>`;
      }).join('');
      note.textContent = (results.size < 2 ? 'Fewer than two servers have measured speeds for this model. ' : '') +
        'Speed and first token are medians from answers of at least 16 tokens. Fewer than five samples are flagged. ' +
        'P95 and P99 are upper percentiles. With fewer than 100 samples P99 is the maximum. ' +
        'Recent change compares the last 5 answers with the previous 20. Workloads may differ. A dash means no measurement.';
    };
    render();
  };
}
