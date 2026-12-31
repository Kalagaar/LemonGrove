import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Visitor } from './access.ts';
import { serverUrl } from './config.ts';
import { Refused, type Settings } from './settings.ts';
import type { Store } from './store.ts';

type Input = Record<string,unknown>;
type Row = { name:string; url:string; production:string; apiKey:string };
type Mode = 'monitor'|'adopt';
type Draft = { owner:string; revision:string; expires:number } & (
  { mode:Mode; rows:Omit<Row,'apiKey'>[] } | { step:number }
);
type Check = { error:string } | { name:string; url:string; production:string; version:string|null; models:number; id?:string };
type Plan = { token:string; expires:number; digest:string; eligible:boolean[] };
const maxRows = 10;

function read(raw:unknown):Row {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Refused('Invalid server details');
  const { name='',url,production='',apiKey='' } = raw as Input;
  if (typeof name !== 'string' || name.length>60 || typeof url !== 'string' || url.length>300 ||
      typeof production !== 'string' || production.length>80 || typeof apiKey !== 'string' || apiKey.length>500 ||
      Object.keys(raw).some(k=>!['name','url','production','apiKey'].includes(k))) throw new Refused('Invalid server details');
  return { name:name.trim(),url:url.trim(),production:production.trim(),apiKey:apiKey.trim() };
}

function address(value:string) {
  try {
    const url = serverUrl(value);
    if (new URL(url).origin !== url || /[?#@]/.test(value)) throw Error();
    return url;
  } catch { throw new Refused('Use a server address without credentials, path or query'); }
}

export class Setup {
  #settings:Settings;
  #store:Store;
  #plans = new Map<string,Plan>();
  #secret = randomBytes(32);
  constructor(settings:Settings, store:Store) {
    this.#settings = settings;
    this.#store = store;
  }

  #draft(input:Input, owner:string, mode?:Mode, rows?:Row[]) {
    const nas = typeof input.action==='string' && input.action.startsWith('nas-');
    const key = nas ? 'nasSetupDrafts' : 'setupDrafts';
    const stored = this.#store.setting<Draft[]>(key) ?? [];
    const live = stored.filter(d=>d.expires>Date.now());
    const current = live.find(d=>d.owner===owner);
    if (input.action==='load' || input.action==='nas-load') {
      if (live.length !== stored.length) this.#store.saveSettings({ [key]:live },Date.now(),[]);
      return { draft:current ?? null };
    }
    if ((current?.revision ?? null)!==input.revision) throw new Refused('Draft changed or expired. Reload setup');
    const others = live.filter(d=>d.owner!==owner);
    const base = { owner,revision:randomUUID(),expires:Date.now()+86_400_000 };
    if (input.action==='nas-save') {
      const step = input.step;
      if (typeof step!=='number' || !Number.isInteger(step) || step<0 || step>10) throw new Refused('Invalid NAS step');
      others.push({ ...base,step });
    } else if (mode && rows) {
      // Store only editable non-secret fields. Never retain credentials, test evidence or approvals.
      const safe = rows.map(({ name,url,production })=>({ name,url:url?address(url):'',production }));
      others.push({ ...base,mode,rows:safe });
    }
    if (others.length>100) throw new Refused('No draft space available');
    this.#store.saveSettings({ [key]:others },Date.now(),[]);
    return { draft:others.find(d=>d.owner===owner) ?? null };
  }

  async request(input:Input, v:Visitor, valid:()=>boolean) {
    const guard = () => {
      if (v.role!=='admin' || v.mustChange || !valid()) throw new Refused('Administrator session required');
    };
    guard();
    const { action,mode } = input;
    if (action==='review'||action==='acknowledge') {
      const {restored,servers,duplicates} = this.#settings.identityReview();
      if (action==='acknowledge') {
        if (!restored || restored!==input.restored || JSON.stringify(servers)!==JSON.stringify(input.servers))
          throw new Refused('Restored settings changed. Review the current server list again');
        this.#store.saveSettings({restoreReview:null},Date.now(),['Reviewed restored settings'],v.name);
      }
      const state = {restored:action==='review'?restored:null,servers,duplicates};
      return state;
    }
    if (action==='load'||action==='discard'||action==='nas-load'||action==='nas-save'||action==='nas-discard') return this.#draft(input,v.id);
    if ((mode!=='monitor' && mode!=='adopt') || !Array.isArray(input.rows) || !input.rows.length ||
        input.rows.length>(mode==='monitor'?1:maxRows)) throw new Refused('Check the setup mode and number of servers');
    const rows = input.rows.map(read);
    if (action==='save') return this.#draft(input,v.id,mode,rows);
    if (action!=='test' && action!=='preview' && action!=='confirm') throw new Refused('Unknown setup action');
    if (action==='test' && rows.length!==1) throw new Refused('Test one server at a time');
    const digest = createHmac('sha256',this.#secret).update(JSON.stringify([v.id,mode,rows])).digest('hex');
    const selected = new Set<number>();
    if (action==='confirm') {
      const plan = this.#plans.get(v.session);
      if (!plan || plan.token!==input.token || plan.expires<=Date.now() || plan.digest!==digest ||
          !Array.isArray(input.selected) || !input.selected.length || input.selected.length>rows.length)
        throw new Refused('Preview the current servers again');
      for (const i of input.selected) {
        if (!Number.isInteger(i) || !plan.eligible[i] || selected.has(i)) throw new Refused('Select only verified servers');
        selected.add(i);
      }
      this.#plans.delete(v.session);
    }

    const names = new Set<string>(), urls = new Set<string>();
    const checks: (Check|null)[] = await Promise.all(rows.map(async (row,i) => {
      if (action==='confirm' && !selected.has(i)) return null;
      try {
        const url = address(row.url), name = row.name.toLowerCase();
        if (!name && action!=='test') throw new Refused('Enter a server name before preview');
        if (names.has(name) || urls.has(url)) throw new Refused('Duplicate name or address in this batch');
        names.add(name);urls.add(url);
        const info = await this.#settings.probe(row);
        return { name:row.name,url,production:row.production,...info };
      } catch (e) { return { error:e instanceof Refused?e.message:'Server check failed' }; }
    }));
    guard();
    if (action==='preview') {
      const plan = { token:randomUUID(),expires:Date.now()+120000,digest,eligible:checks.map(c=>!!c && !('error' in c)) };
      for (const [id,p] of this.#plans) if (p.expires<=Date.now()) this.#plans.delete(id);
      if (this.#plans.size>=100) this.#plans.delete(this.#plans.keys().next().value!);
      this.#plans.set(v.session,plan);
      return { checks,token:plan.token,expires:plan.expires };
    }
    if (action==='confirm') {
      for (const i of selected) {
        const check = checks[i];
        if (!check || 'error' in check) continue;
        try { check.id = this.#settings.add(rows[i]!,v.name); }
        catch (e) {
          if (!(e instanceof Refused)) throw e;
          checks[i] = { error:e.message };
        }
      }
    }
    return { checks };
  }
}
