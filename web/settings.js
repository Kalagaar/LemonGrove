import { planningView } from './planning.js';
import { machinesView } from './machines.js';
import { backendView } from './backends.js';
import { managementView } from './management.js';
import { channelList, editChannel } from './channels.js';
import { operations } from './operations.js';
import { performanceView } from './performance.js';
import { icon } from './icons.js';
import { send } from './login.js';
import { backupPanel, editPolicy, policyList } from './monitoring.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const SECTIONS = [['servers', 'Servers', 'bare-metal'], ['machines', 'Machines', 'system'], ['management', 'Management', 'gpu'], ['storage', 'Storage', 'disk'], ['profiles', 'Profiles', 'ram'], ['backends', 'Backends', 'engine'], ['maintenance', 'Maintenance', 'maintenance'], ['alerts', 'Alerts', 'alert'], ['performance', 'Performance', 'tps'], ['operations', 'Operations', 'cpu'], ['console', 'Console', 'engine'], ['users', 'Users', 'users'], ['account', 'Account', 'user']];
const ROLES = [['admin', 'Administrator', 'production', 'Changes the settings and the users, gives commands to the servers'], ['viewer', 'Viewer', 'viewer', 'Looks at everything, changes nothing']];
const MACHINES = [['', 'Not set', 'unknown'], ['bare-metal', 'Bare metal', 'bare-metal'], ['vm', 'VM', 'vm'], ['lxc', 'LXC', 'lxc'], ['container', 'Container', 'container']];
const ALERTS = [['offline', 'Does not answer', 'The server does not answer'], ['unpinned', 'Not pinned', 'A loaded model is not pinned, so it unloads after a pause'], ['empty', 'Nothing loaded', 'No model is loaded, so the next request waits'], ['outdated', 'Older Lemonade', 'Another server has a newer Lemonade'], ['disk', 'Disk filling up', 'Less than 10% of the model disk is free']];

let data = null;
let section = 'servers';
let me = null;
let people = null;
let sessions = [];

let timer;
function say(text, bad = false) {
  const el = $('#said');
  if (!el) return;
  el.textContent = text;
  el.className = bad ? 'bad' : 'ok';
  clearTimeout(timer);
  if (!bad) timer = setTimeout(() => { el.textContent = ''; }, 4000);
}
/** Saves, then shows what the console really holds now, also when it refused. */
async function save(method, path, body, done = 'Saved') {
  try {
    data = await send(method, path, body);
    draw();
    say(done);
    return true;
  } catch (e) {
    draw();
    say(e.message, true);
    return false;
  }
}

function serversSection(fleet) {
  const live = (id) => fleet().nodes.find((n) => n.id === id);
  const rows = data.servers.map((s, i) => {
    const n = live(s.id);
    return `<li data-id="${s.id}">${icon(s.machine ?? 'unknown', (MACHINES.find(([k]) => k === (s.machine ?? '')) ?? MACHINES[0])[1])}
      <div class="who"><b>${esc(s.name)}</b><span class="sub">${esc(s.url)}</span>${s.requiredModels?.length ? `<span class="sub">Required: ${esc(s.requiredModels.join(', '))}</span>` : ''}</div>
      <div class="sub tags">${s.production ? `<span>${icon('production', 'Production')} ${esc(s.production)}</span>` : ''}${s.key === 'none' ? '' : `<span>${icon('key', 'API key')} ${s.key === 'saved' ? 'key saved' : 'key from the environment'}</span>`}${s.backendCommands ? '<span>backend management on</span>' : ''}${s.commands ? `<span>${icon('play', 'Commands')} commands on</span>` : ''}</div>
      <span class="pill ${n?.online ? 'ok' : 'off'}" data-live>${n?.online ? '● Online' : '○ Offline'}</span>
      <div class="acts"><button class="btn sq" data-up aria-label="Move ${esc(s.name)} up" title="Move up"${i ? '' : ' disabled'}>${icon('up')}</button><button class="btn sq" data-down aria-label="Move ${esc(s.name)} down" title="Move down"${i < data.servers.length - 1 ? '' : ' disabled'}>${icon('down')}</button><button class="btn" data-edit>Edit</button><button class="btn" data-remove>Remove</button></div></li>`;
  }).join('');
  return `<div class="sh"><h2>Servers</h2><button class="btn main" id="add">Add a server</button></div>
    <div class="card">${rows ? `<ol class="servers">${rows}</ol>` : '<p class="sub">No server yet. Add the first one: its address is enough.</p>'}</div>`;
}
const alertsSection = () => `<div class="sh"><h2>Alerts</h2><span class="sub">What puts a warning at the top of the Fleet page</span></div>
  <div class="card scroll"><table class="checks"><thead><tr><th>Server</th>${ALERTS.map(([, short, long]) => `<th title="${long}">${short}</th>`).join('')}</tr></thead><tbody>${data.servers.map((s) => `<tr data-id="${s.id}"><td>${esc(s.name)}</td>${ALERTS.map(([k, , long]) => `<td><input type="checkbox" data-alert="${k}" aria-label="${esc(s.name)}: ${long}"${s.alerts.includes(k) ? ' checked' : ''}></td>`).join('')}</tr>`).join('') || '<tr><td class="sub">No server yet.</td></tr>'}</tbody></table></div>
  <ul class="sub notes">${ALERTS.map(([, short, long]) => `<li><b>${short}:</b> ${long[0].toLowerCase()}${long.slice(1)}.</li>`).join('')}</ul>
  <div class="sh later"><h2>Required models</h2><span class="sub">Alert when a named model is missing from memory, even if other models are loaded.</span></div>
  <div class="card"><ul class="log">${data.servers.map((s) => `<li data-id="${s.id}"><span><button class="btn" data-edit aria-label="Edit required models for ${esc(s.name)}">${esc(s.name)}</button></span><span>${s.requiredModels?.length ? esc(s.requiredModels.join(', ')) : '<span class="sub">None required</span>'}</span></li>`).join('') || '<li>No servers yet.</li>'}</ul></div>
  ${policyList(data.servers)}
  ${notificationPanel(data.notifications)}${channelList(data.notifications)}`;

function notificationPanel({ configured, enabled, muteUntil, last }) {
  const muted = enabled && muteUntil > Date.now();
  const status = !configured ? 'Not configured' : !enabled ? 'Off' : muted ? 'Paused until ' + new Date(muteUntil).toLocaleString('en-GB') : 'On';
  return `<div class="sh later"><h2>Notification channels</h2><span class="pill ${configured && enabled && !muted ? 'ok' : 'off'}">${status}</span></div>
    <div class="card fields"><div>Send the alerts selected above when they start and when they clear, even with no browser open.
    <div class="sub">Includes server and model names. Pausing delivery keeps the dashboard warnings visible.</div></div>
    ${!configured ? '<div>Set <code>LEMON_GROVE_CHANNELS</code> or <code>LEMON_GROVE_WEBHOOK</code> on the host and restart.</div>' : ''}
    ${last ? `<div class="${last.ok ? 'ok' : 'bad'}">Last delivery ${last.ok ? 'succeeded' : 'failed'} · ${last.status ? 'HTTP ' + last.status : 'connection error'} · ${new Date(last.t).toLocaleString('en-GB')}</div>` : ''}
    <div class="pick">
    ${configured && enabled && !muted ? '<select aria-label="Pause duration" id="mute"><option value="30">30 minutes</option><option value="60" selected>1 hour</option><option value="240">4 hours</option></select><button class="btn" data-notify="pause">Pause delivery</button>' : ''}
    ${configured && (!enabled || muted) ? `<button class="btn main" data-notify="on">${muted ? 'Resume' : 'Enable'} notifications</button>` : ''}
    ${enabled ? '<button class="btn" data-notify="off">Turn off</button>' : ''}
    ${configured ? '<button class="btn" data-notify="refresh">Refresh status</button>' : ''}</div></div>`;
}
const consoleSection = () => `<div class="sh"><h2>Console</h2></div>
  <form class="card fields" id="console"><label>Seconds between readings<input name="pollSeconds" type="number" min="1" max="60" step="1" required value="${data.pollSeconds}"><span class="sub">Each reading asks a server a few questions. Two seconds make the meters move smoothly.</span></label>
  <label>Days of history<input name="historyDays" type="number" min="1" max="365" step="1" required value="${data.historyDays}"><span class="sub">Requests, speeds and events older than this are deleted.</span></label><div><button class="btn main">Save</button></div></form>
  <div class="sh later"><h2>Backup and restore</h2></div><div class="card fields" id="backups">Reading backups…</div>
  <div class="sh later"><h2>Latest changes</h2></div><div class="card">${data.changes.length ? `<ul class="log">${data.changes.map((c) => `<li><span class="sub num">${new Date(c.t).toLocaleString('en-GB')}</span><span>${esc(c.what)}${c.who ? ` <span class="sub">by ${esc(c.who)}</span>` : ''}</span></li>`).join('')}</ul>` : '<p class="sub">None yet.</p>'}</div>`;

const when = (t) => new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
/** "Firefox on Windows": enough to recognise one's own device. */
function device(agent) {
  const find = (list) => list.find(([re]) => re.test(agent))?.[1];
  const app = find([[/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']]);
  const os = find([[/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS X/, 'macOS'], [/Linux/, 'Linux']]);
  return app ? `${app}${os ? ` on ${os}` : ''}` : 'Another program';
}
const usersSection = () => `<div class="sh"><h2>Users</h2><button class="btn main" id="adduser">Add a user</button></div>
  <div class="card"><ol class="servers users">${people.users.map((u) => {
    const [, label, ic] = ROLES.find(([k]) => k === u.role);
    const self = u.name === me.name;
    return `<li data-id="${u.id}">${icon(ic, label)}<div class="who"><b>${esc(u.name)}${self ? ' <small class="sub">(you)</small>' : ''}</b><span class="sub">${label}</span></div>
      <div class="sub tags"><span>${u.seen ? `Last seen ${when(u.seen)}` : 'Not logged in'}</span>${u.mustChange ? '<span>Must choose a password</span>' : ''}</div>
      <div class="acts">${self ? '<a class="btn" href="#settings-account">Account</a>' : '<button class="btn" data-edituser>Edit</button><button class="btn" data-removeuser>Remove</button>'}</div></li>`;
  }).join('')}</ol></div>
  <div class="sh later"><h2>Without logging in</h2></div>
  <div class="card"><label class="line"><input type="checkbox" id="openview"${people.openView ? ' checked' : ''}> Let anyone who reaches this page look at the servers</label><p class="sub">They see what a viewer sees. Changing anything always needs an administrator.</p></div>`;
const accountSection = () => `<div class="sh"><h2>${esc(me.name)} <span class="sub">${ROLES.find(([k]) => k === me.role)[1]}</span></h2><button class="btn" id="logout">Log out</button></div>
  <form class="card fields" id="password"><h3>Change your password</h3><input name="name" autocomplete="username" value="${esc(me.name)}" hidden>
  <label>Current password<input name="current" type="password" required maxlength="200" autocomplete="current-password"></label>
  <label>New password<input name="password" type="password" required minlength="10" maxlength="200" autocomplete="new-password"><span class="sub">At least 10 characters. Your other devices are logged out.</span></label>
  <label>Repeat it<input name="again" type="password" required maxlength="200" autocomplete="new-password"></label><div><button class="btn main">Change password</button></div></form>
  <div class="sh later"><h2>Where you are logged in</h2>${sessions.length > 1 ? '<button class="btn" id="others">Log out the others</button>' : ''}</div>
  <div class="card"><ul class="log">${sessions.map((s) => `<li><span>${esc(device(s.agent))}${s.current ? ' <b class="ok">this one</b>' : ''}</span><span class="sub">${esc(s.address.replace(/^::ffff:/, ''))}, since ${when(s.created)}, last seen ${when(s.seen)}</span></li>`).join('')}</ul></div>`;

/** Like `save`, for the lists that are not the settings. */
async function act(work, done) {
  try { await work(); draw(); say(done); } catch (e) { draw(); say(e.message, true); }
}
function drawUsers(box) {
  const user = (el) => people.users.find((u) => u.id === el.closest('[data-id]').dataset.id);
  $('#adduser').onclick = () => editUser(null);
  for (const b of box.querySelectorAll('[data-edituser]')) b.onclick = () => editUser(user(b));
  for (const b of box.querySelectorAll('[data-removeuser]')) b.onclick = () => {
    const u = user(b);
    ask(`Remove ${u.name}?`, 'They are logged out at once and cannot come back in.', 'Remove', () => act(async () => { people = await send('DELETE', `api/users/${u.id}`); }, `${u.name} removed`));
  };
  $('#openview').onchange = (e) => { const openView = e.target.checked; void act(async () => { people = await send('PUT', 'api/access', { openView }); }, 'Saved'); };
}
function drawAccount() {
  $('#logout').onclick = () => act(async () => { await send('POST', 'api/logout'); location.hash = ''; location.reload(); }, '');
  const others = $('#others');
  if (others) others.onclick = () => act(async () => { sessions = await send('DELETE', 'api/account/sessions'); }, 'The others are logged out');
  const form = $('#password');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const { current, password, again } = Object.fromEntries(new FormData(form));
    if (password !== again) { say('The two passwords are different', true); return; }
    try {
      await send('PUT', 'api/account/password', { current, password });
      sessions = await send('GET', 'api/account');
      draw();
      say('Password changed');
    } catch (err) { say(err.message, true); }
  };
}
function editUser(u) {
  const d = dialog(`<form class="fields" autocomplete="off"><h2>${u ? `Edit ${esc(u.name)}` : 'Add a user'}</h2>
    ${u ? '' : '<label>Name<input name="name" required maxlength="40" autocomplete="off" autocapitalize="none" spellcheck="false"></label>'}
    <fieldset><legend>What they can do</legend><div class="pick tall">${ROLES.map(([k, label, ic, long]) => `<label><input type="radio" name="role" value="${k}"${(u?.role ?? 'viewer') === k ? ' checked' : ''}><span>${icon(ic)}<span><b>${label}</b><small class="sub">${long}</small></span></span></label>`).join('')}</div></fieldset>
    <label>${u ? 'New password' : 'First password'}<span class="with"><input name="password" ${u ? 'placeholder="Leave empty to keep theirs"' : 'required'} minlength="10" maxlength="200" autocomplete="off" autocapitalize="none" spellcheck="false"><button class="btn" type="button" data-make>Generate</button></span><span class="sub">Tell it to them yourself: they must replace it at the next login.</span></label>
    <p class="said bad" role="alert"></p>
    <div class="acts"><span class="gap"></span><button class="btn" type="button" data-cancel>Cancel</button><button class="btn main">Save</button></div></form>`);
  const form = $('form', d);
  $('[data-make]', d).onclick = () => {
    const letters = 'abcdefghjkmnpqrstuvwxyz23456789-'; // 32, so that every byte falls evenly
    form.elements.password.value = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => letters[b % 32]).join('');
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    try { people = await send(u ? 'PUT' : 'POST', `api/users${u ? `/${u.id}` : ''}`, Object.fromEntries(new FormData(form))); } catch (err) { $('.said', d).textContent = `▲ ${err.message}`; return; }
    d.close();
    draw();
    say('Saved');
  };
}

const maintenancePath = 'api/settings/maintenance';
const localTime = (date) => new Date(+date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

function drawMaintenance(box) {
  // Use the time of this response even if live updates are paused.
  const now = data.asOf;
  let next = Infinity;
  const rows = data.servers.map((s) => {
    let until = 0;
    const windows = s.maintenance.map((w) => {
      const end = w.start + w.minutes * 60000;
      const active = w.start <= now && end > now;
      if (active) until = Math.max(until, end);
      next = Math.min(next, w.start > now ? w.start : end);
      const date = (t) => new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: w.zone });
      const repeat = { once: 'Once', daily: 'Daily', weekly: 'Weekly' }[w.repeat];
      return `<div class="window"><div><b>${repeat}</b> · ${date(w.start)} – ${date(end)} (${esc(w.zone)})
        ${w.note ? `<div class="sub">${esc(w.note)}</div>` : ''}</div>
        <button class="btn" data-cancel-window="${w.id}">${w.repeat === 'once' ? 'Cancel window' : 'Cancel series'}</button></div>`;
    }).join('');
    return `<li data-id="${s.id}"><div class="window"><div><b>${esc(s.name)}</b>
      <div class="${until ? 'warn' : 'sub'}">${until ? 'Active until ' + when(until) + ' (local)' : windows ? 'Scheduled' : 'No windows scheduled'}</div></div>
      <div class="acts">${until ? '<button class="btn" data-end>End now</button>' : '<button class="btn" data-start>Start now</button>'}
        <button class="btn" data-schedule>${icon('maintenance')} Schedule</button></div></div>${windows}</li>`;
  }).join('');
  box.innerHTML = `<div class="sh"><h2>Maintenance</h2><button class="btn" data-refresh>Refresh</button></div>
    <p class="sub">Pause warnings and webhook notifications for one server. Readings and history continue. Alerts resume after a fresh reading.</p>
    <ul class="card windows" data-next="${next}">${rows || '<li>No servers yet.</li>'}</ul>`;
  $('[data-refresh]', box).onclick = () => save('GET', 'api/settings', undefined, 'Schedule updated');
  for (const row of box.querySelectorAll('[data-id]')) {
    const s = data.servers.find((item) => item.id === row.dataset.id);
    $('[data-schedule]', row).onclick = () => maintenanceDialog(s, true);
    const start = $('[data-start]', row);
    if (start) start.onclick = () => maintenanceDialog(s, false);
    else $('[data-end]', row).onclick = () => ask(`End maintenance on ${s.name}?`,
      'End all active windows now. Future windows and repeats stay scheduled.', 'End now',
      () => save('POST', maintenancePath, { node: s.id, action: 'end' }, 'Maintenance ended'));
    for (const b of row.querySelectorAll('[data-cancel-window]')) b.onclick = () => {
      const id = b.dataset.cancelWindow;
      const w = s.maintenance.find((item) => item.id === id);
      ask(`${b.textContent} on ${s.name}?`, `Starts ${when(w.start)} (local). This removes the window and all of its repeats.`,
        b.textContent, () => save('POST', maintenancePath, { node: s.id, action: 'remove', id }, 'Schedule updated'));
    };
  }
}

function maintenanceDialog(s, scheduled) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const action = scheduled ? 'Schedule' : 'Start now';
  const d = dialog(`<form class="fields"><h2>${esc(s.name)} · Maintenance</h2>
    ${scheduled ? `<label>Starts (${esc(zone)})<input type="datetime-local" name="start" required value="${localTime(new Date(Date.now() + 3600000))}"></label>
    <label>Repeat<select name="repeat"><option value="once">Once</option><option value="daily">Every day</option><option value="weekly">Every week</option></select></label>` : ''}
    <label>Duration in minutes<input type="number" name="minutes" min="1" max="10080" required value="60"></label>
    <div class="sub" data-preview></div>
    <label>Note for administrators (optional)<input name="note" maxlength="120" placeholder="e.g. GPU driver update"></label>
    <div class="said bad" role="alert"></div>
    <div class="acts"><span class="gap"></span><button type="button" class="btn" data-cancel>Cancel</button><button class="btn main">${action}</button></div></form>`);
  const form = $('form', d);
  const fields = form.elements;
  function preview() {
    const start = scheduled ? new Date(fields.start.value) : new Date();
    const max = { once: 10080, daily: 1380, weekly: 10020 }[fields.repeat?.value ?? 'once'];
    fields.minutes.max = max;
    const valid = Number.isFinite(+start) && (!scheduled || localTime(start) === fields.start.value);
    if (scheduled) fields.start.setCustomValidity(valid ? '' : 'Choose a valid local time.');
    $('[data-preview]', d).textContent = valid && fields.minutes.validity.valid
      ? 'Ends ' + when(+start + fields.minutes.valueAsNumber * 60000) + ' (' + zone + ')' : '';
  }
  form.oninput = preview;
  preview();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const button = $('.main', form);
    button.disabled = true;
    const input = { node: s.id, zone, minutes: fields.minutes.valueAsNumber, note: fields.note.value, action: scheduled ? 'schedule' : 'start' };
    if (scheduled) Object.assign(input, { start: +new Date(fields.start.value), repeat: fields.repeat.value });
    try { data = await send('POST', maintenancePath, input); }
    catch (err) { $('.said', d).textContent = err.message; button.disabled = false; return; }
    d.close();
    draw();
    say(scheduled ? 'Maintenance scheduled' : 'Maintenance started');
  };
}

let fleetNow = () => ({ nodes: [] });
function draw() {
  const box = $('#section');
  if (!box) return;
  if (section === 'users') { box.innerHTML = usersSection(); drawUsers(box); return; }
  if (section === 'storage' || section === 'profiles') { void planningView(box, section); return; }
  if (section === 'machines') { void machinesView(box, dialog); return; }
  if (section === 'maintenance') { drawMaintenance(box); return; }
  if (section === 'operations') { operations(box, data.notifications.channels, ask); return; }
  if (section === 'backends') { void backendView(box, ask, dialog, location.hash.startsWith('#backends-') ? location.hash.slice(10) : ''); return; }
  if (section === 'management') { void managementView(box, ask, dialog); return; }
  if (section === 'performance') { void performanceView(box, data.servers, ask, dialog); return; }
  if (section === 'account') { box.innerHTML = accountSection(); drawAccount(); return; }
  box.innerHTML = section === 'alerts' ? alertsSection() : section === 'console' ? consoleSection() : serversSection(fleetNow);
  const server = (el) => data.servers.find((s) => s.id === el.closest('[data-id]').dataset.id);
  for (const b of box.querySelectorAll('[data-edit]')) b.onclick = () => edit(server(b));
  for (const b of box.querySelectorAll('[data-remove]')) b.onclick = () => {
    const s = server(b);
    ask(`Remove ${s.name}?`, 'The console stops reading it. Its Lemonade is not touched, and its history stays until it expires.', 'Remove', () => save('DELETE', `api/settings/servers/${s.id}`, undefined, `${s.name} removed`));
  };
  for (const [sel, step] of [['[data-up]', -1], ['[data-down]', 1]]) for (const b of box.querySelectorAll(sel)) b.onclick = async () => {
    const ids = data.servers.map((s) => s.id);
    const id = server(b).id;
    const i = ids.indexOf(id);
    [ids[i], ids[i + step]] = [ids[i + step], ids[i]];
    await save('PUT', 'api/settings/order', { ids });
    const again = $(`[data-id="${id}"] ${sel}`);
    (again?.disabled ? $(`[data-id="${id}"] [data-edit]`) : again)?.focus();
  };
  const add = $('#add');
  if (add) add.onclick = () => edit(null);
  for (const c of box.querySelectorAll('[data-alert]')) c.onchange = async () => {
    const s = server(c);
    const alerts = [...box.querySelectorAll(`tr[data-id="${s.id}"] [data-alert]`)].filter((x) => x.checked).map((x) => x.dataset.alert);
    await save('PUT', `api/settings/servers/${s.id}`, { ...s, alerts });
    $(`tr[data-id="${s.id}"] [data-alert="${c.dataset.alert}"]`)?.focus();
  };
  const form = $('#console');
  if (form) void backupPanel($('#backups'), ask);
  for (const b of box.querySelectorAll('[data-policy]')) b.onclick = () => editPolicy(server(b), dialog, (result) => {
    data = result;
    draw();
    say('Monitoring saved');
  });
  for (const b of box.querySelectorAll('[data-route]')) b.onclick = () => {
    editChannel(data.notifications.channels.find((c) => c.id === b.dataset.route), data.servers, dialog, (result) => {
      data = result; draw(); say('Routing saved');
    });
  };
  for (const b of box.querySelectorAll('[data-test-channel]')) b.onclick = () => {
    b.disabled = true;
    void save('POST', 'api/settings/notifications/test', { id: b.dataset.testChannel }, 'Test delivered to ' + b.dataset.testChannel);
  };
  for (const b of box.querySelectorAll('[data-notify]')) b.onclick = async () => {
    const mode = b.dataset.notify;
    for (const other of box.querySelectorAll('[data-notify]')) other.disabled = true;
    if (mode === 'refresh') await save('GET', 'api/settings', undefined, 'Status updated');
    else await save('PUT', 'api/settings/notifications', { enabled: mode !== 'off', muteMinutes: mode === 'pause' ? Number($('#mute').value) : 0 });
  };
  if (form) form.onsubmit = (e) => {
    e.preventDefault();
    const now = { pollSeconds: form.pollSeconds.valueAsNumber, historyDays: form.historyDays.valueAsNumber };
    const go = () => save('PUT', 'api/settings/console', now);
    if (now.historyDays < data.historyDays) ask('Delete older history?', `Everything older than ${now.historyDays} day${now.historyDays === 1 ? '' : 's'} is deleted within a minute and cannot be recovered.`, 'Delete and save', go);
    else void go();
  };
}

export function dialog(html) {
  const d = document.createElement('dialog');
  d.innerHTML = html;
  d.onclose = () => d.remove();
  document.body.append(d);
  for (const b of d.querySelectorAll('[data-cancel]')) b.onclick = () => d.close();
  d.showModal();
  return d;
}
function ask(title, text, yes, then) {
  const d = dialog(`<h2>${esc(title)}</h2><p>${esc(text)}</p><div class="acts"><button class="btn" data-cancel autofocus>Cancel</button><button class="btn danger" data-yes>${esc(yes)}</button></div>`);
  $('[data-yes]', d).onclick = () => { d.close(); void then(); };
}
function edit(s) {
  const d = dialog(`<form class="fields" autocomplete="off"><h2>${s ? `Edit ${esc(s.name)}` : 'Add a server'}</h2>
    <label>Name<input name="name" required maxlength="60" value="${esc(s?.name ?? '')}"></label>
    <label>Address<input name="url" required maxlength="300" placeholder="192.0.2.10" value="${esc(s?.url ?? '')}"><span class="sub">The IP address is enough when Lemonade uses its own port, 13305.</span></label>
    <fieldset><legend>Machine</legend><div class="pick">${MACHINES.map(([k, label, ic]) => `<label><input type="radio" name="machine" value="${k}"${(s?.machine ?? '') === k ? ' checked' : ''}><span>${icon(ic)}${label}</span></label>`).join('')}</div></fieldset>
    <div class="schedule-fields"><label>Group<input name="group" maxlength="40" value="${esc(s?.group ?? '')}"></label>
      <label>Tags<input name="tags" placeholder="Comma-separated" value="${esc((s?.tags ?? []).join(', '))}"></label></div>
    <label>Used in production by<input name="production" maxlength="80" placeholder="Leave empty if nothing depends on it" value="${esc(s?.production ?? '')}"></label>
    <div class="fields tight">
      <label>Required models<textarea name="requiredModels" rows="3" spellcheck="false" placeholder="One exact model name per line">${esc((s?.requiredModels ?? []).join('\n'))}</textarea></label>
      <span class="sub">One name per line, case-sensitive. Set up optional recovery under Alerts. Changing the list, address, key or production setting turns recovery off.</span>
      <select aria-label="Add a required model" data-suggest hidden><option value="">Add from this server…</option></select>
    </div>
    <div class="fields tight"><label class="line"><input type="checkbox" name="commands"${s?.commands ? ' checked' : ''}> Let administrators load, unload and pin models from here</label><span class="sub">Required for loading models and running benchmarks.</span></div>
    <div class="fields tight"><label class="line"><input type="checkbox" name="backendCommands"${s?.backendCommands ? ' checked' : ''}> Allow backend installation, updates and removal</label>
      <span class="sub">Administrator access only. Changing name, address, key or production use resets this permission.</span></div>
    <label>Model volume ID<input name="modelVolume" maxlength="48" placeholder="Same ID on nodes sharing the download directory" value="${esc(s?.modelVolume ?? '')}"></label>
    <label class="line"><input type="checkbox" name="modelDownloads"${s?.modelDownloads ? ' checked' : ''}> Allow model downloads and job controls</label>
    <label class="line"><input type="checkbox" name="modelPlacement"${s?.modelPlacement ? ' checked' : ''}> Allow verified placement on configured storage routes</label>
    <label>API key<input name="apiKey" type="password" maxlength="500" autocomplete="new-password" placeholder="${s && s.key !== 'none' ? 'Saved. Leave empty to keep it' : 'Only if the server asks for one'}">${s && s.key !== 'none' ? '<span class="sub">With a new address the key must be written again.</span>' : ''}</label>
    ${s && s.key !== 'none' ? '<label class="line"><input type="checkbox" name="removeKey"> Remove the saved key</label>' : ''}
    <p class="said" role="status"></p>
    <div class="acts"><button class="btn" type="button" data-test>Test</button><span class="gap"></span><button class="btn" type="button" data-cancel>Cancel</button><button class="btn main">Save</button></div></form>`);
  const form = $('form', d);
  const said = $('.said', d);
  const tell = (text, cls) => { said.textContent = text; said.className = `said ${cls}`; };
  const field = form.elements.requiredModels;
  const required = () => [...new Set(field.value.split('\n').map((name) => name.trim()).filter(Boolean))];
  if (s) {
    const select = $('[data-suggest]', d);
    const names = new Set(s.choices ?? []);
    for (const name of names) select.add(new Option(name, name));
    select.hidden = names.size === 0;
    const note = document.createElement('span');
    note.className = 'sub';
    select.after(note);
    const explain = () => {
      const missing = required().filter(name => !names.has(name));
      note.textContent = missing.length ? 'Unverified references · ' + missing.join(', ') +
        '. Review or remove them. Refresh inventory before loading.' : '';
    };
    field.oninput = explain;
    form.elements.url.oninput = () => { select.hidden = !names.size || form.elements.url.value !== s.url; };
    explain();
    select.onchange = () => {
      if (select.value) field.value = [...new Set([...required(), select.value])].join('\n');
      select.value = '';
    };
  }
  const read = () => ({ name: form.elements.name.value, url: form.elements.url.value, machine: form.elements.machine.value, group: form.elements.group.value, tags: form.elements.tags.value.split(',').map((x) => x.trim()).filter(Boolean), production: form.elements.production.value, requiredModels: required(), commands: form.elements.commands.checked, backendCommands: form.elements.backendCommands.checked, modelDownloads: form.elements.modelDownloads.checked, modelPlacement: form.elements.modelPlacement.checked, modelVolume: form.elements.modelVolume.value, apiKey: form.elements.apiKey.value, removeKey: form.elements.removeKey?.checked ?? false });
  $('[data-test]', d).onclick = async (e) => {
    if (!form.elements.url.reportValidity()) return;
    e.target.disabled = true;
    tell('Asking the server…', 'sub');
    try {
      const r = await send('POST', 'api/settings/test', { ...read(), ...(s ? { id: s.id } : {}) });
      tell(`● It answers: Lemonade ${r.version}, ${r.models} model${r.models === 1 ? '' : 's'} loaded`, 'ok');
    } catch (err) { tell(`▲ ${err.message}`, 'bad'); }
    e.target.disabled = false;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      data = await send(s ? 'PUT' : 'POST', `api/settings/servers${s ? `/${s.id}` : ''}`, read());
    } catch (err) { tell(`▲ ${err.message}`, 'bad'); return; }
    d.close();
    draw();
    say('Saved');
  };
}

/** Builds the page once: what is being typed must survive the figures that arrive every few seconds. */
export async function settingsView(root, name, fleet, user) {
  me = user;
  const mine = SECTIONS.filter(([k]) => k === 'account' || me.role === 'admin');
  section = mine.some(([k]) => k === name) ? name : mine[0][0];
  const asked = section;
  fleetNow = fleet;
  root.innerHTML = `<div class="head"><div><h1>Settings</h1><p class="sub">Manage this console and its connections to Lemonade servers.</p></div><p id="said" role="status"></p></div>
    <div class="settings"><nav class="side" aria-label="Settings">${mine.map(([k, label, ic]) => `<a href="#settings-${k}"${k === section ? ' aria-current="page"' : ''}>${icon(ic)}${label}</a>`).join('')}</nav><div id="section"><p class="sub">Reading the settings…</p></div></div>`;
  try {
    const answer = await send('GET', section === 'users' ? 'api/users' : section === 'account' ? 'api/account' : 'api/settings');
    if (asked !== section || !$('#section')) return; // another section was opened meanwhile
    if (section === 'users') people = answer; else if (section === 'account') sessions = answer; else data = answer;
    draw();
  } catch (e) { $('#section').innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
}
export function paintSettings(fleet) {
  const list = $('.windows[data-next]');
  if (list && Number(list.dataset.next) <= fleet.t) {
    delete list.dataset.next;
    const previous = data;
    void send('GET', 'api/settings').then((fresh) => {
      if (list.isConnected && previous === data) { data = fresh; draw(); }
    }).catch((e) => say(e.message, true));
  }
  for (const pill of document.querySelectorAll('.servers [data-live]')) {
    const on = fleet.nodes.find((n) => n.id === pill.closest('[data-id]').dataset.id)?.online;
    pill.className = `pill ${on ? 'ok' : 'off'}`;
    pill.textContent = on ? '● Online' : '○ Offline';
  }
}
