import { setupView, setupNotice } from './setup.js';
import { nasSetup } from './nas-setup.js';
import { nodeInsights, nodeActivity } from './node-insights.js';
import { commandDialog } from './commands.js';
import { modelTools } from './models.js';
import { comparison } from './comparison.js';
import { historyView } from './history.js';
import { icon } from './icons.js';
import { gate } from './login.js';
import { machinesView } from './machines.js';
import { machineHref } from './machine-checks.js';
import { machineOverview } from './machine-overview.js';
import { storageView } from './storage-overview.js';
import { nasDashboard } from './nas-dashboard.js';
import { backendView } from './backends.js';
import { ask, dialog, paintSettings, settingsView } from './settings.js';
import { availabilityView } from './availability.js';
import { incidentsView } from './incidents.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const int = (v) => Math.round(v).toLocaleString('en');
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
const clock = (t) => new Date(t).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const NONE = 'not reported';
const WINDOW = 120_000;

let fleet = null;
let history = null;
let catalog = [];
let requests = [];
let speeds = [];
let orders = { models: [], recent: [] }; // what can be loaded on the server shown, and the latest commands
let paused = false;
let session = null; // who is looking
let drawn = '';
let linkedTypes = {};
let typesReadAt = 0;
let refreshHistory;
const meters = new Map(); // node id -> [{ t, cpu, gpu, ... }]

/** The meters of a node: key, label, scale and unit. The scale is null when there is no total; `full` adds those of the server's page. */
const kinds = (n, full) => [
  ['cpu', 'CPU', 100, '%'],
  ['gpu', 'GPU', 100, '%'],
  ...(n.hasNpu && n.npuUsable ? [['npu', 'NPU', 100, '%']] : []),
  ['gpuMem', 'GPU memory', n.gpuMemTotal, 'GB'],
  ['ram', 'Server RAM', n.ramTotal, 'GB'],
  ...(full ? [['read', 'Tokens read', null, 'tokens/s'], ['tps', 'Tokens written', null, 'tokens/s'], ['requests', 'Requests now', null, '']] : []),
];
const value = (v, max, unit) => (v == null ? NONE : unit !== 'GB' && unit !== '%' ? `${int(v)} ${unit}`.trim() : unit === '%' ? `${Math.round(v)}%` : max ? `${v.toFixed(1)} of ${Math.round(max)} GB` : `${v.toFixed(1)} GB`);

const chart = '<svg viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true"><line class="base" x1="0" x2="100" y1="29.5" y2="29.5"/><path class="area"/><path class="ln"/></svg>';
function drawChart(root, node, key, max) {
  const rows = meters.get(node) ?? [];
  const top = max ?? Math.max(1, ...rows.map((r) => r[key] ?? 0)) * 1.2;
  let line = '';
  let area = '';
  let run = [];
  const flush = () => {
    if (run.length) {
      const path = run.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(' L');
      line += `M${path}`;
      area += `M${path} L${run.at(-1)[0].toFixed(2)},30 L${run[0][0].toFixed(2)},30Z`;
    }
    run = [];
  };
  let before = null;
  for (const r of rows) {
    // A gap in the readings stays a gap in the line.
    if (r[key] == null || (before !== null && r.t - before > 15_000)) flush();
    if (r[key] != null) run.push([100 - ((fleet.t - r.t) / WINDOW) * 100, 29 - Math.min(1, Math.max(0, r[key] / top)) * 27]);
    before = r.t;
  }
  flush();
  $('.ln', root).setAttribute('d', line);
  $('.area', root).setAttribute('d', area);
}

function status(n) {
  if (n.maintenanceUntil) return ['warn', n.online ? 'Maintenance' : 'Maintenance · Offline'];
  if (!n.online) return ['off', '○ Offline'];
  if (warnings(n).length) return ['warn', '▲ Check'];
  return n.models.some((m) => m.busy) ? ['ok', '● Working'] : ['ok', '○ Ready'];
}
function warnings(n) {
  return n.warnings.map((w) => w.rule === 'offline' && n.error ? `This server does not answer: ${n.error}.` :
    (w.severity ? w.severity.toUpperCase() + ' · ' : '') + w.message);
}

function activity(m) {
  if (m.busy) {
    const p = m.progress;
    const waiting = m.waiting ? ` · ${int(m.waiting)} waiting` : '';
    if (p?.phase === 'reading' && p.promptTokens > 0) return `<div class="pb"><i style="width:${((p.promptDone / p.promptTokens) * 100).toFixed(1)}%"></i></div><div class="sub num">Reading prompt, ${int(p.promptDone)} of ${int(p.promptTokens)} tokens${waiting}</div>`;
    return `<div class="pb any"><i></i></div><div class="sub num">${p?.phase === 'writing' ? `Writing, ${int(p.written)} tokens so far` : 'Answering'}${waiting}</div>`;
  }
  const read = m.readRate ? `Read ${int(m.readRate)} tokens/s just now` : m.idleSeconds === null ? 'Idle' : `Idle for ${mmss(m.idleSeconds)}`;
  return `<div class="sub num">${read}${m.unloadsIn === null ? '' : ` · unloads in ${mmss(m.unloadsIn)}`}</div>`;
}
const TYPE = { llm: 'LLM' };
const facts = (m, full) => esc([full && (TYPE[m.type] ?? m.type), m.engine ? `${m.engine.name}${full && m.engine.version ? ` ${m.engine.version}` : ''} on ${m.engine.on}` : m.device.toUpperCase(), m.memoryGb === null ? null : `${m.memoryGb.toFixed(1)} GB`].filter(Boolean).join(' · ')) + (m.pinned ? icon('pinned', 'pinned') : icon('unpinned', 'not pinned'));
const speedOf = (node, model) => speeds.find((s) => s.node === node && s.model === model);
const rate = (v) => `${v < 10 ? v.toFixed(1) : Math.round(v)} tokens/s`;
const typeIcon = (m) => icon(m.type, esc(TYPE[m.type] ?? m.type));
const gb = (bytes) => { const v = bytes / 1e9; return v < 1000 ? `${Math.round(v)} GB` : `${(v / 1000).toFixed(1)} TB`; };
const join = (...parts) => parts.filter(Boolean).join(' · ');
const byVersion = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const newestVersion = () => fleet.nodes.map((x) => x.version).filter(Boolean).sort(byVersion).at(-1);
/** The engines running now: one entry per program and version, with the hardware interfaces it runs on. */
function running(n) {
  const all = new Map();
  for (const { engine: e } of n.models) if (e) { const k = join(e.name, e.version).replace(' · ', ' '); all.set(k, (all.get(k) ?? new Set()).add(e.on)); }
  const known = [...all].map(([k, on]) => `${k} (${[...on].join(', ')})`).join(', ');
  return known || (!n.online ? NONE : n.models.length ? NONE : 'none running');
}
/** The hardware behind a meter, in the same words for every server. */
function part(n, key, full) {
  const s = n.specs;
  if (key === 'cpu') return s && join(s.cpu, s.cores && `${s.cores} cores${full && s.threads ? `, ${s.threads} threads` : ''}`);
  if (key === 'gpu') return s && s.gpus.map((g) => join(g.name, full && g.family)).join(', ');
  if (key === 'npu') return s && (!n.hasNpu ? 'no NPU' : !n.npuUsable ? 'NPU not usable by Lemonade' : s.npuFamily ? `AMD ${s.npuFamily}` : 'NPU present');
  return '';
}
const MACHINE = { 'bare-metal': 'Bare metal', vm: 'VM', lxc: 'LXC', container: 'Container' };
const bar = (share) => `<span class="gauge"><i style="width:${(Math.min(1, Math.max(0, share)) * 100).toFixed(1)}%"></i></span>`;
/** What the server is, as icons: the same ones in the same places for every server. */
function about(n, full) {
  const s = n.specs;
  const newest = newestVersion();
  const old = n.version && byVersion(n.version, newest) < 0;
  // In a card the software is on the left and the hardware on the right; the server's page has the hardware on its meters.
  const hardware = (key, label) => (full ? [] : [[key, label, part(n, key)]]);
  const linked = linkedTypes[n.id];
  const kind = linked || n.machine;
  const instance = linked && n.machine && linked !== n.machine ? ' · Instance type: ' + MACHINE[n.machine] : '';
  const facts = [
    [kind ?? 'unknown', linked ? 'Linked machine' : 'Instance type', kind ? MACHINE[kind] + instance : 'not set', instance && 'Check type mismatch'],
    ...hardware('cpu', 'CPU'),
    ['system', 'System', s && join(s.os, full && s.osDetail)],
    ...hardware('gpu', 'GPU'),
    ['lemonade', 'Lemonade', n.version, old && `Older than ${newest} on another server`],
    ...hardware('npu', 'NPU'),
    ['engine', 'Engine running', running(n)],
    ...(full ? [['disk', 'Model disk', s && s.diskFree != null && s.diskTotal && `${gb(s.diskFree)} free of ${gb(s.diskTotal)}`, null, s?.diskTotal && 1 - s.diskFree / s.diskTotal]] : []),
  ];
  return facts.map(([ic, label, text, warn, share]) => `<div title="${label}">${icon(ic)}<span>${full ? `<span class="sub">${label}</span>` : `<span class="vh">${label}: </span>`}<span class="num">${esc(text || NONE)}</span>${warn ? `<span class="warn" title="${esc(warn)}"> ▲ ${full ? esc(warn) : `<span class="vh">${esc(warn)}</span>`}</span>` : ''}${share ? bar(share) : ''}</span></div>`).join('');
}
function engineTable(n) {
  const used = (e) => n.models.filter((m) => m.engine?.recipe === e.recipe && m.engine.backend === e.backend).length;
  return (n.specs?.engines ?? []).map((e) => [e, used(e)]).sort(([a, x], [b, y]) => y - x || a.name.localeCompare(b.name) || a.on.localeCompare(b.on))
    .map(([e, u]) => `<tr class="num"><td>${esc(e.name)}</td><td>${esc(e.on)}</td><td>${esc(e.version ?? NONE)}</td><td>${u ? `<span class="ok">● Running ${plural(u, 'model')}</span>` : e.updateNeeded ? '<span class="warn">▲ Update needed before use</span>' : 'Installed'}</td></tr>`).join('') || `<tr><td colspan="4" class="sub">${NONE}</td></tr>`;
}
const VERB = { load: ['Loading', 'Loaded'], unload: ['Unloading', 'Unloaded'], pin: ['Pinning', 'Pinned'], unpin: ['Unpinning', 'Unpinned'] };
const mayCommand = (n) => n.commands && session.user?.role === 'admin';
/** The command under way, in the card of the server and in its page. */
const underWay = (n) => (n.command ? `<div class="order"><div class="r"><span>${VERB[n.command.action][0]} ${esc(n.command.model)}</span><span class="sub num">${mmss(Math.max(0, Math.round((fleet.t - n.command.since) / 1000)))} · by ${esc(n.command.who)}</span></div><div class="pb any"><i></i></div></div>` : '');
const setPill = (el, n) => { const [cls, text] = status(n); el.className = `pill ${cls}`; el.textContent = text; };

const filter = { group: '', tag: '' };
const matches = (n) => (!filter.group || n.group === filter.group) && (!filter.tag || n.tags?.includes(filter.tag));
function fleetView() {
  const admin = session.user?.role === 'admin';
  if (!fleet.nodes.length) {
    $('#main').innerHTML = `<div class="head"><h1>No server yet</h1></div><div class="card fields">
      ${admin ? '<p>Start with a machine, an existing Lemonade server or NAS storage.</p><div><a class="btn main" href="#setup">Set up your fleet</a></div>'
        : '<p>There are no servers to monitor. An administrator can connect the first server.</p>'}</div>`;
    if (admin) void setupNotice($('#main .card'));
    return;
  }
  const selector = (key, values) => {
    const choices = [...new Set(values.filter(Boolean))].sort();
    if (!choices.includes(filter[key])) filter[key] = '';
    if (!choices.length) return '';
    return `<select data-filter="${key}" aria-label="Filter by ${key}"><option value="">All ${key}s</option>${choices.map((v) =>
      `<option value="${esc(v)}" ${v === filter[key] ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`;
  };
  $('#main').innerHTML = `<div class="head"><div><h1></h1><p class="sub">Each meter shows the last two minutes.</p></div>
    <div class="kpi num"><b data-k="tps"></b><span class="sub">tokens/s written</span></div><div class="kpi num"><b data-k="loaded"></b><span class="sub">models loaded</span></div><div class="kpi num"><b data-k="online"></b><span class="sub">servers online</span></div></div>
    <div class="acts fleet-filters">${admin ? '<a class="btn" href="#setup">Fleet setup</a>' : ''}${selector('group', fleet.nodes.map((n) => n.group))}${selector('tag', fleet.nodes.flatMap((n) => n.tags ?? []))}</div>
    <div id="alerts"></div>
    <div class="grid">${fleet.nodes.map((n) => `<article class="card${n.online ? '' : ' wide'}" data-node="${n.id}"><div class="ch"><div class="nm"><h2><a href="#node-${n.id}">${esc(n.name)}</a></h2><div class="sub">${esc([n.group, ...(n.tags ?? [])].filter(Boolean).join(" · "))}</div>${n.production ? `<div class="sub prod">${icon('production', 'Production')}${esc(n.production)}</div>` : ''}</div><span class="pill"></span></div>
      <div class="about" data-about></div>${n.online ? `${kinds(n).map(([k, label, max, unit]) => `<div class="m" data-meter="${k}">${icon(k)}<span>${label}</span>${unit === 'GB' && max ? bar(0) : chart}<span class="num"></span></div>`).join('')}<div class="models"></div>` : '<p class="sub" data-off></p>'}</article>`).join('')}</div>
    <section><div class="sh"><h2>Which model was where, last hour</h2><span class="sub key"><i style="background:var(--idle)"></i>loaded<i style="background:var(--series)"></i>answering</span></div><div class="card" id="timeline"></div></section>`;
  if (admin) void setupNotice($('.fleet-filters'));
  for (const el of document.querySelectorAll('[data-filter]')) el.onchange = () => {
    filter[el.dataset.filter] = el.value;
    paintFleet();
    paintTimeline();
  };
}
function paintFleet() {
  if (!fleet.nodes.length) return;
  const visible = fleet.nodes.filter(matches);
  const online = visible.filter((n) => n.online);
  const models = online.flatMap((n) => n.models);
  const busy = models.filter((m) => m.busy).length;
  const on = online.filter((n) => n.models.some((m) => m.busy)).length;
  $('h1').textContent = busy ? `${plural(busy, 'model')} answering on ${plural(on, 'server')}` : online.length ? (online.length === visible.length ? 'All servers are waiting' : 'No activity on the online servers') : visible.length ? 'No server answers' : fleet.nodes.length ? 'No matching servers' : 'No server yet';
  const rates = online.map((n) => n.meters.tps).filter((v) => v != null);
  $('[data-k=tps]').textContent = rates.length ? int(rates.reduce((a, b) => a + b, 0)) : '–';
  $('[data-k=loaded]').textContent = models.length;
  $('[data-k=online]').textContent = `${online.length} of ${visible.length}`;
  const alerts = visible.flatMap((n) => warnings(n).map((w) => `<div class="alert"><b>▲ ${esc(n.name)}</b><span class="num">${esc(w)}</span><a href="#node-${n.id}">Open server</a></div>`)).join('');
  // Rewritten only when it changes, so that a link in it keeps the keyboard focus.
  const box = $('#alerts');
  if (box.dataset.html !== alerts) { const focused = box.contains(document.activeElement); box.innerHTML = alerts; box.dataset.html = alerts; if (focused) $('a', box)?.focus(); }
  for (const n of fleet.nodes) {
    const card = $(`[data-node="${n.id}"]`);
    card.hidden = !matches(n);
    if (card.hidden) continue;
    setPill($('.pill', card), n);
    $('[data-about]', card).innerHTML = maintenanceNotice(n) + (n.specs || n.version ? about(n) : '');
    if (!n.online) { $('[data-off]', card).textContent = `${n.error ?? 'No answer'}. ${n.lastSeen ? `Last seen ${new Date(n.lastSeen).toLocaleString('en-GB')}.` : 'Not seen since the console started.'}`; continue; }
    paintMeters(card, n, (el) => el.lastElementChild);
    $('.models', card).innerHTML = underWay(n) + (n.models.map((m) => `<div class="mod"><div class="r"><span>${typeIcon(m)}${esc(m.name)}</span><span class="sub">${speedOf(n.id, m.name) ? `${icon('speed', 'Typical speed reached')}<span class="num"> ${rate(speedOf(n.id, m.name).typical)}</span> · ` : ''}${facts(m)}</span></div>${activity(m)}</div>`).join('') || '<div class="mod sub">No model loaded</div>');
  }
}
function paintMeters(root, n, target, full) {
  for (const [k, , max, unit] of kinds(n, full)) {
    const el = $(`[data-meter=${k}]`, root);
    if ($('.ln', el)) drawChart(el, n.id, k, max);
    else $('.gauge i', el).style.width = `${Math.min(100, ((n.meters[k] ?? 0) / max) * 100).toFixed(1)}%`;
    if (full) $('[data-part]', el).textContent = part(n, k, full) || '';
    // Many Lemonade versions find the NPU but cannot measure it: "not reported" alone would read as a missing NPU.
    const note = k !== 'npu' ? null : n.meters.npu == null ? (n.models.some((m) => m.busy && m.device === 'npu') ? 'in use, amount not measured' : 'use not measured') : null;
    el.classList.toggle('none', note !== null);
    const waiting = k === 'requests' ? n.models.reduce((a, m) => a + (m.waiting ?? 0), 0) : 0;
    target(el).textContent = note ?? value(n.meters[k], max, unit) + (waiting ? ` · ${int(waiting)} waiting` : '');
    const peak = $('[data-peak]', el);
    if (peak) peak.textContent = `peak ${int(Math.max(0, ...(meters.get(n.id) ?? []).map((r) => r[k] ?? 0)))}`;
  }
}

function paintTimeline() {
  const box = $('#timeline');
  if (!box || !history) return;
  const width = history.now - history.since;
  const at = (t) => ((Math.max(t, history.since) - history.since) / width) * 100;
  const rows = new Map();
  for (const s of history.spans) {
    const name = fleet.nodes.find((n) => n.id === s.node && matches(n))?.name;
    if (!name) continue;
    const key = `${s.node}\n${s.model}`;
    if (!rows.has(key)) rows.set(key, { name, node: s.node, model: s.model, loaded: '', busy: '' });
    const say = s.kind === 'busy' ? 'answering' : 'loaded';
    rows.get(key)[s.kind] += `<i class="${s.kind === 'busy' ? 'b' : ''}" style="left:${at(s.start).toFixed(2)}%;width:${(at(s.end) - at(s.start)).toFixed(2)}%" title="${esc(`${s.model} on ${name}: ${say} ${clock(s.start)} to ${clock(s.end)}`)}"></i>`;
  }
  const unloads = (r) => history.idleUnloads.find((u) => u.node === r.node && u.model === r.model)?.n;
  box.innerHTML = rows.size ? `<div class="tl">${[...rows.values()].map((r) => `<div>${esc(r.model)}<br><span class="sub">${esc(r.name)}${unloads(r) ? ` · ${plural(unloads(r), 'idle unload')} in 24 h` : ''}</span></div><div class="tr">${r.loaded}${r.busy}</div>`).join('')}<div></div><div class="ax num"><span>${clock(history.since)}</span><span>${clock(history.since + width / 2)}</span><span>now</span></div></div>` : '<p class="sub">No model has been loaded in the last hour.</p>';
}

function nodeView(n) {
  $('#main').innerHTML = `<a class="back" href="#fleet">← Fleet</a><div class="head"><div><h1>${esc(n.name)}</h1>${n.production ? `<div class="sub prod">${icon('production', 'Production')}${esc(n.production)}</div>` : ''}</div>${session.user?.role === 'admin' ? `<a class="btn" href="#backends-${n.id}">Backends</a>` : ''}<a class="btn" href="#history-${n.id}">History</a><span class="pill"></span></div>
    <div id="alerts">${n.online ? '' : `<div class="alert"><b>▲ Offline</b><span>${esc(n.error ?? 'No answer')}</span></div>`}</div>
    <div class="card about full" data-about></div>
    ${session.user?.role === 'admin' ? '<div id="node-insights"></div>' : ''}
    ${n.online ? `<div class="big${kinds(n, true).length === 7 ? ' seven' : ''}">${kinds(n, true).map(([k, label, , unit]) => `<div class="card" data-meter="${k}"><div class="lab">${icon(k)}${label}</div><div class="v num"></div><div class="sub part" data-part></div><div class="plot">${chart}<div class="cur"></div><div class="tip num"></div></div><div class="ax"><span>2 min ago</span>${unit === 'GB' || unit === '%' ? '' : '<span data-peak></span>'}<span>now</span></div></div>`).join('')}</div>
    <p class="sub">Server RAM is what Lemonade sees. Inside a container that is the container's memory, not the whole machine's. Tokens read are averaged between two readings, and only llama.cpp reports them.</p>
    <section><div class="sh"><h2>Loaded models</h2>${mayCommand(n) ? '<button class="btn main" data-order="load">Load a model</button>' : session.user?.role === 'admin' ? '<span class="sub">This console only reads this server. To load, unload and pin, turn its commands on in <a href="#settings">Settings</a>.</span>' : ''}</div><div class="card"><div id="underway"></div>${n.models.map((m) => `<div class="mod" data-model="${esc(m.name)}"><div class="r"><span>${typeIcon(m)}${esc(m.name)}</span><span class="sub" data-facts></span></div><div data-activity></div>${mayCommand(n) ? '<div class="acts"><button class="btn" data-order="pin"></button><button class="btn" data-order="unload">Unload</button></div>' : ''}${m.launch.length ? `<details><summary>How it was started</summary><code>${esc(m.launch.join(' '))}</code></details>` : ''}</div>`).join('') || '<p class="sub">No model loaded.</p>'}</div></section>` : ''}
    <section id="orders" hidden><div class="sh"><h2>Latest commands</h2><span class="sub">Given from this console</span></div><div class="card"><ul class="log"></ul></div></section>
    <section><div class="sh"><h2>Speed reached</h2><span class="sub">Tokens written per second, measured on real answers of the last ${plural(fleet.historyDays, 'day')}</span></div><div class="card" id="speeds"></div></section>
    <section><div class="sh"><h2>Installed engines</h2></div><div class="card scroll"><table><thead><tr><th>Engine</th><th>Runs on</th><th>Version</th><th>State</th></tr></thead><tbody id="engines"></tbody></table></div></section>
    <section><div class="sh"><h2>Latest requests</h2><span class="sub">Chat and completions only: Lemonade does not count embeddings and reranking</span></div><div class="card scroll"><table><thead><tr><th>Model</th><th>Finished</th><th>Requests</th><th>Prompt tokens</th><th>Written</th><th>Speed</th><th>First token</th></tr></thead><tbody id="requests"></tbody></table></div></section>`;
  for (const b of document.querySelectorAll('[data-order]')) b.onclick = () => {
    const now = fleet.nodes.find((x) => x.id === n.id);
    const m = now?.models.find((x) => x.name === b.closest('[data-model]')?.dataset.model);
    if (now) void commandDialog(now, b.dataset.order === 'pin' ? (m?.pinned ? 'unpin' : 'pin') : b.dataset.order, m?.name, refresh);
  };
  for (const plot of document.querySelectorAll('.plot')) {
    const key = plot.closest('[data-meter]').dataset.meter;
    const cur = $('.cur', plot);
    const tip = $('.tip', plot);
    plot.onpointermove = (e) => {
      const box = plot.getBoundingClientRect();
      const t = fleet.t - (1 - (e.clientX - box.left) / box.width) * WINDOW;
      const rows = (meters.get(n.id) ?? []).filter((r) => r[key] != null);
      if (!rows.length) return;
      const r = rows.reduce((a, b) => (Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a));
      const x = 100 - ((fleet.t - r.t) / WINDOW) * 100;
      const [, , max, unit] = kinds(n, true).find(([k]) => k === key);
      cur.style.cssText = `display:block;left:${x}%`;
      tip.style.cssText = `display:block;${x > 55 ? `right:${101 - x}%` : `left:${x + 1}%`}`;
      tip.textContent = `${value(r[key], max, unit)}, ${Math.round((fleet.t - r.t) / 1000)} s ago`;
    };
    plot.onpointerleave = () => { cur.style.display = 'none'; tip.style.display = 'none'; };
  }
}
function maintenanceNotice(n) {
  if (!n.maintenanceUntil) return '';
  return `<div class="sub maintenance">${icon('maintenance')} Alerts paused until ${new Date(n.maintenanceUntil).toLocaleString('en-GB')}</div>`;
}
function paintNode(n) {
  setPill($('.head .pill'), n);
  const loaded = new Set(n.models.map((m) => m.name));
  $('#alerts').innerHTML = maintenanceNotice(n) + (n.online || n.maintenanceUntil ? '' : `<div class="alert"><b>▲ Offline</b><span>${esc(n.error ?? 'No answer')}</span></div>`) +
    (n.requiredModels.length ? `<div class="required"><b>Required models</b>${n.requiredModels.map((name) => {
      const state = !n.online ? ['off', 'Unknown'] : loaded.has(name) ? ['ok', '● Loaded'] : n.maintenanceUntil ? ['sub', 'Not loaded'] : ['warn', '▲ Missing'];
      return `<span>${esc(name)} <strong class="${state[0]}">${state[1]}</strong></span>`;
    }).join('')}</div>` : '');
  $('[data-about]').innerHTML = about(n, true) + (n.gpuCapacity?.length > 1 ? n.gpuCapacity.map((g) =>
    `<div class="sub">${esc(g.name)} · ${g.used == null ? '' : g.used + ' / '}${g.total ?? '–'} GB</div>`).join('') : '');
  if (session.user?.role === 'admin') {
    const box = $('#node-insights'), html = nodeInsights(n, requests, orders);
    box.onclick = e => { if (e.target.closest('[data-node-activity]')) void nodeActivity(n, requests, orders); };
    if (box.lastReport !== html) {
      const open = [...box.querySelectorAll('details')].map(d => d.open);
      box.innerHTML = html;
      box.lastReport = html;
      box.querySelectorAll('details').forEach((d,i) => { if (i < open.length) d.open = open[i]; });
    }
  }
  $('#engines').innerHTML = engineTable(n);
  const own = speeds.filter((s) => s.node === n.id).sort((a, b) => b.typical - a.typical);
  const top = Math.max(...own.map((s) => s.best));
  $('#speeds').innerHTML = own.length ? `<div class="speed">${own.map((s) => `<span>${esc(s.model)}</span>${bar(s.typical / top)}<span class="num">${rate(s.typical)}<br><span class="sub">best ${rate(s.best)}, ${plural(s.answers, 'answer')}</span></span>`).join('')}</div>` : '<p class="sub">No answer measured yet. Models that write text appear here after an answer of at least 16 tokens; embedding and reranking models write none.</p>';
  if (n.online) {
    paintMeters($('#main'), n, (el) => $('.v', el), true);
    const rows = [...document.querySelectorAll('[data-model]')];
    n.models.forEach((m, i) => {
      $('[data-facts]', rows[i]).innerHTML = (m.contextTokens ? `context ${int(m.contextTokens)} · ` : '') + facts(m, true);
      $('[data-activity]', rows[i]).innerHTML = activity(m);
      const pin = $('[data-order=pin]', rows[i]);
      const label = m.pinned ? 'Unpin' : 'Pin in memory';
      if (pin && pin.dataset.label !== label) { pin.dataset.label = label; pin.innerHTML = icon(m.pinned ? 'unpinned' : 'pinned') + label; }
    });
    $('#underway').innerHTML = underWay(n);
    for (const b of document.querySelectorAll('[data-order]')) b.disabled = n.command !== null;
  }
  $('#orders').hidden = !orders.recent.length;
  $('#orders .log').innerHTML = orders.recent.map((c) => `<li><span class="sub num">${new Date(c.t).toLocaleString('en-GB')}</span><span>${c.error ? `<span class="bad">▲ ${VERB[c.action][0]} ${esc(c.model)} failed.</span> ${esc(c.error)}` : `${VERB[c.action][c.ended ? 1 : 0]} ${esc(c.model)}${c.ended ? '' : '…'}`} <span class="sub">by ${esc(c.who)}${c.ended && c.ended - c.t >= 1000 ? `, in ${mmss(Math.round((c.ended - c.t) / 1000))}` : ''}</span></span></li>`).join('');
  $('#requests').innerHTML = requests.map((r) => `<tr class="num"><td>${esc(r.model)}</td><td>${new Date(r.t).toLocaleString('en-GB')}</td><td>${r.count}</td><td>${r.promptTokens == null ? NONE : int(r.promptTokens)}</td><td>${r.outputTokens == null ? NONE : int(r.outputTokens)}</td><td>${r.tps == null ? NONE : `${r.tps.toFixed(1)} tokens/s`}</td><td>${r.ttft == null ? NONE : `${r.ttft.toFixed(2)} s`}</td></tr>`).join('') || '<tr><td colspan="7" class="sub">None recorded yet.</td></tr>';
}

let paintComparison;
let modelSelection = {};
function modelsView() {
  $('#main').innerHTML = `<div class="head"><div><h1>Every model, on every server</h1><p class="sub">The models on disk, where they are loaded now, and the typical speed each one really reached.</p></div></div>
    ${session.user?.role === 'admin' ? '<section id="model-tools"></section><p><a class="btn" href="#settings-performance">Benchmarks and synthetic checks</a></p>' : ''}
    <div id="comparison"></div><div class="sh later"><h2>Model inventory</h2></div>
    <div class="card scroll"><table><thead><tr><th>Model</th><th>Type</th><th>Size</th>${fleet.nodes.map((n) => `<th data-matrix-node>${esc(n.name)}</th>`).join('')}</tr></thead><tbody id="matrix"></tbody></table></div>`;
  if ($('#model-tools')) modelTools($('#model-tools'), () => fleet, modelSelection);
  paintComparison = comparison($('#comparison'));
}
function paintModels() {
  document.querySelectorAll('[data-matrix-node]').forEach((el,i) => {
    const n = fleet.nodes[i];
    el.textContent = n.name + (n.online ? '' : ' (offline)');
  });
  paintComparison(fleet, catalog, speeds);
  const top = Math.max(...speeds.map((s) => s.typical));
  $('#matrix').innerHTML = catalog.map((m) => `<tr><td>${esc(m.name)}</td><td>${icon(m.type)}${esc(TYPE[m.type] ?? m.type)}</td><td class="num">${m.sizeGb == null ? NONE : `${m.sizeGb.toFixed(1)} GB`}</td>${fleet.nodes.map((n) => {
    const x = n.models.find((y) => y.name === m.name);
    const s = speedOf(n.id, m.name);
    return `<td>${x ? `<span class="ok">● Loaded</span>${x.pinned ? icon('pinned', 'pinned') : ''}` : m.nodes.includes(n.id) ? 'On disk' : '<span class="off">–</span>'}${s ? `<div class="num" title="Best ${rate(s.best)}, ${plural(s.answers, 'answer')}">${rate(s.typical)}${bar(s.typical / top)}</div>` : ''}</td>`;
  }).join('')}</tr>`).join('') || '<tr><td colspan="3" class="sub">No list read yet.</td></tr>';
}

function current() {
  const h = location.hash.slice(1);
  const machineRoute = /^machines(?:\/manage)?(?:\?|$)/.test(h) ? h.split('?')[0] : '';
  return {
    models: h === 'models',
    setup: session.user?.role === 'admin' && (h === 'setup' || h === 'setup-monitor' || h === 'nas-setup') ? h : '',
    infrastructure: session.user?.role === 'admin' && (machineRoute || /^(storage|nas(?:\/[\w.-]+)?)$/.test(h)) ? machineRoute || h : '',
    backends: /^backends(-|$)/.test(h) && session.user?.role === 'admin',
    settings: /^settings(-|$)/.test(h) ? h.slice(9) || 'servers' : undefined,
    node: h.startsWith('node-') ? fleet.nodes.find((n) => `node-${n.id}` === h) : undefined,
  };
}
function activePage(page) {
  for (const a of document.querySelectorAll('.top nav a')) {
    if (a.hash === page) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  }
}
let updateMachines;
function render() {
  if (!fleet) return;
  const { infrastructure } = current();
  if (infrastructure) {
    refreshHistory = undefined;
    if (drawn !== infrastructure) {
      drawn = infrastructure;
      const machines = infrastructure === 'machines' || infrastructure === 'machines/manage';
      const box = document.createElement('div');
      $('#main').replaceChildren(box);
      updateMachines = undefined;
      if (machines) {
        const id = new URLSearchParams(location.hash.split('?')[1]).get('id') || '';
        if (infrastructure === 'machines/manage') {
          box.id = 'machine-management';
          box.innerHTML = '<div class="head"><h1>Manage machines</h1><a class="btn">Overview</a></div><div id="section"></div>';
          const back = $('a', box);
          back.href = machineHref(id);
          void machinesView($('#section', box), dialog, id, selected => { back.href = machineHref(selected); });
        } else {
          box.id = 'machine-overview';
          updateMachines = machineOverview(box, fleet, dialog, id);
        }
      } else if (infrastructure === 'storage') {
        box.id = 'storage-overview';
        void storageView(box, () => fleet);
      } else {
        box.id = 'nas-dashboard';
        box.className = 'nas';
        box.insertAdjacentHTML('beforebegin','<a class="back" href="#storage">← Storage</a>');
        void nasDashboard(box, infrastructure.split('/')[1]);
      }
      activePage(machines ? '#machines' : '#storage');
    } else updateMachines?.(fleet);
    return;
  }
  updateMachines = undefined;
  if (/^#history(-|$)/.test(location.hash) || ['#availability', '#incidents'].includes(location.hash)) {
    const shape = JSON.stringify([location.hash.split('-')[0], fleet.historyDays, fleet.nodes.map((n) => [n.id, n.name])]);
    if (shape !== drawn) {
      drawn = shape;
      const page = location.hash.split('-')[0];
      refreshHistory = page === '#availability' ? availabilityView($('#main'), fleet)
        : page === '#incidents' ? incidentsView($('#main'), fleet, session.user?.role === 'admin', dialog)
        : historyView($('#main'), fleet, location.hash.slice(9));
      activePage(page);
    }
    return;
  }
  refreshHistory = undefined;
  const { models, node, settings, backends, setup } = current();
  const shape = backends ? 'backends' : setup ? location.hash : settings ? `settings ${settings} ${location.hash}` : models ? `models ${JSON.stringify(fleet.nodes.map(n => [n.id, n.name]))}` : node ? `node ${node.id} ${node.name} ${node.production} ${fleet.historyDays} ${node.online} ${node.hasNpu && node.npuUsable} ${node.commands} ${node.models.map((m) => `${m.name} ${m.launch.join(' ')}`)}` : `fleet ${fleet.nodes.map((n) => [n.id, n.name, JSON.stringify([n.group, n.tags]), n.production, n.online, n.hasNpu && n.npuUsable, !!n.gpuMemTotal, !!n.ramTotal])}`;
  if (shape !== drawn) {
    if (setup) {
      const container = document.createElement('div');
      container.id = setup === 'setup-monitor' ? 'setup' : setup;
      $('#main').replaceChildren(container);
      if (setup === 'nas-setup') {
        container.className = 'nas';
        void nasSetup(container);
      } else void setupView(container, setup === 'setup-monitor');
    } else if (backends) {
      // Give each visit a fresh mount so a late response or poll sees a detached view.
      $('#main').innerHTML = '<div class="head"><h1>Backends</h1></div><div id="backend-manager"></div>';
      void backendView($('#backend-manager'), ask, dialog, location.hash.slice('#backends-'.length));
    } else if (settings) void settingsView($('#main'), settings, () => fleet, session.user); else if (models) modelsView(); else if (node) nodeView(node); else fleetView();
    activePage(setup === 'nas-setup' ? '#storage' : backends ? '#backends' : settings ? '#settings' : models ? '#models' : '#fleet');
    drawn = shape;
    if (!setup && !backends && !settings && !models && !node) paintTimeline();
  }
  if (setup || backends) return;
  if (settings) paintSettings(fleet); else if (models) paintModels(); else if (node) paintNode(node); else paintFleet();
}

const get = async (path) => { const r = await fetch(path, { signal: AbortSignal.timeout(30000) }); if (!r.ok) throw new Error(`${path}: ${r.status}`); return r.json(); };
let refreshId = 0;
let fetching = null;
async function refresh() {
  if (fetching === location.hash) return;
  const id = ++refreshId;
  if (!fleet || paused) return;
  if (refreshHistory) return refreshHistory();
  if (updateMachines) return updateMachines.poll();
  const { models, node, settings, backends, setup } = current();
  if (setup || settings || backends || current().infrastructure) return;
  fetching = location.hash;
  try {
    const details = models ? get('api/models') : node
      ? Promise.all(['requests', 'commands'].map((x) => get(`api/${x}?node=${encodeURIComponent(node.id)}`)))
      : get('api/history');
    const readTypes = !models && session.user?.role === 'admin' && Date.now() - typesReadAt > 30000;
    const [measurements, result, types] = await Promise.all([get('api/speeds'), details,
      readTypes ? get('api/settings/machine-types').catch(() => ({})) : null]);
    if (paused || refreshId !== id || node?.id !== current().node?.id) return;
    if (types) { linkedTypes = types; typesReadAt = Date.now(); }
    speeds = measurements;
    if (models) catalog = result;
    else if (node) [requests, orders] = result;
    else { history = result; paintTimeline(); }
    render();
  } catch (e) { console.warn(e); }
  finally { if (id === refreshId) fetching = null; }
}
function take(snapshot) {
  if (paused) return;
  fleet = snapshot;
  for (const n of fleet.nodes) {
    const rows = meters.get(n.id) ?? [];
    if (n.online && n.lastSeen !== rows.at(-1)?.t) rows.push({ t: n.lastSeen, ...n.meters });
    meters.set(n.id, rows.filter((r) => fleet.t - r.t <= WINDOW));
  }
  render();
}

const system = matchMedia('(prefers-color-scheme: dark)');
function paintTheme() {
  const next = (document.documentElement.dataset.theme ?? (system.matches ? 'dark' : 'light')) === 'dark' ? 'light' : 'dark';
  const b = $('#theme');
  b.innerHTML = icon(next === 'light' ? 'sun' : 'moon');
  b.title = `Switch to the ${next} theme`;
  b.setAttribute('aria-label', b.title);
  b.onclick = () => { document.documentElement.dataset.theme = next; try { localStorage.setItem('theme', next); } catch { /* kept for this page only */ } paintTheme(); };
}
system.onchange = paintTheme;
paintTheme();
function paintPause() {
  const b = $('#pause');
  b.innerHTML = icon(paused ? 'play' : 'pause');
  b.title = paused ? 'Resume the figures' : 'Pause the figures';
  b.setAttribute('aria-label', b.title);
  b.onclick = () => { paused = !paused; paintPause(); if (!paused) void refresh(); };
}
paintPause();

/** The screen that stands before the console for this visitor, if any. */
function barrier() {
  if (location.hash === '#settings-machines') window.history.replaceState(window.history.state, '', '#machines/manage');
  if (location.hash === '#settings-backends') window.history.replaceState(window.history.state, '', '#backends');
  const { user, setup, openView } = session;
  if (setup) return 'setup';
  if (user?.mustChange) return 'change';
  return user || (openView && !/^#(login|settings)/.test(location.hash)) ? null : 'login';
}
async function start() {
  session = await get('api/session');
  const closed = barrier();
  addEventListener('hashchange', () => {
    // A modal belongs to the view that opened it, even when mounted under body.
    for (const modal of document.querySelectorAll('dialog[open]')) modal.close();
    drawn = '';
    modelSelection = {};
    linkedTypes = {};
    typesReadAt = 0;
    fetching = null;
    ++refreshId;
    if (barrier() !== closed) { location.reload(); return; }
    if (closed) return;
    requests = [];
    orders = { models: [], recent: [] };
    render();
    void refresh();
    scrollTo(0, 0);
  });
  if (closed) { gate(closed, closed === 'login' && session.openView); return; }
  const me = $('#me');
  me.hidden = false;
  me.innerHTML = icon('user');
  me.href = session.user ? '#settings-account' : '#login';
  me.title = session.user ? `${session.user.name}: your account` : 'Log in';
  me.setAttribute('aria-label', me.title);
  $('#tomachines').hidden = session.user?.role !== 'admin';
  $('#tonas').hidden = session.user?.role !== 'admin';
  $('#tobackends').hidden = session.user?.role !== 'admin';
  $('#tosettings').hidden = !session.user;
  const views = $('.top nav');
  if (session.user?.role === 'admin') {
    const add = document.createElement('a');
    add.className = 'btn main quick-add';
    add.href = '#setup';
    add.textContent = '+ Add';
    add.setAttribute('aria-label','Add infrastructure');
    views.after(add);
  }
  const glyphs = new Map([
    ['#fleet','system'],['#machines','bare-metal'],['#models','gpuMem'],['#backends','cpu'],
    ['#storage','disk'],['#availability','speed'],['#history','maintenance'],['#incidents','alert'],['#settings','engine'],
  ]);
  for (const link of views.querySelectorAll('a')) link.insertAdjacentHTML('afterbegin',icon(glyphs.get(link.hash)));
  try { for (const [id, rows] of Object.entries(await get('api/meters'))) meters.set(id, rows); } catch (e) { console.warn(e); }
  const stream = new EventSource('api/stream');
  stream.onopen = () => { $('#lost').hidden = true; };
  // The browser gives up only when it is refused: the session ended, so the login comes back.
  stream.onerror = () => { if (stream.readyState === EventSource.CLOSED) setTimeout(() => location.reload(), 2000); $('#lost').hidden = false; };
  stream.onmessage = (e) => { const first = !fleet; take(JSON.parse(e.data)); if (first) void refresh(); };
  setInterval(refresh, 5000);
}
start().catch((e) => { console.warn(e); $('#main').innerHTML = '<p class="bad">The console does not answer. Trying again…</p>'; setTimeout(() => location.reload(), 5000); });
