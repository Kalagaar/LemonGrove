const $ = (s, root = document) => root.querySelector(s);

/** Asks the console to do something; an ended session brings back the login. */
export async function send(method, path, body) {
  let r;
  try {
    r = await fetch(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) });
  } catch { throw new Error('The console does not answer'); }
  const answer = await r.json().catch(() => ({}));
  if (r.status === 401) location.reload();
  if (!r.ok) throw new Error(answer.error ?? `The console answered ${r.status}`);
  return answer;
}

const field = (label, name, type, complete, hint = '') => `<label>${label}<input name="${name}" type="${type}" required maxlength="200" autocomplete="${complete}"${name === 'name' ? ' autocapitalize="none" spellcheck="false"' : ''}${complete === 'new-password' ? ' minlength="10"' : ''}>${hint ? `<span class="sub">${hint}</span>` : ''}</label>`;
const twice = field('New password', 'password', 'password', 'new-password', 'At least 10 characters.') + field('Repeat it', 'again', 'password', 'new-password');
const SCREENS = {
  setup: { title: 'Create the first user', text: 'This user is an administrator and can add the others. The code is in the console\'s log, written when it started.', fields: field('Code from the log', 'code', 'text', 'off') + field('Name', 'name', 'text', 'username') + twice, button: 'Create and log in', send: (f) => ['POST', 'api/setup', { code: f.code, name: f.name, password: f.password }] },
  login: { title: 'Log in', text: '', fields: field('Name', 'name', 'text', 'username') + field('Password', 'password', 'password', 'current-password'), button: 'Log in', send: (f) => ['POST', 'api/login', { name: f.name, password: f.password }] },
  change: { title: 'Choose your password', text: 'The one you have was given to you by somebody else. Replace it to go on.', fields: field('Password you were given', 'current', 'password', 'current-password') + twice, button: 'Save and go on', send: (f) => ['PUT', 'api/account/password', { current: f.current, password: f.password }] },
};

/** Takes the whole page until the visitor may come in; then the page starts again from the beginning. */
export function gate(kind, back) {
  const s = SCREENS[kind];
  document.body.dataset.gate = kind;
  $('#main').innerHTML = `<form class="card fields gate"><img src="icon.svg" width="48" height="48" alt=""><div><h1>${s.title}</h1>${s.text ? `<p class="sub">${s.text}</p>` : ''}</div>${s.fields}<p class="said bad" role="alert"></p><button class="btn main">${s.button}</button>${back ? '<a class="sub" href="#fleet">Look without logging in</a>' : ''}${kind === 'login' ? '<details class="sub"><summary>Forgot the password?</summary>An administrator can give you a new one in Settings, Users. If you are the only one, run <code>src/recover.ts</code> where the console runs: the README tells how.</details>' : ''}</form>`;
  const form = $('.gate');
  const said = $('.said', form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    if ('again' in f && f.again !== f.password) { said.textContent = '▲ The two passwords are different'; form.elements.again.focus(); return; }
    const b = $('button', form);
    b.disabled = true;
    try {
      await send(...s.send(f));
      if (location.hash === '#login') history.replaceState(null, '', '#fleet');
      location.reload();
    } catch (err) { said.textContent = `▲ ${err.message}`; b.disabled = false; }
  };
  form.querySelector('input').focus();
}
