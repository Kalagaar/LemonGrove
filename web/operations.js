import { send } from './login.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (v) => v == null ? '—' : new Date(v).toLocaleString('en-GB');
const size = (n) => n >= 2 ** 30 ? (n / 2 ** 30).toFixed(1) + ' GiB' : (n / 2 ** 20).toFixed(1) + ' MiB';
const badge = (ok, good, bad) => `<span class="pill ${ok ? 'ok' : 'bad'}">${ok ? good : bad}</span>`;

export function scheduleForm(box, state) {
  function draw({ schedule, lastRun }, message = '') {
    box.innerHTML = `<form class="fields">
      <h3>Automatic backups</h3>
      <div class="schedule-fields">
        <label>Frequency<select name="frequency"><option value="off">Off</option><option value="daily">Daily</option><option value="weekly">Weekly</option></select></label>
        <label>Weekday<select name="weekday">${['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].map((day, i) =>
          `<option value="${i}">${day}</option>`).join('')}</select></label>
        <label>Time (UTC)<input type="time" required name="time"></label>
        <label>Copies to keep<input type="number" min="1" max="30" required name="keep"></label>
      </div>
      <div class="sub">Rotation removes older automatic copies only after a new copy is verified. Manual backups stay separate.</div>
      <div>Next run (local time) · ${when(schedule.next)}${lastRun ? ' · Last run ' + when(lastRun.t) + ' ' + badge(lastRun.ok, 'Verified', 'Failed · retries after 15 min') : ''}</div>
      ${lastRun?.rotationFailed ? '<div class="bad">Some older automatic backups could not be removed.</div>' : ''}
      <div class="acts"><button class="btn main">Save schedule</button><span role="status">${message}</span></div></form>`;
    const form = box.querySelector('form'), f = form.elements;
    for (const k of ['frequency','time','weekday','keep']) f[k].value = schedule[k];
    f.frequency.onchange = () => {
      f.weekday.closest('label').hidden = f.frequency.value !== 'weekly';
      f.time.disabled = f.keep.disabled = f.frequency.value === 'off';
    };
    f.frequency.onchange();
    form.onsubmit = async (e) => {
      e.preventDefault();
      const button = form.querySelector('button');
      button.disabled = true;
      try {
        const saved = await send('PUT', 'api/settings/backups', { frequency: f.frequency.value, time: f.time.value,
          weekday: Number(f.weekday.value), keep: f.keep.valueAsNumber });
        draw(saved, 'Schedule saved');
      } catch (e) { button.disabled = false; form.querySelector('[role=status]').textContent = e.message; }
    };
  }
  draw(state);
}

function healthPanel(h) {
  const { storage, backups } = h;
  const metric = (label, value) => `<div><div class="sub">${label}</div><b class="num">${value}</b></div>`;
  return `<div class="sh"><h2>Console health</h2>${badge(h.ready, 'Ready', 'Unavailable')}</div>
    <div class="card health-grid">
    ${metric('Process uptime', Math.floor(h.uptime / 3600) + 'h ' + Math.floor(h.uptime / 60) % 60 + 'm ' + h.uptime % 60 + 's')}
    ${metric('Database · schema ' + h.schemaVersion, h.database ? (h.memoryOnly ? 'In memory' : 'Readable') : 'Unavailable')}
    ${metric('Database + WAL', storage ? size(storage.bytes) : '—')}
    ${metric('Disk free', storage ? size(storage.free) + ' / ' + size(storage.total) : '—')}
    ${metric('Memory · RSS / heap used', size(h.rss) + ' / ' + size(h.heapUsed))}
    ${metric('Node.js', esc(h.node))}
    ${metric('Last verified backup', when(backups?.lastBackup))}
    ${metric('Next scheduled backup', when(backups?.schedule.next))}
    </div>
    ${backups?.lastRun && !backups.lastRun.ok ? '<p class="bad">Scheduled backup failed. Check free space and permissions.</p>' : ''}
    ${backups?.lastRun?.rotationFailed ? '<p class="bad">Backup verified, but rotation could not remove all expired copies.</p>' : ''}
    <div class="sh later"><h3>Collector readings</h3><span class="sub">Health check failures since each collector started</span></div>
    <div class="card scroll"><table><thead><tr><th>Server</th><th>Last attempt</th><th>Last success</th><th>Failures</th><th>Consecutive</th></tr></thead>
    <tbody>${h.collectors.map((c) => `<tr><td>${esc(c.name)}</td><td>${when(c.lastAttempt)}</td><td>${when(c.lastSuccess)}</td>
      <td>${c.failures}</td><td class="${c.consecutive ? 'bad' : ''}">${c.consecutive}</td></tr>`).join('') || '<tr><td colspan="5">No servers configured.</td></tr>'}</tbody></table></div>`;
}

export function operations(box, channels, ask) {
  box.innerHTML = `<div class="acts"><button class="btn" data-refresh>Refresh</button><span role="status"></span></div>
    <div class="later" data-health></div>
    <div class="sh later"><h2>Delivery history</h2></div>
    <div class="pick issue-tools"><select aria-label="Channel"><option value="">All channels</option>
      ${channels.map((c) => `<option>${esc(c.id)}</option>`).join('')}</select>
      <select aria-label="Outcome"><option value="0">All outcomes</option><option value="1">Failed only</option></select></div>
    <p class="sub">Retry the latest failed test or a pending notification. Current routes and pauses still apply to incidents.</p>
    <div data-log class="card scroll"></div><div class="acts later"><button class="btn" data-newer>Newer</button><button class="btn" data-older>Older</button></div>`;
  const panel = box.querySelector('[data-log]'), status = box.querySelector('[role=status]');
  const [channel, failed] = box.querySelectorAll('select');
  const older = box.querySelector('[data-older]'), newer = box.querySelector('[data-newer]');
  const cursors = [Number.MAX_SAFE_INTEGER];
  let version = 0;
  async function load(message = '') {
    const id = ++version;
    older.disabled = newer.disabled = true;
    status.textContent = message;
    try {
      const params = new URLSearchParams({ channel: channel.value, failed: failed.value, before: cursors.at(-1) });
      const { items, more } = await send('GET', 'api/settings/deliveries?' + params);
      if (id !== version || !panel.isConnected) return;
      older.disabled = !more;
      newer.disabled = cursors.length < 2;
      older.onclick = () => { cursors.push(items.at(-1).id); void load(); };
      panel.innerHTML = items.length ? `<table><thead><tr><th>Time</th><th>Channel</th><th>Event</th><th>Incident</th><th>Attempt</th><th>Result</th><th>Action</th></tr></thead>
        <tbody>${items.map((r) => `<tr><td>${when(r.t)}</td><td>${esc(r.channel)} · ${esc(r.type)}</td><td>${esc(r.event)}</td>
        <td>${r.incident ? '#' + r.incident + ' · ' + esc(r.node) + ' · ' + esc(r.rule) : '—'}</td>
        <td>${r.attempt} · ${esc(r.who ?? 'Auto')}</td><td>${badge(r.ok, 'HTTP ' + r.status, r.status ? 'HTTP ' + r.status : 'Connection error')}</td>
        <td>${r.latestFailure && channels.some((c) => c.id === r.channel && c.type === r.type) ?
          `<button class="btn" data-retry="${r.id}">Retry</button>` : '—'}</td></tr>`).join('')}</tbody></table>` : 'No matching deliveries.';
      for (const b of panel.querySelectorAll('button')) b.onclick = () => {
        const row = items.find((r) => r.id === Number(b.dataset.retry));
        ask('Retry delivery?', 'Send ' + row.event + ' to ' + row.channel + ' again?', 'Send again', async () => {
          b.disabled = true;
          try {
            const result = await send('POST', 'api/settings/deliveries/retry', { id: row.id });
            await load(result.ok ? 'Delivered' : 'Delivery failed');
          } catch (e) { status.textContent = e.message; b.disabled = false; }
        });
      };
    } catch (e) { if (id === version) status.textContent = e.message; }
  }
  older.disabled = newer.disabled = true;
  newer.onclick = () => { cursors.pop(); void load(); };
  channel.onchange = failed.onchange = () => { cursors.length = 1; void load(); };
  const health = box.querySelector('[data-health]');
  const refresh = async () => {
    cursors.length = 1;
    void load();
    try { health.innerHTML = healthPanel(await send('GET', 'api/settings/health')); }
    catch (e) { health.textContent = e.message; }
  };
  box.querySelector('[data-refresh]').onclick = refresh;
  void refresh();
}
