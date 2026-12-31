import { send } from './login.js';

const esc = v => String(v).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const date = t => t ? esc(new Date(t).toLocaleString()) : 'No report';
const gib = n => n == null ? 'Unknown' : (n / 2**30).toLocaleString('en-US',{maximumFractionDigits:2})+' GiB';
const table = rows => `<ul class="plan-table">${rows.join('')}</ul>`;

function appliances(sources) {
  return table(sources.map(s => `<li><strong>${esc(s.applianceId)}</strong>
    <span class="${s.status === 'Ready' ? 'ok' : 'warn'}">${esc(s.status)}</span>
    <span>${s.roots ?? '—'} roots · ${s.observations ?? '—'} entries</span><small>${date(s.at)}</small></li>`));
}

function overview({shares,sources}) {
  const pools = new Set(shares.map(s => JSON.stringify([s.applianceId,s.poolId])));
  const datasets = new Set(shares.map(s => JSON.stringify([s.applianceId,s.poolId,s.datasetId])));
  return `<div class="nas-grid"><div>Reporting appliances<b>${sources.filter(s => ['Ready','Partial'].includes(s.status)).length} / ${sources.length}</b></div>
    <div>Declared pools<b>${pools.size}</b></div><div>Datasets<b>${datasets.size}</b></div>
    <div>Physical capacity<b>Unknown</b></div></div>
    ${appliances(sources)}<p class="sub">Counts use fresh reports only. Shared roots can overlap. Mount sizes are never added to pool totals.</p>`;
}

export function sharesView(shares) {
  return shares.map(s => {
    const used = s.total ? Math.round((s.total-s.free)*100/s.total) : null;
    return `<article class="card"><div class="sh"><strong>${esc(s.applianceId)} / ${esc(s.poolId)} / ${esc(s.datasetId)}</strong>
      <span>${esc(s.protocols.join(' + '))}</span></div>
      <p>Root <b>${esc(s.rootId)}</b> · ${s.count} entries · ${s.skippedLinks} links skipped
      ${s.partial ? `<strong class="warn">Partial · ${esc(s.error)}</strong>` : ''}</p>
      ${used == null ? 'Mount capacity unknown' : `<progress aria-label="Mount used" max="100" value="${used}"></progress>
        ${gib(s.free)} available of ${gib(s.total)}`}
      <p class="sub">Filesystem as seen by this mount · ${date(s.at)}</p></article>`;
  }).join('') || '<p>No fresh shares reported.</p>';
}

export function reconciliation(rows) {
  if (!rows.length) return '<p>Save a shared folder mapping above to compare a node with a NAS root.</p>';
  return `<p class="sub">Directory names only. A matching name cannot confirm the mount, revision or file contents.
    Agents report one cache per node. Map a single shared root per node to compare it.</p>` +
    rows.map(r => {
      const c = r.comparison;
      const title = `${esc(r.node)} · ${esc(r.pool)}/${esc(r.root)} · ${esc(r.protocol)} · ${esc(r.mode)}`;
      if (!c) return `<p>${title} · <span class="warn">${esc(r.status)}</span></p>`;
      return `<details><summary>${title} · ${esc(r.status)} · ${c.count} entries</summary>
        <p class="sub">${esc(r.applianceId)} · Agent report ${date(r.at)} · Showing ${c.items.length} of ${c.count}</p>
        <div class="nas-stack">${table(c.items.map(i => `<li><strong>${esc(i.name || 'NAS only')}</strong>
          <details><summary>Directory ID</summary><code>${esc(i.id)}</code></details>
          <span>${esc(i.result)}</span><small>NAS snapshot<br>${esc(i.revision ?? 'Unknown')}</small></li>`))}</div></details>`;
    }).join('');
}

export function historyView(history) {
  return history.map(h => `<details><summary>${date(h.at)} · ${esc(h.who)} · Registry ${h.revision}</summary>
    ${appliances(h.sources)}</details>`).join('') || '<p>No recorded checks.</p>';
}

export async function nasView(box,revision) {
  box.className = 'nas';
  const request = action => send('POST','api/settings/nas',{action});
  let data;
  try { data = await request('list'); }
  catch (e) { box.textContent = e.message; return; }
  if (!box.isConnected) return;
  const enabled = !!data.configured.length;
  box.innerHTML = `<div class="sh"><h3>NAS companions</h3><a class="btn" href="#nas">NAS dashboard</a>
    <a class="btn" href="#nas-setup">NAS setup</a>
    <button class="btn main" data-scan ${enabled ? '' : 'disabled'}>Check inventory</button></div>
    <p class="sub">${enabled ? 'Read-only · Uses the saved registry and inventory agents. Checks run on demand.' :
    'No companions configured. Install the TrueNAS Custom App and set LEMON_GROVE_NAS on the console. See apps/truenas/README.md.'}</p>
    <div class="plan-actions">${['Overview','Shares','Reconcile','History'].map(t =>
      `<button type="button" class="btn" aria-pressed="false">${t}</button>`).join('')}</div>
    <p role="status"></p><div data-results></div>`;
  const scan = box.querySelector('[data-scan]'), status = box.querySelector('[role=status]');
  const tabs = box.querySelectorAll('[aria-pressed]');
  let tab = 'Overview', expiry;
  function paint() {
    const s = data.snapshot;
    for (const b of tabs) b.setAttribute('aria-pressed',String(tab === b.textContent));
    box.querySelector('[data-results]').innerHTML = tab === 'History' ? historyView(data.history) :
      !s ? (enabled ? `<p>${data.configured.map(esc).join(' · ')} · Check inventory to see current evidence.</p>` : '') :
      tab === 'Shares' ? sharesView(s.shares) : tab === 'Reconcile' ? reconciliation(s.comparisons) : overview(s);
  }
  for (const b of tabs) b.onclick = () => { tab = b.textContent; paint(); };
  scan.onclick = async () => {
    scan.disabled = true;
    clearTimeout(expiry);
    delete data.snapshot;
    paint();
    status.textContent = 'Checking read-only inventories…';
    const start = performance.now();
    try {
      data = await request('refresh');
      if (!box.isConnected) return;
      const s = data.snapshot;
      if (s.revision !== revision) {
        delete data.snapshot;
        status.textContent = 'Registry changed. Refresh storage.';
      } else {
        status.textContent = `Checked ${date(s.at)} · Registry ${revision}`;
        const oldest = Math.min(s.at,...s.shares.map(r=>r.at),...s.comparisons.map(r=>r.at ?? s.at));
        expiry = setTimeout(() => {
          delete data.snapshot;
          status.textContent = 'Snapshot expired. Check again or open History.';
          paint();
        },Math.max(0,300000-(s.at-oldest)-(performance.now()-start)));
        tab = 'Overview';
      }
    } catch (e) { status.textContent = e.message; }
    finally { scan.disabled = false; paint(); }
  };
  paint();
}
