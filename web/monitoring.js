import { send } from './login.js';
import { scheduleForm } from './operations.js';

const metrics = {
  cpu: ['CPU (%)', 90, 80], gpu: ['GPU (%)', 95, 85], vram: ['GPU memory (%)', 90, 80],
  ram: ['RAM (%)', 85, 75], freeDisk: ['Free disk (GB)', 20, 25], queue: ['Queued requests', 10, 5],
  speed: ['Generation (tokens/s)', 15, 20], ttft: ['First token (s)', 5, 3], required: ['Missing required model', 0, 0],
};
const modes = { off: 'Monitor only', reload: 'Auto reload', pin: 'Auto reload & pin' };
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const options = (entries, held) => entries.map(([key, text]) => `<option value="${key}"${key === held ? ' selected' : ''}>${esc(text)}</option>`).join('');

export function policyList(servers) {
  return `<div class="sh later"><h2>Thresholds and recovery</h2></div>
    <ul class="card windows">${servers.map((s) => `<li class="window" data-id="${s.id}"><div><b>${esc(s.name)}</b>
    <div class="sub">${(s.policy?.rules ?? []).map((r) => metrics[r.metric][0]).join(' · ') || 'No custom thresholds'} · ${esc(modes[s.policy?.recovery?.mode ?? 'off'])}</div></div>
    <button class="btn" data-policy aria-label="Configure monitoring for ${esc(s.name)}">Configure</button></li>`).join('') || '<li>No servers yet.</li>'}</ul>`;
}

export function editPolicy(s, dialog, done) {
  const recovery = s.policy?.recovery;
  const canRecover = s.commands && s.requiredModels?.length;
  const d = dialog(`<form class="fields monitoring">
    <h2>${esc(s.name)} · Monitoring</h2>
    <p class="sub">Check a metric to add an alert. Set a recovery value to avoid repeated alerts near the threshold. A duration of zero alerts on the first reading.</p>
    <div>${Object.entries(metrics).map(([key, [title, threshold, clear]]) => {
      const r = s.policy?.rules.find((item) => item.metric === key);
      const low = threshold < clear;
      return `<div class="metric" data-metric="${key}"><label class="line"><input type="checkbox" name="enabled"${r ? ' checked' : ''}>${title}</label>
      <fieldset class="limits"${r ? '' : ' disabled hidden'}>
        ${key === 'required' ? '<span class="sub">Delay the default alert for each missing model.</span>' : `
        <label>${low ? 'Below' : 'Above'}<input type="number" name="threshold" required min="0" step="any" value="${r?.threshold ?? threshold}"></label>
        <label>Clear ${low ? 'at or above' : 'at or below'}<input type="number" name="clear" required min="0" step="any" value="${r?.clear ?? clear}"></label>`}
        <label>For (seconds)<input name="seconds" type="number" min="0" max="86400" required value="${r?.seconds ?? 0}"></label>
        <label>Between alerts (seconds)<input name="cooldown" type="number" min="0" max="86400" required value="${r?.cooldown ?? 0}"></label>
        <label>Severity<select name="severity">${options([['info','Info'],['warning','Warning'],['critical','Critical']], r?.severity ?? 'warning')}</select></label>
      </fieldset></div>`;
    }).join('')}</div>
    <label>Required model recovery<select name="mode"${canRecover ? '' : ' disabled'}>${options(Object.entries(modes), recovery?.mode ?? 'off')}</select></label>
    <div class="sub">${canRecover ? 'Applies to ' + esc(s.requiredModels.join(', ')) : 'Select required models and enable commands under Servers first.'}</div>
    <fieldset class="fields" data-auto>
      <label>Wait before recovery (seconds)<input name="delay" type="number" required min="10" max="86400" value="${recovery?.delay ?? 60}"></label>
      <label>Attempts per model per hour<input name="attempts" type="number" required min="1" max="5" value="${recovery?.attempts ?? 2}"></label>
      <p class="sub">Runs without a browser. Maintenance pauses it. Loads require one dedicated GPU with known free memory. A failed load can unload all resident models, even pinned ones.</p>
      <label class="line"><input type="checkbox" name="shared"${recovery?.shared ? ' checked' : ''}>Accept this risk and allow loads alongside other idle models</label>
      <label>Type ${esc(s.name)} to authorize automatic commands<input name="confirm" required autocomplete="off"></label>
    </fieldset>
    <div class="said bad" role="alert"></div>
    <div class="acts"><span class="gap"></span><button type="button" class="btn" data-cancel>Cancel</button><button class="btn main">Save monitoring</button></div></form>`);
  const form = d.querySelector('form');
  const f = form.elements;
  function show(fieldset, enabled) { fieldset.hidden = fieldset.disabled = !enabled; }
  for (const row of d.querySelectorAll('[data-metric]')) {
    row.querySelector('input').onchange = (e) => show(row.querySelector('fieldset'), e.target.checked);
  }
  f.mode.onchange = () => show(d.querySelector('[data-auto]'), f.mode.value !== 'off');
  f.mode.onchange();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const rules = [...form.querySelectorAll('[data-metric]')].flatMap((row) => {
      const group = row.querySelector('fieldset');
      if (group.disabled) return [];
      const inputs = group.elements;
      return [{ metric: row.dataset.metric, threshold: inputs.threshold?.valueAsNumber, clear: inputs.clear?.valueAsNumber,
        seconds: inputs.seconds.valueAsNumber, cooldown: inputs.cooldown.valueAsNumber, severity: inputs.severity.value }];
    });
    const body = { node: s.id, rules };
    if (f.mode.value !== 'off') Object.assign(body, { confirm: f.confirm.value, models: s.requiredModels, url: s.url,
      recovery: { mode: f.mode.value, delay: f.delay.valueAsNumber, attempts: f.attempts.valueAsNumber, shared: f.shared.checked } });
    const button = form.querySelector('.main');
    button.disabled = true;
    try {
      const result = await send('PUT', 'api/settings/policy', body);
      d.close();
      done(result);
    } catch (err) { d.querySelector('.said').textContent = err.message; button.disabled = false; }
  };
}

export async function backupPanel(box, ask) {
  const path = 'api/settings/backups';
  const display = ({ files, ...state }, message = '') => {
    if (!files) { box.textContent = 'Backups require a disk database. The demo is in memory.'; return; }
    box.innerHTML = `<div>Save a verified database copy on the server. Includes saved API keys and user accounts. Sessions are removed.</div>
      <div class="pick"><button class="btn main" data-backup>Create backup</button>
      ${files.length ? `<select aria-label="Backup">${options(files.map((name) => [name, (name.startsWith('auto-') ? 'Auto · ' : 'Manual · ') + new Date(Number(name.slice(-16, -3))).toLocaleString('en-GB')]))}</select>
      <button class="btn" data-restore>Restore to new file</button>` : ''}</div>
      <div class="sub">Keep up to 10 manual backups beside the database. Move older copies to protected storage.</div>
      <div role="status" class="said"></div><div data-schedule></div>`;
    scheduleForm(box.querySelector('[data-schedule]'), state);
    const status = box.querySelector('.said');
    status.textContent = message;
    const run = async (action, name) => {
      for (const b of box.querySelectorAll('button')) b.disabled = true;
      status.textContent = 'Copying and verifying…';
      try {
        const result = await send('POST', path, { action, name });
        display(result, action === 'backup' ? 'Saved and verified ' + result.target :
          'Restored to ' + result.target + '. Stop the console, set database in fleet.json to this file and restart to switch.');
      } catch (err) {
        status.textContent = err.message;
        for (const b of box.querySelectorAll('button')) b.disabled = false;
      }
    };
    box.querySelector('[data-backup]').onclick = () => run('backup');
    const restore = box.querySelector('[data-restore]');
    if (restore) restore.onclick = () => {
      const name = box.querySelector('select').value;
      ask('Restore ' + name + '?', 'Create a separate database. Your live database stays active. Commands, recovery, public viewing and automatic notifications start disabled in the restored copy.', 'Restore copy', () => run('restore', name));
    };
  };
  try { display(await send('GET', path)); } catch (e) { box.textContent = e.message; }
}
