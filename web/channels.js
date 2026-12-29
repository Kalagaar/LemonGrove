import { send } from './login.js';

const esc = (v) => String(v).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export function channelList({ channels, invalid }) {
  return `${invalid ? '<p class="bad">Some channels are invalid. Check LEMON_GROVE_CHANNELS and restart.</p>' : ''}
    ${channels.length ? `<ul class="card windows">${channels.map((c) => `<li class="window"><div><b>${esc(c.id)}</b> · ${esc(c.type)}
      <div class="sub">${c.enabled ? c.minimum + ' and above · ' + (c.nodes.length ? esc(c.nodes.join(', ')) : 'All servers') : 'Disabled'}
      ${c.afterMinutes ? ' · Escalate after ' + c.afterMinutes + ' min' : ''}</div>
      ${c.last ? `<div class="${c.last.ok ? 'ok' : 'bad'}">${c.last.ok ? 'Delivered' : 'Failed'} · ${c.last.status ?? 'Connection error'} · ${new Date(c.last.t).toLocaleString('en-GB')}</div>` : ''}</div>
      <div class="acts"><button class="btn" data-route="${esc(c.id)}">Routing</button>
      <button class="btn" data-test-channel="${esc(c.id)}">Send test</button></div></li>`).join('')}</ul>` : ''}`;
}

export function editChannel(c, servers, dialog, done) {
  const d = dialog(`<form class="fields"><h2>${esc(c.id)} · Delivery</h2>
    <label class="line"><input type="checkbox" name="enabled"${c.enabled ? ' checked' : ''}>Enable this channel</label>
    <label>Minimum severity<select name="minimum">${['info', 'warning', 'critical'].map((k) =>
      `<option value="${k}"${k === c.minimum ? ' selected' : ''}>${k}</option>`).join('')}</select></label>
    <label>Escalation delay (minutes)<input name="delay" type="number" min="0" max="10080" value="${c.afterMinutes}" required>
      <span class="sub">Zero sends immediately. A delay sends only if the incident is still open and unacknowledged.</span></label>
    <label class="line"><input type="checkbox" name="all"${c.nodes.length ? '' : ' checked'}>All servers, including new ones</label>
    <fieldset class="pick"><legend>Selected servers</legend>${servers.map((s) =>
      `<label><input type="checkbox" name="node" value="${s.id}"${c.nodes.includes(s.id) ? ' checked' : ''}><span>${esc(s.name)}</span></label>`).join('')}</fieldset>
    <div class="sub">Automatic delivery also requires global notifications to be on.</div>
    <div role="alert" class="bad"></div><div class="acts"><span class="gap"></span><button class="btn" type="button" data-cancel>Cancel</button><button class="btn main">Save routing</button></div></form>`);
  const form = d.querySelector('form'), f = form.elements;
  f.all.onchange = () => { form.querySelector('fieldset').disabled = form.querySelector('fieldset').hidden = f.all.checked; };
  f.all.onchange();
  form.onsubmit = async (e) => {
    e.preventDefault();
    const nodes = new FormData(form).getAll('node');
    try {
      if (!f.all.checked && !nodes.length) throw new Error('Choose at least one server');
      const result = await send('PUT', 'api/settings/channels', { id: c.id, nodes, enabled: f.enabled.checked,
        minimum: f.minimum.value, afterMinutes: f.delay.valueAsNumber });
      d.close();
      done(result);
    } catch (e) { d.querySelector('[role=alert]').textContent = e.message; }
  };
}
