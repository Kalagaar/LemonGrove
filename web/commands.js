import { icon } from './icons.js';
import { send } from './login.js';
import { dialog } from './settings.js';

const $ = (s, root = document) => root.querySelector(s);
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const TYPES = [['llm', 'LLM'], ['embedding', 'Embedding'], ['reranking', 'Reranking'], ['transcription', 'Transcription'], ['tts', 'Speech'], ['image', 'Image']];
const TITLE = { load: 'Load a model on', unload: 'Unload from', pin: 'Pin in memory on', unpin: 'Unpin on' };
const YES = { load: 'Load', unload: 'Unload', pin: 'Pin in memory', unpin: 'Unpin' };

/** Tells what a command would do, as the server is now, and sends it only after a yes to exactly that. */
export async function commandDialog(node, action, model, done) {
  const d = dialog(`<form class="fields" autocomplete="off"><h2>${TITLE[action]} ${esc(node.name)}</h2>
    ${action === 'load' ? '<label>Model<select name="model" required><option value="">Reading the list…</option></select><span class="sub">Only downloaded models with a verified installed runtime.</span></label><label>Backend<select name="backend"><option value="">Server default</option></select></label>' : `<p class="who"><b>${esc(model)}</b></p>`}
    ${action === 'load' ? '<details data-options hidden><summary>Temporary llama.cpp options</summary><label>Context tokens per slot<input name="ctx_size" type="number" min="1" max="1048576" placeholder="Server default"></label><label>Parallel requests<input name="parallel_requests" type="number" min="1" max="32" placeholder="Server default"></label></details>' : ''}
    <div class="plan" aria-live="polite"></div>
    ${action === 'load' ? '<label class="line"><input type="checkbox" name="pinned"> Pin it: Lemonade does not unload it by itself</label>' : ''}
    <label data-confirm hidden><span>Type <b>${esc(node.name)}</b> to confirm: ${esc(node.production ?? '')} depends on this server</span><input name="confirm" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
    <p class="said bad" role="alert"></p>
    <div class="acts"><span class="gap"></span><button class="btn" type="button" data-cancel>Cancel</button><button class="btn ${action === 'unload' ? 'danger' : 'main'}" data-yes disabled>${YES[action]}</button></div></form>`);
  const form = $('form', d);
  const box = $('.plan', d);
  const yes = $('[data-yes]', d);
  const said = $('.said', d);
  const { model: list, pinned, confirm, backend } = form.elements;
  let plan = null;
  let asked = 0;
  const ready = () => { yes.disabled = !plan || plan.refusal !== null || (plan.confirm !== null && confirm.value.trim() !== plan.confirm); };
  async function look() {
    const mine = ++asked;
    plan = null;
    ready();
    const name = list ? list.value : model;
    if (!name) { box.innerHTML = ''; return; }
    box.innerHTML = '<p class="sub">Looking at the server…</p>';
    const options = {};
    for (const field of d.querySelectorAll('[data-options]:not([hidden]) input')) {
      if (field.value) options[field.name] = field.value;
    }
    let found;
    try { found = await send('GET', `api/plan?${new URLSearchParams({ node: node.id, action, model: name, backend: backend?.value ?? '', ...options })}`); } catch (e) { found = { refusal: e.message, effects: [], warnings: [], confirm: null }; }
    if (mine !== asked) return; // another model was chosen meanwhile
    plan = found;
    const lines = (items, ic) => items.map((x) => `<li>${icon(ic)}<span>${esc(x)}</span></li>`).join('');
    box.innerHTML = plan.refusal ? `<ul class="risk">${lines([plan.refusal], 'alert')}</ul>` : `<ul>${lines(plan.effects, 'play')}</ul>${plan.warnings.length ? `<ul class="risk">${lines(plan.warnings, 'alert')}</ul>` : ''}`;
    $('[data-confirm]', d).hidden = plan.refusal !== null || plan.confirm === null;
    ready();
  }
  confirm.oninput = ready;
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (yes.disabled) return;
    yes.disabled = true;
    said.textContent = '';
    try {
      await send('POST', 'api/commands', { node: node.id, action, model: plan.model, backend: plan.backend, options: plan.options, unloads: plan.unloads, warnings: plan.warnings, confirm: confirm.value.trim(), ...(pinned && { pinned: pinned.checked }) });
    } catch (err) {
      await look();
      said.textContent = `▲ ${err.message}`;
      return;
    }
    d.close();
    void done();
  };
  if (!list) { await look(); return; }
  let models = [];
  try { ({ models } = await send('GET', `api/commands?node=${encodeURIComponent(node.id)}`)); } catch (e) { said.textContent = `▲ ${e.message}`; }
  const other = models.filter((m) => !TYPES.some(([t]) => t === m.type));
  const group = (label, items) => (items.length ? `<optgroup label="${label}">${items.map((m) => `<option value="${esc(m.name)}">${esc(m.name)}${m.sizeGb === null ? '' : ` (${m.sizeGb.toFixed(1)} GB)`}</option>`).join('')}</optgroup>` : '');
  list.innerHTML = `<option value="">${models.length ? 'Choose a model' : 'No verified models. Refresh the server catalog.'}</option>${TYPES.map(([t, label]) => group(label, models.filter((m) => m.type === t))).join('')}${group('Other', other)}`;
  list.onchange = () => {
    const choice = models.find((m) => m.name === list.value);
    const advanced = $('[data-options]', d);
    advanced.hidden = choice?.recipe !== 'llamacpp' || choice.type !== 'llm';
    for (const field of advanced.querySelectorAll('input')) field.value = '';
    pinned.checked = choice?.pinned ?? false;
    backend.replaceChildren(new Option('Server default', ''), ...(choice?.backends ?? []).map((b) => new Option(b, b)));
    void look();
  };
  backend.onchange = look;
  for (const field of d.querySelectorAll('[data-options] input')) {
    field.oninput = () => { asked++; plan = null; ready(); };
    field.onchange = look;
  }
  list.focus();
}
