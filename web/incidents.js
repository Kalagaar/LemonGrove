import { send } from './login.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const when = (t) => new Date(t).toLocaleString('en-GB');
const path = 'api/incidents';
const levels = { critical: 'bad', warning: 'warn', info: 'sub' };

export function incidentsView(root, fleet, admin, dialog) {
  root.innerHTML = `<div class="head"><div><h1>Incidents</h1><p class="sub">Faults close automatically when recovery is confirmed.</p></div>
    <div class="kpi"><b data-total>—</b><span>Active</span></div><div class="kpi"><b data-open>—</b><span>Unacknowledged</span></div></div>
    <div class="pick issue-tools"><select aria-label="Status"><option value="active">Active</option><option value="open">Open</option><option value="acknowledged">Acknowledged</option><option value="closed">Resolved or retired</option><option value="all">All incidents</option></select>
    <select aria-label="Server"><option value="">All servers</option>${fleet.nodes.map((n) => `<option value="${n.id}">${esc(n.name)}</option>`).join('')}</select>
    <button class="btn" data-refresh>Refresh</button></div><p role="status" class="sub"></p>
    <div class="card issues"></div><div class="acts later"><button class="btn" data-newer>Newer</button><button class="btn" data-older>Older</button></div>`;
  const panel = root.querySelector('.issues'), [filter, node] = root.querySelectorAll('select');
  const older = root.querySelector('[data-older]'), newer = root.querySelector('[data-newer]');
  const total = root.querySelector('[data-total]'), open = root.querySelector('[data-open]'), status = root.querySelector('[role=status]');
  const cursors = [Number.MAX_SAFE_INTEGER];
  let version = 0, last = '';
  function clear(message) {
    last = '';
    panel.replaceChildren();
    total.textContent = open.textContent = '—';
    newer.disabled = older.disabled = true;
    status.textContent = message;
  }
  async function load(force = false) {
    if (!force && (panel.contains(document.activeElement) || document.querySelector('dialog'))) return;
    const id = ++version;
    if (force) clear('Reading incidents…');
    try {
      const result = await send('GET', path + '?' + new URLSearchParams({ status: filter.value, node: node.value, before: cursors.at(-1) }));
      if (id !== version || !panel.isConnected) return;
      const { items, active, unacknowledged, more } = result;
      status.textContent = '';
      total.textContent = active;
      open.textContent = unacknowledged;
      newer.disabled = cursors.length < 2;
      older.disabled = !more;
      older.onclick = () => { cursors.push(items.at(-1).id); void load(true); };
      const signature = JSON.stringify(items);
      if (last === signature) return;
      last = signature;
      panel.innerHTML = items.map((item) => `<article class="window">
        <div><div class="sub">#${item.id} · <b class="${levels[item.severity]}">${item.severity.toUpperCase()}</b> · ${esc(item.name)} · ${esc(item.rule)}</div>
          <b>${esc(item.message)}</b><div class="sub">Opened ${when(item.opened)}${item.closed ? ' · Closed ' + when(item.closed) : ''}</div></div>
        <div class="acts"><div><b class="${item.closed ? 'sub' : 'warn'}">${item.status}</b>${admin ? `<div class="sub">${esc(item.assignee ?? 'Unassigned')}</div>` : ''}</div>
        ${admin ? `<button class="btn" data-id="${item.id}" aria-label="Review incident ${item.id}">Review</button>` : ''}</div></article>`).join('') || '<p class="sub">No incidents match these filters.</p>';
      for (const b of panel.querySelectorAll('button')) b.onclick = () => {
        void review(items.find((i) => i.id === Number(b.dataset.id)), dialog, () => load(true));
      };
    } catch (e) { if (id === version && panel.isConnected) clear(e.message); }
  }
  newer.onclick = () => { cursors.pop(); void load(true); };
  filter.onchange = node.onchange = () => { cursors.length = 1; void load(true); };
  root.querySelector('[data-refresh]').onclick = () => load(true);
  void load(true);
  return () => load();
}

async function review(item, dialog, refresh) {
  const d = dialog(`<div class="fields"><h2>#${item.id} · ${esc(item.name)}</h2><div>${esc(item.message)}</div>
    <div data-controls class="fields"></div><div role="status" class="said"></div>
    <h3>Incident history</h3><div data-log></div><button class="btn" data-more hidden>Earlier entries</button>
    <div class="acts"><span class="gap"></span><button class="btn" data-cancel>Close</button></div></div>`);
  const status = d.querySelector('[role=status]'), controls = d.querySelector('[data-controls]'), log = d.querySelector('[data-log]');
  const more = d.querySelector('[data-more]');
  const update = async (action, data = {}) => {
    for (const b of controls.querySelectorAll('button')) b.disabled = true;
    try {
      const updated = await send('POST', path, { action, id: item.id, ...data });
      if (action === 'acknowledge') {
        controls.querySelector('[data-ack]').remove();
        controls.querySelector('select').value = updated.assignee ?? '';
      }
      if (action === 'comment') controls.querySelector('textarea').value = '';
      await read();
      await refresh();
      status.textContent = 'Saved';
    } catch (e) { status.textContent = e.message; }
    finally { for (const b of controls.querySelectorAll('button')) b.disabled = false; }
  };
  async function read(before) {
    const { history, admins } = await send('GET', path + '?id=' + item.id + (before ? '&before=' + before : ''));
    if (!before) log.replaceChildren();
    for (const entry of history) log.insertAdjacentHTML('beforeend', `<div class="entry"><div class="sub">${when(entry.t)} · ${esc(entry.who ?? 'Console')}</div>${esc(entry.text)}</div>`);
    more.hidden = history.length < 100;
    more.onclick = () => read(history.at(-1).id).catch((e) => { status.textContent = e.message; });
    return admins;
  }
  try {
    const admins = await read();
    if (item.closed) return;
    controls.innerHTML = `${item.status === 'open' ? '<button class="btn main" data-ack>Acknowledge</button>' : ''}
      <label>Assignee<span class="with"><select><option value="">Unassigned</option>${admins.map((name) =>
        `<option${name === item.assignee ? ' selected' : ''}>${esc(name)}</option>`).join('')}</select>
        <button class="btn" data-assign>Assign</button></span></label>
      <label>Internal note<textarea maxlength="1000" rows="2"></textarea></label><button class="btn" data-note>Add note</button>`;
    const ack = controls.querySelector('[data-ack]');
    if (ack) ack.onclick = () => update('acknowledge');
    controls.querySelector('[data-assign]').onclick = () => update('assign', { assignee: controls.querySelector('select').value || null });
    controls.querySelector('[data-note]').onclick = () => update('comment', { text: controls.querySelector('textarea').value });
  } catch (e) { status.textContent = e.message; }
}
