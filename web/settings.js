import { icon } from './icons.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const SECTIONS = [['servers', 'Servers', 'bare-metal'], ['alerts', 'Alerts', 'alert'], ['console', 'Console', 'engine']];
const MACHINES = [['', 'Not set', 'unknown'], ['bare-metal', 'Bare metal', 'bare-metal'], ['vm', 'VM', 'vm'], ['lxc', 'LXC', 'lxc'], ['container', 'Container', 'container']];
const ALERTS = [['offline', 'Does not answer', 'The server does not answer'], ['unpinned', 'Not pinned', 'A loaded model is not pinned, so it unloads after a pause'], ['empty', 'Nothing loaded', 'No model is loaded, so the next request waits'], ['outdated', 'Older Lemonade', 'Another server has a newer Lemonade'], ['disk', 'Disk filling up', 'Less than 10% of the model disk is free']];

let data = null;
let section = 'servers';

async function send(method, path, body) {
  let r;
  try {
    r = await fetch(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  } catch { throw new Error('The console does not answer'); }
  const answer = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(answer.error ?? `The console answered ${r.status}`);
  return answer;
}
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
      <div class="who"><b>${esc(s.name)}</b><span class="sub">${esc(s.url)}</span></div>
      <div class="sub tags">${s.production ? `<span>${icon('production', 'Production')} ${esc(s.production)}</span>` : ''}${s.key === 'none' ? '' : `<span>${icon('key', 'API key')} ${s.key === 'saved' ? 'key saved' : 'key from the environment'}</span>`}</div>
      <span class="pill ${n?.online ? 'ok' : 'off'}" data-live>${n?.online ? '● Online' : '○ Offline'}</span>
      <div class="acts"><button class="btn sq" data-up aria-label="Move ${esc(s.name)} up" title="Move up"${i ? '' : ' disabled'}>${icon('up')}</button><button class="btn sq" data-down aria-label="Move ${esc(s.name)} down" title="Move down"${i < data.servers.length - 1 ? '' : ' disabled'}>${icon('down')}</button><button class="btn" data-edit>Edit</button><button class="btn" data-remove>Remove</button></div></li>`;
  }).join('');
  return `<div class="sh"><h2>Servers</h2><button class="btn main" id="add">Add a server</button></div>
    <div class="card">${rows ? `<ol class="servers">${rows}</ol>` : '<p class="sub">No server yet. Add the first one: its address is enough.</p>'}</div>`;
}
const alertsSection = () => `<div class="sh"><h2>Alerts</h2><span class="sub">What puts a warning at the top of the Fleet page</span></div>
  <div class="card scroll"><table class="checks"><thead><tr><th>Server</th>${ALERTS.map(([, short, long]) => `<th title="${long}">${short}</th>`).join('')}</tr></thead><tbody>${data.servers.map((s) => `<tr data-id="${s.id}"><td>${esc(s.name)}</td>${ALERTS.map(([k, , long]) => `<td><input type="checkbox" data-alert="${k}" aria-label="${esc(s.name)}: ${long}"${s.alerts.includes(k) ? ' checked' : ''}></td>`).join('')}</tr>`).join('') || '<tr><td class="sub">No server yet.</td></tr>'}</tbody></table></div>
  <ul class="sub notes">${ALERTS.map(([, short, long]) => `<li><b>${short}:</b> ${long[0].toLowerCase()}${long.slice(1)}.</li>`).join('')}</ul>`;
const consoleSection = () => `<div class="sh"><h2>Console</h2></div>
  <form class="card fields" id="console"><label>Seconds between readings<input name="pollSeconds" type="number" min="1" max="60" step="1" required value="${data.pollSeconds}"><span class="sub">Each reading asks a server a few questions. Two seconds make the meters move smoothly.</span></label>
  <label>Days of history<input name="historyDays" type="number" min="1" max="365" step="1" required value="${data.historyDays}"><span class="sub">Requests, speeds and events older than this are deleted.</span></label><div><button class="btn main">Save</button></div></form>
  <div class="sh later"><h2>Latest changes</h2></div><div class="card">${data.changes.length ? `<ul class="log">${data.changes.map((c) => `<li><span class="sub num">${new Date(c.t).toLocaleString('en-GB')}</span><span>${esc(c.what)}</span></li>`).join('')}</ul>` : '<p class="sub">None yet.</p>'}</div>`;

let fleetNow = () => ({ nodes: [] });
function draw() {
  const box = $('#section');
  if (!box || !data) return;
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
  if (form) form.onsubmit = (e) => {
    e.preventDefault();
    const now = { pollSeconds: form.pollSeconds.valueAsNumber, historyDays: form.historyDays.valueAsNumber };
    const go = () => save('PUT', 'api/settings/console', now);
    if (now.historyDays < data.historyDays) ask('Delete older history?', `Everything older than ${now.historyDays} day${now.historyDays === 1 ? '' : 's'} is deleted within a minute and cannot be recovered.`, 'Delete and save', go);
    else void go();
  };
}

function dialog(html) {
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
    <label>Used in production by<input name="production" maxlength="80" placeholder="Leave empty if nothing depends on it" value="${esc(s?.production ?? '')}"></label>
    <label>API key<input name="apiKey" type="password" maxlength="500" autocomplete="new-password" placeholder="${s && s.key !== 'none' ? 'Saved. Leave empty to keep it' : 'Only if the server asks for one'}">${s && s.key !== 'none' ? '<span class="sub">With a new address the key must be written again.</span>' : ''}</label>
    ${s && s.key !== 'none' ? '<label class="line"><input type="checkbox" name="removeKey"> Remove the saved key</label>' : ''}
    <p class="said" role="status"></p>
    <div class="acts"><button class="btn" type="button" data-test>Test</button><span class="gap"></span><button class="btn" type="button" data-cancel>Cancel</button><button class="btn main">Save</button></div></form>`);
  const form = $('form', d);
  const said = $('.said', d);
  const tell = (text, cls) => { said.textContent = text; said.className = `said ${cls}`; };
  const read = () => ({ name: form.elements.name.value, url: form.elements.url.value, machine: form.elements.machine.value, production: form.elements.production.value, apiKey: form.elements.apiKey.value, removeKey: form.elements.removeKey?.checked ?? false });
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
export async function settingsView(root, name, fleet) {
  section = SECTIONS.some(([k]) => k === name) ? name : 'servers';
  fleetNow = fleet;
  root.innerHTML = `<div class="head"><div><h1>Settings</h1><p class="sub">Changes apply at once. They concern this console only, never the Lemonade servers.</p></div><p id="said" role="status"></p></div>
    <div class="settings"><nav class="side" aria-label="Settings">${SECTIONS.map(([k, label, ic]) => `<a href="#settings-${k}"${k === section ? ' aria-current="page"' : ''}>${icon(ic)}${label}</a>`).join('')}</nav><div id="section"><p class="sub">Reading the settings…</p></div></div>`;
  try { data = await send('GET', 'api/settings'); draw(); } catch (e) { $('#section').innerHTML = `<p class="bad">${esc(e.message)}</p>`; }
}
export function paintSettings(fleet) {
  for (const li of document.querySelectorAll('.servers [data-id]')) {
    const on = fleet.nodes.find((n) => n.id === li.dataset.id)?.online;
    const pill = $('[data-live]', li);
    pill.className = `pill ${on ? 'ok' : 'off'}`;
    pill.textContent = on ? '● Online' : '○ Offline';
  }
}
