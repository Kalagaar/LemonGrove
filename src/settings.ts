import type { Fleet } from './collector.ts';
import { Notifications } from './notifications.ts';
import { changeWindows, occurrence } from './maintenance.ts';
import { parsePolicy, type Policy } from './policy.ts';
import { ALERTS, checkAddresses, defaultAlerts, labels, limits, parseMachine, parseRequiredModels, serverUrl, type Alert, type Config, type ServerConfig } from './config.ts';
import type { Store } from './store.ts';

/** A change the page asked for that cannot be made; its message is for the person who asked. */
export class Refused extends Error {}
type Obj = Record<string, unknown>;
const MAX_SERVERS = 50;

export interface ServerView extends Omit<ServerConfig, 'apiKey' | 'apiKeyEnv'> { key: 'none' | 'saved' | 'environment'; choices: string[] }
export interface SettingsView { asOf: number; servers: ServerView[]; pollSeconds: number; historyDays: number; notifications: ReturnType<Notifications['view']>; changes: { t: number; what: string; who: string | null }[] }

export function profile(s: ServerConfig) {
  return {
    alerts: [...s.alerts].sort(), requiredModels: [...(s.requiredModels ?? [])].sort(),
    rules: [...(s.policy?.rules ?? [])].sort((a, b) => a.metric.localeCompare(b.metric)), deviation: s.deviation ?? 0,
  };
}
type Profile = ReturnType<typeof profile>;
type Template = Profile & { name: string };

/** What can be changed from the page. It lives in the console's database: the file only fills it the first time. */
export class Settings {
  #store: Store;
  #fleet: Fleet;
  #env: NodeJS.ProcessEnv;
  #servers: ServerConfig[];
  #pollSeconds: number;
  #historyDays: number;
  readonly fromFile: boolean;
  readonly notifications: Notifications;

  constructor(store: Store, fleet: Fleet, file: Config, env: NodeJS.ProcessEnv = process.env) {
    this.#store = store;
    this.#fleet = fleet;
    this.#env = env;
    const saved = store.setting<ServerConfig[]>('servers');
    this.fromFile = saved === null;
    if (this.fromFile) checkAddresses(file.servers);
    this.#servers = saved ?? file.servers;
    this.#pollSeconds = store.setting<number>('pollSeconds') ?? file.pollSeconds;
    this.#historyDays = store.setting<number>('historyDays') ?? file.historyDays;
    if (this.fromFile) this.#save(this.#servers.length ? [`Took ${this.#servers.length} server(s) from the configuration file`] : []);
    else this.#apply();
    this.notifications = new Notifications(fleet, env['LEMON_GROVE_WEBHOOK'], env['LEMON_GROVE_CHANNELS']);
  }

  identityReview() {
    const restored = this.#store.setting<number>('restoreReview');
    const servers = this.#servers.map(({id,name,url})=>({id,name,url}));
    const counts = new Map<string,number>();
    for (const {url} of servers) counts.set(url,(counts.get(url)??0)+1);
    const duplicates = servers.filter(s=>counts.get(s.url)!>1).map(s=>s.name);
    return {restored,servers,duplicates};
  }

  view(): SettingsView {
    const now = Date.now();
    return {
      asOf: now,
      servers: this.#servers.map(({ apiKey, apiKeyEnv, maintenance, ...s }) => ({
        ...s, choices: this.#fleet.nodes.find(n => n.state.id === s.id)?.requiredChoices() ?? [], key: apiKeyEnv ? 'environment' : apiKey ? 'saved' : 'none',
        maintenance: (maintenance ?? []).flatMap((w) => {
          const current = occurrence(w, now);
          return current ? [{ ...w, start: current.start }] : [];
        }).sort((a, b) => a.start - b.start),
      })),
      pollSeconds: this.#pollSeconds, historyDays: this.#historyDays, changes: this.#store.changes(20),
      notifications: this.notifications.view(),
    };
  }

  // Unregistered names are monitoring references only (including offline provisioning).
  // Recovery independently re-reads both catalogs before every load.
  #requirements(server: ServerConfig, names: string[] = []) {
    const node = this.#fleet.nodes.find(n => n.state.id === server.id);
    if (!node) return;
    const verified = new Set(node.requiredChoices());
    for (const name of names) {
      if (server.requiredModels?.includes(name) || verified.has(name)) continue;
      if (node.catalog.some(m => m.name === name) || node.state.models.some(m => m.name === name)) {
        throw new Refused('Unverified runtime for ' + name + '. Refresh model inventory');
      }
    }
  }

  revision = 0;

  templates(): Template[] { return this.#store.setting<Template[]>('templates') ?? []; }

  template(input: Obj, who: string): void {
    const name = typeof input['name'] === 'string' ? input['name'].trim() : '';
    if (!name || name.length > 60 || /[\r\n]/.test(name)) throw new Refused('Choose a template name of up to 60 characters');
    const list = this.templates();
    const found = list.find((x) => x.name.toLowerCase() === name.toLowerCase());
    const next = list.filter((x) => x !== found);
    const action = input['action'];
    if (action === 'save') {
      if (found) throw new Refused('This template already exists');
      if (list.length >= 50) throw new Refused('No more than 50 templates');
      next.push({ name, ...profile(this.#find(String(input['node'] ?? ''))) });
    } else if (action !== 'delete' || !found) throw new Refused('Unknown template or action');
    this.#store.saveSettings({ templates: next }, Date.now(), [(action === 'save' ? 'Saved' : 'Deleted') + ' template ' + name], who);
    this.revision++;
  }

  /** Prepare every target before committing any changes. Re-evaluate window times on confirmation. */
  batch(ids: string[], input: Obj, who?: string) {
    const now = Date.now();
    const template = this.templates().find((x) => x.name === input['template']);
    const updates = new Map<string, ServerConfig>();
    const rows = ids.map((id) => {
      const server = this.#find(id);
      const next = { ...server };
      const effects: string[] = [];
      const describe = (field: string, before: unknown, after: unknown) => {
        if (JSON.stringify(before) !== JSON.stringify(after)) effects.push(field + ' ' + JSON.stringify(before) + ' → ' + JSON.stringify(after));
      };
      try {
        switch (input['operation']) {
          case 'labels':
            if (input['group'] === undefined || input['tags'] === undefined) throw new Error('Specify a group and tags');
            delete next.group;
            delete next.tags;
            Object.assign(next, labels(input['group'], input['tags']));
            describe('Group', server.group ?? '', next.group ?? '');
            describe('Tags', server.tags ?? [], next.tags ?? []);
            break;
          case 'template':
          case 'required': {
            if (input['operation'] === 'template') {
              if (!template) throw new Error('Choose an existing template');
              next.alerts = template.alerts;
              next.deviation = template.deviation;
              next.policy = { ...server.policy, rules: template.rules };
              next.requiredModels = template.requiredModels;
            } else next.requiredModels = parseRequiredModels(input['requiredModels']);
            this.#requirements(server, next.requiredModels);
            const before = profile(server), after = profile(next);
            for (const key of Object.keys(before) as (keyof Profile)[]) describe(key, before[key], after[key]);
            if (JSON.stringify(before.requiredModels) === JSON.stringify(after.requiredModels)) {
              next.requiredModels = server.requiredModels;
            } else if (next.policy?.recovery) {
              next.policy = { rules: next.policy.rules };
              effects.push('Automatic recovery will be disabled');
            }
            break;
          }
          case 'maintenance': {
            if (!['start', 'end', 'schedule'].includes(String(input['action']))) throw new Error('Choose a maintenance action');
            const change = changeWindows(server.maintenance ?? [], input, now);
            next.maintenance = change.windows;
            effects.push(change.change);
            break;
          }
          default: throw new Error('Unknown batch operation');
        }
      } catch (e) { throw new Refused(server.name + ' · ' + (e instanceof Error ? e.message : 'Invalid operation')); }
      if (effects.length) updates.set(id, next);
      return { id, name: server.name, effects };
    });
    if (who && updates.size) {
      const servers = this.#servers.map((s) => updates.get(s.id) ?? s);
      const changes = rows.filter((r) => updates.has(r.id)).map((r) => 'Batch · ' + r.name + ' · ' + r.effects.join(' · '));
      this.#store.saveSettings({ servers }, now, changes, who);
      this.#servers = servers;
      this.revision++;
      this.#apply();
    }
    return rows;
  }

  maintenance(id: string, input: Obj, who: string): void {
    const server = this.#find(id);
    let update: ReturnType<typeof changeWindows>;
    try { update = changeWindows(server.maintenance ?? [], input, Date.now()); }
    catch (e) { throw new Refused(e instanceof Error ? e.message : 'Invalid window'); }
    this.#servers = this.#servers.map((s) => s === server ? { ...s, maintenance: update.windows } : s);
    this.#save([server.name + ' · ' + update.change], who);
  }

  policy(id: string, input: Obj, who: string): void {
    const server = this.#find(id);
    let policy: Policy;
    try { policy = parsePolicy(input); }
    catch (e) { throw new Refused(e instanceof Error ? e.message : 'Invalid policy'); }
    if (policy.recovery) {
      if (!server.commands || !server.requiredModels?.length) throw new Refused('Enable commands and choose required models first');
      if (input['confirm'] !== server.name || input['url'] !== server.url ||
          JSON.stringify(input['models']) !== JSON.stringify(server.requiredModels)) {
        throw new Refused('Review the server and required models, then type the server name to enable recovery');
      }
    }
    this.#servers = this.#servers.map((s) => s === server ? { ...s, policy } : s);
    this.#save([server.name + ' · Monitoring rules ' + (policy.rules.map((r) => r.metric).join(', ') || 'none') +
      ' · Recovery ' + (policy.recovery ? policy.recovery.mode + ', ' + policy.recovery.delay + 's delay, ' +
        policy.recovery.attempts + '/hour' + (policy.recovery.shared ? ', other idle models allowed' : '') : 'off')], who);
  }

  performance(input: Obj, who: string): void {
    const s = this.#find(String(input['node'] ?? ''));
    const { deviation, minutes, model, url, confirm } = input;
    if (typeof deviation !== 'number' || !Number.isInteger(deviation) || (deviation !== 0 && (deviation < 10 || deviation > 90))) {
      throw new Refused('Choose 10–90% deviation, or zero to disable alerts');
    }
    if (typeof minutes !== 'number' || ![0, 5, 15, 30, 60, 360, 1440].includes(minutes)) throw new Refused('Invalid check interval');
    const updated = { ...s, deviation };
    delete updated.synthetic;
    if (minutes) {
      const node = this.#fleet.nodes.find((n) => n.state.id === s.id);
      if (!s.commands || url !== s.url || confirm !== s.name || typeof model !== 'string' ||
          !node?.canCheck(model)) {
        throw new Refused('Enable commands, select a loaded chat model and confirm the server name');
      }
      updated.synthetic = s.synthetic?.model === model && s.synthetic.minutes === minutes
        ? s.synthetic : { model, minutes, since: Date.now() };
    }
    this.#servers = this.#servers.map((server) => server === s ? updated : server);
    this.#save([s.name + ' · Anomaly alerts ' + (deviation ? deviation + '%' : 'off') +
      ' · Synthetic checks ' + (updated.synthetic ? updated.synthetic.model + ' every ' + minutes + ' min' : 'off')], who);
  }

  notify(input: Obj, who: string): void {
    const enabled = input['enabled'];
    const minutes = input['muteMinutes'] ?? 0;
    if (typeof enabled !== 'boolean' || typeof minutes !== 'number' || ![0, 30, 60, 240].includes(minutes)) throw new Refused('Choose a notification mode');
    if (enabled && !this.notifications.view().configured) throw new Refused('Configure an HTTPS receiver in LEMON_GROVE_WEBHOOK or set LEMON_GROVE_CHANNELS and restart the console');
    this.notifications.configure(enabled, minutes, who);
  }

  add(input: Obj, who?: string): string {
    if (this.#servers.length >= MAX_SERVERS) throw new Refused(`No more than ${MAX_SERVERS} servers`);
    const s = this.#read(input);
    const stem = s.name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'server';
    let id = stem;
    for (let i = 2; this.#servers.some((x) => x.id === id) || this.#store.hasHistory(id); i++) id = `${stem}-${i}`;
    this.#servers = [...this.#servers, { ...s, id }];
    this.#save([`Added ${s.name} (${s.url})`], who);
    return id;
  }

  update(id: string, input: Obj, who?: string): void {
    const old = this.#find(id);
    const now = { ...this.#read(input, old), id };
    this.#requirements(old, now.requiredModels);
    const show = (v: unknown): string => (v === true ? 'on' : Array.isArray(v) ? v.join(', ') || 'none' : String(v ?? 'none'));
    const what = (['name', 'url', 'group', 'tags', 'machine', 'production', 'alerts', 'commands', 'backendCommands', 'modelDownloads', 'modelPlacement', 'modelVolume'] as const)
      .filter((k) => JSON.stringify(old[k]) !== JSON.stringify(now[k]))
      .map((k) => `${k === 'url' ? 'address' : k} from ${show(old[k])} to ${show(now[k])}`);
    if (old.apiKey !== now.apiKey || old.apiKeyEnv !== now.apiKeyEnv) what.push(now.apiKey ? 'API key replaced' : 'API key removed');
    if (old.policy?.recovery && !now.policy?.recovery) what.push('automatic recovery disabled');
    if (old.synthetic && !now.synthetic) what.push('synthetic checks disabled');
    if (JSON.stringify(old.requiredModels ?? []) !== JSON.stringify(now.requiredModels ?? [])) {
      what.push('required models from ' + JSON.stringify(old.requiredModels ?? []) + ' to ' + JSON.stringify(now.requiredModels ?? []));
    }
    if (!what.length) return;
    this.#servers = this.#servers.map((s) => (s.id === id ? now : s));
    this.#save([`Changed ${old.name}: ${what.join('; ')}`], who);
  }

  remove(id: string, who?: string): void {
    const old = this.#find(id);
    this.#servers = this.#servers.filter((s) => s.id !== id);
    this.#save([`Removed ${old.name} (${old.url})`], who);
    if (old.maintenance) this.#store.recordMaintenance(old.id, Date.now(), null);
  }

  order(ids: unknown, who?: string): void {
    if (!Array.isArray(ids) || ids.length !== this.#servers.length || new Set(ids).size !== ids.length) throw new Refused('The order must name every server once');
    this.#servers = ids.map((id) => this.#find(String(id)));
    this.#save(['Changed the order of the servers'], who);
  }

  console(input: Obj, who?: string): void {
    const what: string[] = [];
    const read = (key: 'pollSeconds' | 'historyDays', old: number): number => {
      const v = input[key];
      if (v === undefined || v === old) return old;
      const [min, max] = limits[key];
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Refused(`${key === 'pollSeconds' ? 'Seconds between readings' : 'Days of history'} must be a whole number from ${min} to ${max}`);
      what.push(`${key === 'pollSeconds' ? 'seconds between readings' : 'days of history'} from ${old} to ${v}`);
      return v;
    };
    const poll = read('pollSeconds', this.#pollSeconds);
    const days = read('historyDays', this.#historyDays);
    if (!what.length) return;
    this.#pollSeconds = poll;
    this.#historyDays = days;
    this.#save([`Changed ${what.join('; ')}`], who);
  }

  /** Reads a server that may not be saved yet. A key kept here goes only to the address it was saved for. */
  async probe(input: Obj): Promise<{ version: string | null; models: number }> {
    const old = typeof input['id'] === 'string' ? this.#servers.find((s) => s.id === input['id']) : undefined;
    const { url, apiKey, apiKeyEnv } = this.#read({ ...input, name: input['name'] || 'test' }, old, !input['name']);
    const key = this.#key({ apiKey, apiKeyEnv });
    try {
      const res = await fetch(`${url}/v1/health`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(5_000), redirect: 'error' });
      if (!res.ok) { await res.body?.cancel(); throw new Refused(res.status === 401 ? 'The server answers, but refuses the API key' : `The server answered ${res.status}: is it Lemonade?`); }
      const health = await res.json().catch(() => null) as Obj | null;
      if (typeof health?.['version'] !== 'string' || !Array.isArray(health['all_models_loaded'])) throw new Refused('Something answers at this address, but it is not Lemonade');
      return { version: health['version'], models: health['all_models_loaded'].length };
    } catch (e) {
      if (e instanceof Refused) throw e;
      const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : '';
      throw new Refused(e instanceof Error && e.name === 'TimeoutError' ? 'No answer within 5 seconds' : `Cannot reach it${cause ? `: ${cause}` : ''}`);
    }
  }

  #find(id: string): ServerConfig {
    const s = this.#servers.find((x) => x.id === id);
    if (!s) throw new Refused('This server is no longer in the list: reload the page');
    return s;
  }

  #read(input: Obj, old?: ServerConfig, unnamedProbe = false): Omit<ServerConfig, 'id'> {
    const text = (key: string, label: string, max: number): string => {
      const v = input[key] ?? '';
      if (typeof v !== 'string' || v.length > max) throw new Refused(`${label} must be a text of at most ${max} characters`);
      return v.trim();
    };
    const name = text('name', 'Name', 60);
    if (!name) throw new Refused('The server needs a name');
    if (!unnamedProbe && this.#servers.some((s) => s.name.toLowerCase() === name.toLowerCase() && s.id !== old?.id)) throw new Refused(`There is already a server called ${name}`);
    let url: string;
    let machine: ServerConfig['machine'];
    try {
      url = serverUrl(text('url', 'Address', 300));
      // Existing duplicate rows may still be renamed or corrected individually.
      if (url !== old?.url && this.#servers.some(s => s.id !== old?.id && s.url === url))
        throw new Refused('This server address is already registered');
      machine = input['machine'] ? parseMachine(input['machine']) : undefined;
    } catch (e) {
      throw e instanceof Refused ? e : new Refused(e instanceof Error ? e.message : String(e));
    }
    const production = text('production', 'Production use', 80);
    const given = input['alerts'] ?? old?.alerts ?? defaultAlerts(production);
    if (!Array.isArray(given) || given.some((a) => !ALERTS.includes(a))) throw new Refused('Unknown alert');
    const out: Omit<ServerConfig, 'id'> = { name, url, alerts: ALERTS.filter((a) => (given as Alert[]).includes(a)) };
    try { Object.assign(out, labels(input['group'] === undefined ? old?.group : input['group'], input['tags'] === undefined ? old?.tags : input['tags'])); }
    catch (e) { throw new Refused(e instanceof Error ? e.message : 'Invalid labels'); }
    if (old?.maintenance) out.maintenance = old.maintenance;
    const required = input['requiredModels'] === undefined ? old?.requiredModels : input['requiredModels'];
    if (required !== undefined) {
      try { out.requiredModels = parseRequiredModels(required); }
      catch (e) { throw new Refused(e instanceof Error ? e.message : 'Invalid required models'); }
    }
    if (machine) out.machine = machine;
    if (production) out.production = production;
    if (input['commands'] === undefined ? old?.commands : input['commands'] === true) out.commands = true;
    const key = text('apiKey', 'API key', 500);
    if (key) {
      if (!/^[\x21-\x7e]+$/.test(key)) throw new Refused('The API key holds characters that cannot be sent');
      out.apiKey = key;
    } else if (old && input['removeKey'] !== true && old.url === url) {
      // Kept only for the same address: a new address must not be able to collect the key of the old one.
      if (old.apiKey) out.apiKey = old.apiKey;
      if (old.apiKeyEnv) out.apiKeyEnv = old.apiKeyEnv;
    }
    const sameTarget = !old || (old.url === out.url && old.apiKey === out.apiKey && old.apiKeyEnv === out.apiKeyEnv &&
      old.production === out.production && old.name === out.name);
    if (sameTarget && (input['backendCommands'] === undefined ? old?.backendCommands : input['backendCommands'] === true)) {
      out.backendCommands = true;
    }
    const volume = input['modelVolume'] === undefined ? old?.modelVolume : text('modelVolume', 'Model volume', 48);
    if (volume && !/^[a-zA-Z0-9._-]+$/.test(volume)) throw new Refused('Use a simple volume ID without spaces');
    if (volume) out.modelVolume = volume;
    if (sameTarget) {
      for (const key of ['modelDownloads', 'modelPlacement'] as const) {
        if (input[key] === undefined ? old?.[key] : input[key] === true) out[key] = true;
      }
    }
    if (old?.deviation) out.deviation = old.deviation;
    if (old?.synthetic && out.commands && old.url === out.url && old.apiKey === out.apiKey &&
        old.apiKeyEnv === out.apiKeyEnv && old.production === out.production && old.name === out.name) out.synthetic = old.synthetic;
    if (old?.policy) {
      const unchanged = out.commands && old.url === out.url && old.apiKey === out.apiKey && old.apiKeyEnv === out.apiKeyEnv &&
        JSON.stringify(old.requiredModels) === JSON.stringify(out.requiredModels) && old.production === out.production;
      out.policy = unchanged ? old.policy : { rules: old.policy.rules };
    }
    return out;
  }

  #key(s: Pick<ServerConfig, 'apiKey' | 'apiKeyEnv'>): string | undefined { return s.apiKeyEnv ? this.#env[s.apiKeyEnv] : s.apiKey; }

  #save(what: string[], who?: string): void {
    this.#store.saveSettings({ servers: this.#servers, pollSeconds: this.#pollSeconds, historyDays: this.#historyDays }, Date.now(), what, who);
    this.revision++;
    this.#apply();
  }

  #apply(): void {
    this.#store.historyDays = this.#historyDays;
    this.#fleet.configure(this.#servers.map((s) => {
      const apiKey = this.#key(s);
      const { apiKey: _, ...rest } = s;
      return apiKey ? { ...rest, apiKey } : rest;
    }), this.#pollSeconds);
  }
}
