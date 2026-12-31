import { send } from './login.js';

const call = body => send('POST','api/settings/setup',body);
const esc = value => String(value).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const date = ms => new Date(ms).toLocaleString();
export async function setupNotice(root) {
  try {
    const review=await send('GET','api/settings/setup-notice');
    if (!root.isConnected) return;
    if (review.restored||review.duplicates) {
      const a=document.createElement('a');
      a.href='#setup';
      a.className='btn';
      a.textContent=review.restored?'Review restored settings':'Review duplicate addresses';
      root.prepend(a);
    }
  } catch { /* The full setup page reports errors and offers a retry. */ }
}
const title = mode => mode==='monitor'?'Monitor only':'Adopt existing servers';

export async function setupView(root, monitor=false) {
  const get = selector => root.querySelector(selector);
  const all = selector => [...root.querySelectorAll(selector)];
  let draft, nas, machines, mode, token, busy=false, resumed=false, reviewState;
  root.innerHTML = '<a class="back" href="#fleet">← Fleet</a><div class="head"><h1>Fleet setup</h1></div><div role="status">Reading setup…</div><div data-body></div>';
  const content = get('[data-body]');
  function notice(text='',bad=false) {
    get('[role=status]').textContent=text;
    get('[role=status]').className=bad?'bad':'sub';
  }
  async function run(fn) {
    if (busy) return;
    busy=true;
    content.inert=true;
    try { await fn(); }
    catch (error) { notice(error.message,true); }
    finally { busy=false;content.inert=false; }
  }
  function home() {
    token=null;
    notice('Choose a starting point. You can return here from Fleet at any time.');
    content.innerHTML=`
      ${reviewState?.duplicates.length?`<div class="card fields"><h2>Duplicate addresses</h2>
        <p class="warn">${reviewState.duplicates.map(esc).join(', ')} · Fleet totals can count the same server more than once.
        Review addresses and history before editing. Existing records have been kept.</p>
        <a href="#settings-servers">Review servers</a></div>`:''}
      ${reviewState?.restored?`<div class="card fields" data-restore><h2>Review restored settings</h2>
        <p>Restored ${esc(date(reviewState.restored))}. Check each server identity against your records.
        This checklist only records an administrator acknowledgement. It grants no permissions.</p>
        ${reviewState.servers.map(s=>`<label class="line"><input type="checkbox">${esc(s.name)} · ${esc(s.url)}</label>`).join('')}
        <div class="acts"><a href="#settings-machines">Agents and certificates</a><a href="#settings-storage">Storage mappings</a></div>
        <label class="line"><input type="checkbox">I reviewed the applicable credentials, storage, notifications and automation settings.</label>
        <div><button class="btn" disabled data-ack>Complete review</button></div></div>`:''}
      ${draft?`<div class="card fields"><h2>${title(draft.mode)} · Saved draft</h2>
      <p class="sub">${draft.rows.length} server(s) · Expires ${esc(date(draft.expires))}. Re-enter any API keys and test again.</p>
      <div class="acts"><button class="btn main" data-resume>Resume draft</button><button class="btn" data-discard>Discard draft</button></div></div>`:''}
      ${machines===null?'<p class="sub">Machine registry unavailable. Check Machines to see pending links.</p>':
        machines.length?`<div class="card fields"><h2>Machines without a current instance link</h2>
          ${machines.map(m=>`<div><b>${esc(m.name)}</b> · ${esc(m.os)} · ${esc(m.kind)} · ${m.links.length?'Review changed or missing endpoint':'No instance linked'}</div>`).join('')}
          <a href="#settings-machines">Review machine links</a></div>`:''}
      <div class="setup-grid">
        <article class="card fields"><h2>Start with a machine</h2>
        <p>Register bare metal, a VM or a container before Lemonade is installed. In Machines, choose Add machine to register or connect an agent.</p>
        <p class="sub">Install Lemonade separately, then return here to connect it.</p>
        <a class="btn" href="#machines">Register a machine</a></article>
        <article class="card fields"><h2>Adopt existing servers</h2>
        <p>Check up to ten existing Lemonade servers. Choose which ones to add and retry individual failures.</p>
        <p class="sub">Start with monitoring. Link machines and review permissions separately.</p>
        <button class="btn main" data-start="adopt">Adopt existing servers</button></article>
        <article class="card fields"><h2>Monitor only</h2>
        <p>Add one server for read-only monitoring without installing or pairing an agent.</p>
        <button class="btn" data-start="monitor">Monitor only</button></article>
        <article class="card fields"><h2>Start with storage</h2>
        <p>Review NAS inventory before adding servers. Confirm node mappings separately.</p>
        <a class="btn" href="#nas-setup">${nas?'Resume NAS setup':'Set up NAS'}</a></article>
      </div>`;
    for (const b of all('[data-start]')) b.onclick=()=>edit(b.dataset.start);
    if (get('[data-restore]')) {
      get('[data-restore]').onchange=()=>{get('[data-ack]').disabled=!!get('[data-restore] input:not(:checked)');};
      get('[data-ack]').onclick=()=>run(async()=>{
        reviewState=await call({action:'acknowledge',restored:reviewState.restored,servers:reviewState.servers});
        home();
        notice('Review recorded. No permissions changed.');
      });
    }
    if (draft) {
      get('[data-resume]').onclick=()=>edit(draft.mode,draft.rows);
      get('[data-discard]').onclick=()=>run(async()=>{
        if (!confirm('Discard this saved server draft?')) return;
        await call({action:'discard',revision:draft.revision});
        draft=null;home();
      });
    }
  }
  const rows = () => all('[data-row]').map(box=>Object.fromEntries([...box.querySelectorAll('input')].map(i=>[i.name,i.value])));
  function invalidate() {
    token=null;
    get('[data-review]').replaceChildren();
    notice();
  }
  function row(values={}) {
    const box=document.createElement('div');
    box.className='card fields';
    box.dataset.row='';
    box.innerHTML=`<div class="setup-grid">
      <label>Server name<input name="name" maxlength="60" required></label>
      <label>Address<input name="url" maxlength="300" required placeholder="server.example.org:13305"></label>
      <label>Production use (optional)<input name="production" maxlength="80" placeholder="Leave empty for non-production"></label>
      <label>API key (optional)<input name="apiKey" type="password" maxlength="500" autocomplete="off"></label>
      </div><div class="acts"><button class="btn" data-test>Test server</button>
      ${mode==='adopt'?'<button class="btn" data-remove>Remove row</button>':''}<span class="sub" data-result></span></div>`;
    for (const input of box.querySelectorAll('input')) input.value=values[input.name]??'';
    const result=box.querySelector('[data-result]');
    box.oninput=()=>{ invalidate();result.textContent=''; };
    box.querySelector('[data-test]').onclick=()=>run(async()=>{
      invalidate();result.textContent='Checking…';
      const {checks:[check]}=await call({action:'test',mode,rows:[rows()[all('[data-row]').indexOf(box)]]});
      result.className=check.error?'bad':'ok';
      result.textContent=check.error||'Lemonade '+check.version+' · '+check.models+' loaded';
    });
    if (mode==='adopt') box.querySelector('[data-remove]').onclick=()=>{
      box.remove();invalidate();limits();
    };
    get('[data-rows]').append(box);
    limits();
  }
  function limits() {
    const count=all('[data-row]').length;
    if (mode==='adopt') get('[data-add]').disabled=count>=10;
    for (const b of all('[data-remove]')) b.disabled=count===1;
  }
  async function save(values) {
    const reply=await call({action:values.length?'save':'discard',mode,revision:draft?.revision??null,
      rows:values.map(({name,url,production})=>({name,url,production}))});
    draft=reply.draft;
    resumed=!!draft;
  }
  function edit(choice,saved) {
    mode=choice;resumed=!!saved;token=null;
    notice();
    content.innerHTML=`<div class="fields">
      <div class="acts"><button class="btn" data-home>Setup options</button><h2>${title(mode)}</h2></div>
      <p>Use a hostname, IP address or HTTP(S) origin. Bare names use port 13305. Only test servers you trust. Use HTTPS with API keys.</p>
      <p class="sub">Production use marks protected workloads. API keys are sent to the specified server for testing and saved only with confirmed servers. Drafts keep names, addresses and production labels for 24 hours. Keep secrets out of these fields.</p>
      ${mode==='adopt'?`<details class="card"><summary>Paste addresses</summary>
      <label class="fields">One address per line<textarea data-paste rows="4" maxlength="3020" autocomplete="off" spellcheck="false"></textarea></label>
      <p class="sub">Up to ten servers in total. Addresses only, without credentials or paths. Review the suggested names before testing.</p>
      <button class="btn" data-import>Add addresses</button></details>`:''}
      <div data-success></div><div data-rows class="fields"></div>
      <div class="acts">${mode==='adopt'?'<button class="btn" data-add>Add another server</button>':''}
      <button class="btn" data-save>Save draft</button><button class="btn main" data-preview>Preview servers</button></div>
      <div data-review></div></div>`;
    for (const values of saved??[{}]) row(values);
    get('[data-home]').onclick=()=>{if(confirm('Leave this form? Only explicitly saved details can be resumed.'))home();};
    if (mode==='adopt') get('[data-import]').onclick=()=>{
      const area=get('[data-paste]');
      const lines=area.value.split(/\r?\n/).map(s=>s.trim()).filter(Boolean);
      const empty=all('[data-row]').filter(box=>[...box.querySelectorAll('input')].every(i=>!i.value));
      if (!lines.length || lines.length+rows().length-empty.length>10) return notice('Enter addresses for up to ten servers in total.',true);
      const names=new Set(rows().map(r=>r.name.trim().toLowerCase()));
      const entries=[];
      for (const url of lines) {
        try {
          if (url.length>300 || /[\s@?#\\]/.test(url)) throw Error();
          const full=/^https?:\/\//i.test(url)?url:'http://'+url;
          const parsed=new URL(full);
          if (!/^https?:\/\/[^/]+\/?$/i.test(full) || parsed.pathname!=='/' || parsed.password || parsed.username) throw Error();
          const stem=parsed.hostname.slice(0,55);
          let name=stem;
          for(let i=2;names.has(name.toLowerCase());i++)name=stem+' '+i;
          names.add(name.toLowerCase());
          entries.push({name,url});
        } catch {return notice('Use one address per line without credentials, paths or query parameters.',true);}
      }
      invalidate();
      empty.forEach(box=>box.remove());
      for (const entry of entries) row(entry);
      area.value='';
      area.closest('details').open=false;
      notice('Addresses added. Review the names and production use. No checks have run.');
    };
    if (mode==='adopt') get('[data-add]').onclick=()=>{invalidate();row();all('[data-row]').at(-1).querySelector('input').focus();};
    get('[data-save]').onclick=()=>run(async()=>{
      if (draft&&!resumed&&!confirm('Replace your previous server draft?')) return;
      await save(rows());notice('Draft saved until '+date(draft.expires)+'. API keys excluded.');
    });
    get('[data-preview]').onclick=()=>run(preview);
  }
  async function preview() {
    invalidate();
    notice('Checking each server…');
    const plan=await call({action:'preview',mode,rows:rows()});
    token=plan.token;
    notice();
    const review=get('[data-review]');
    review.innerHTML=`<div class="card fields"><h2>Review servers</h2>
      <p>Monitoring only. No commands, backend changes, downloads, placement or agent access. No existing server will be updated.</p>
      ${plan.checks.map((c,i)=>c.error?`<p class="bad">Row ${i+1} · ${esc(c.error)}</p>`:
        `<label class="line"><input type="checkbox" data-pick value="${i}"><span>${esc(c.name)} · ${esc(c.url)} · Lemonade ${esc(c.version)} · ${c.models} loaded · ${c.production?'Production: '+esc(c.production):'Non-production'}</span></label>`).join('')}
      <p class="sub">Select verified servers to recheck and save by ${esc(date(plan.expires))}. Fix other rows and preview again.</p>
      <div><button class="btn main" data-confirm disabled>Confirm selected</button></div></div>`;
    review.onchange=()=>{get('[data-confirm]').disabled=!get('[data-pick]:checked');};
    get('[data-confirm]').onclick=()=>run(confirmRows);
    review.scrollIntoView({block:'nearest'});
  }
  async function confirmRows() {
    const selected=all('[data-pick]:checked').map(i=>Number(i.value));
    const values=rows();
    const ticket=token;
    invalidate();
    notice('Rechecking selected servers…');
    const {checks}=await call({action:'confirm',mode,rows:values,selected,token:ticket});
    const remaining=[];
    const added=[];
    all('[data-row]').forEach((box,i)=>{
      const result=checks[i];
      if (result?.id) {added.push(result);box.remove();return;}
      remaining.push(values[i]);
      if (result?.error) { const msg=box.querySelector('[data-result]');msg.className='bad';msg.textContent=result.error; }
    });
    const success=get('[data-success]');
    if (added.length) {
      success.className='card fields';
      success.insertAdjacentHTML('beforeend',`<p class="ok">Monitoring enabled · ${added.map(c=>`<a href="#node-${esc(c.id)}">${esc(c.name)}</a>`).join(', ')}</p>
        <div class="acts"><a class="btn" href="#fleet">View fleet</a><a class="btn" href="#machines">Link to a machine</a>
        <a class="btn" href="#setup" data-again>Setup options</a></div>`);
      for (const a of all('[data-again]')) a.onclick=e=>{e.preventDefault();home();};
    }
    limits();
    if (!remaining.length) {
      get('[data-rows]').nextElementSibling.hidden=true;
      get('[data-home]').hidden=true;
    }
    notice(remaining.length?'Remaining rows were not added. Correct or select them and preview again.':'Setup complete. Monitoring is read-only.');
    if (resumed && added.length) {
      try { await save(remaining); }
      catch { notice('Saved servers are active. Draft cleanup failed. Reload setup before resuming.',true); }
    }
    root.scrollIntoView({block:'start'});
  }
  await run(async()=>{
    const [servers,storage,review,registry]=await Promise.all([call({action:'load'}),call({action:'nas-load'}),call({action:'review'}),
      send('POST','api/settings/machines',{action:'list'}).catch(()=>null)]);
    machines=registry?registry.rows.filter(m=>!m.links.some(l=>registry.instances.some(n=>n.node===l.node&&n.endpoint===l.endpoint))):null;
    draft=servers.draft;nas=storage.draft;reviewState=review;home();
    if(monitor)edit('monitor');
  });
}
