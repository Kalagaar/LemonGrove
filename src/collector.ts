import { checkpoints } from './checkpoints.ts';
import type { Route } from './placement.ts';
import { repositories } from './agent-client.ts';
import { createHash } from 'node:crypto';
import { request as plainRequest } from 'node:http';
import { newestVersion, warnings, type Warning } from './alerts.ts';
import { Thresholds, type Performance } from './policy.ts';
import { ModelSignals, type Kind } from './performance.ts';
import { infer } from './inference.ts';
import { maintenanceState } from './maintenance.ts';
import { request as secureRequest } from 'node:https';
import type { Config, ServerConfig } from './config.ts';
import { parsePrometheus, type Sample } from './prometheus.ts';
import { compatibility, requirement, running, runtimeWorkloads, workloadLabels } from './hardware.ts';
import { backendCatalog, engineOf, readSpecs } from './specs.ts';
import type { Store } from './store.ts';
import type { CatalogModel, LoadedModel, Meters, NodeState, Progress } from './types.ts';

type Obj = Record<string, any>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null);

const NO_METERS: Meters = { cpu: null, gpu: null, npu: null, gpuMem: null, ram: null, tps: null, read: null, requests: null };
/** Adds up what is known; null when there are values to know and none is told. */
const total = (values: (number | null)[]): number | null => { const known = values.filter((v) => v !== null); return values.length && !known.length ? null : known.reduce((a, b) => a + b, 0); };
const SLOW_MS = 5 * 60_000;
const OFFLINE_RETRY_MS = 10_000;
const TIMEOUT_MS = 5_000;
/** Lemonade's own default for `evict_idle_timeout`. */
const DEFAULT_IDLE_UNLOAD_S = 300;
/** Lemonade answers /v1/slots for these backends only; for the others it logs an error. */
const HAS_SLOTS = new Set(['llamacpp', 'strata']);
const SECRET = /key|token|secret|password/i;

/** Hides the value of command-line options whose name suggests a secret. */
export function maskCommand(args: string[]): string[] {
  return args.map((a, i) => {
    const eq = a.indexOf('=');
    if (a.startsWith('-') && eq > 0 && SECRET.test(a.slice(0, eq))) return `${a.slice(0, eq)}=***`;
    const before = args[i - 1];
    return before?.startsWith('-') && !before.includes('=') && SECRET.test(before) && !a.startsWith('-') ? '***' : a;
  });
}

/** How much a counter grew. It starts again from zero when its process does. */
export const growth = (before: number, now: number): number => (now >= before ? now - before : now);

export function readProgress(slots: unknown): Progress | null {
  const s = list(slots).map(obj).find((x) => x['is_processing'] === true);
  if (!s) return null;
  const written = num(obj(list(s['next_token'])[0] ?? s['next_token'])['n_decoded']) ?? 0;
  const promptTokens = num(s['n_prompt_tokens']) ?? 0;
  const promptDone = Math.min(promptTokens, (num(s['n_prompt_tokens_processed']) ?? 0) + (num(s['n_prompt_tokens_cache']) ?? 0));
  return { phase: written > 0 ? 'writing' : 'reading', promptTokens, promptDone, written };
}

/** A model in a server's memory, as far as making room for another one is concerned. */
export interface Resident { requiredBackend?: string | null; backend?: string; name: string; type: string; recipe: string; device: string; pinned: boolean; busy: boolean; ready?: boolean; lastUse: number; /** Kept by Lemonade for its own routing, in places of its own. */ helper: boolean }
export interface OnDisk { requiredBackend?: string | null; workloads?: string[]; name: string; type: string; sizeGb: number | null; recipe: string; npu: boolean; /** Its saved options pin it. */ pinned: boolean; loadable: boolean }
/** Models that load nothing by themselves, or something else. */
const NOT_LOADABLE = /^(collection\.|cloud$)/;

interface Seen { lastUse: number | null; usedAt: number | null; promptTokens: number | null }

export class NodeCollector {
  readonly readings = { lastAttempt: null as number | null, failures: 0, consecutive: 0 };
  readonly state: NodeState;
  catalog: OnDisk[] = [];
  backends = backendCatalog(null);
  get endpointId() { return createHash('sha256').update(this.#server.url).digest('hex'); }
  get modelDownloads() { return this.#server.modelDownloads === true; }
  get modelPlacement() { return this.#server.modelPlacement === true; }
  get modelVolume() { return this.#server.modelVolume ?? null; }
  get backendCommands() { return this.#server.backendCommands === true; }
  invalidateCatalog() { this.#slowAt = -Infinity; this.#diskAt = 0; }
  #server: ServerConfig;
  #observations: ReturnType<Store['observe']>;
  #thresholds = new Thresholds();
  #performance: Performance = { speed: null, ttft: null };
  readonly recoveryIssues = new Map<string, Warning>();
  readonly signals = new ModelSignals();
  get synthetic() { return this.#server.synthetic; }
  matches(url: unknown) { return this.#server.url === url; }
  #testing = new Map<string, number>();
  cooldown(rule: string): number { return this.#server.policy?.rules.find((r) => r.metric === rule)?.cooldown ?? 0; }
  get recovery() { return this.#server.policy?.recovery; }
  get fresh(): boolean {
    return this.observed && this.state.online && !this.readings.consecutive && Date.now() - (this.state.lastSeen ?? 0) <= this.#pollMs * 2 + TIMEOUT_MS;
  }
  tracks(w: Warning): boolean {
    if (w.rule === 'synthetic') return !!this.synthetic && this.synthetic.model === w.model;
    if (w.rule === 'slowdown' || w.rule === 'latency') return !!this.#server.deviation;
    if (w.rule === 'required') return this.state.requiredModels.includes(w.model ?? '');
    if (w.rule === 'recovery') return !!this.recovery && this.state.requiredModels.includes(w.model ?? '');
    return this.state.alerts.some((a) => a === w.rule) || !!this.#server.policy?.rules.some((r) => r.metric === w.rule);
  }
  canResolve(w: Warning): boolean {
    if (w.rule === 'synthetic' || w.rule === 'slowdown' || w.rule === 'latency') return this.signals.resolved(w);
    if (w.rule === 'recovery') return this.state.models.some((m) => m.name === w.model && (this.recovery?.mode !== 'pin' || m.pinned));
    if (w.rule === 'required') return this.state.models.some((m) => m.name === w.model);
    return this.state.alerts.some((a) => a === w.rule) || this.#thresholds.clearFor(w.rule);
  }
  alerts(newest?: string): Warning[] {
    const defaults = warnings(this.state, newest);
    if (!this.state.online) return defaults;
    const custom = this.#server.policy?.rules.some((r) => r.metric === 'required');
    const result = custom ? defaults.filter((w) => w.rule !== 'required') : defaults;
    result.push(...this.recoveryIssues.values(), ...this.signals.warnings());
    return result.concat(this.#thresholds.warnings());
  }
  #store: Store;
  #pollMs: number;
  #now: () => number;
  #seen = new Map<string, Seen>();
  /** Requests finished so far, by model as the server counts them; null until the first reading. */
  #counted: Map<string, number> | null = null;
  #slowAt = 0;
  #generation: number | null = null;
  #autoUnload = false;
  #lastPoll: number | null = null;
  #everPolled = false;
  #epoch = 0;
  #readingEpoch = 0;
  #until: number | null | undefined;

  constructor(server: ServerConfig, store: Store, pollSeconds: number, now: () => number = Date.now) {
    this.#observations = store.observe(server.id);
    this.#server = server;
    this.#store = store;
    this.#pollMs = pollSeconds * 1000;
    this.#now = now;
    this.state = {
      id: server.id, name: server.name, group: server.group, tags: server.tags, production: server.production ?? null, machine: server.machine ?? null, alerts: server.alerts, requiredModels: server.requiredModels ?? [], online: false, lastSeen: null, error: 'Not read yet',
      version: null, specs: null, gpuMemTotal: null, ramTotal: null, hasNpu: false, npuUsable: true, meters: { ...NO_METERS }, models: [], commands: server.commands === true, command: null,
    };
  }

  /** False when the server must be read afresh, as it is another one or needs another key. */
  reconfigure(server: ServerConfig, pollSeconds: number): boolean {
    if (server.url !== this.#server.url || server.apiKey !== this.#server.apiKey) return false;
    if (server.synthetic?.model !== this.synthetic?.model) this.signals.reset('synthetic');
    if (!server.deviation) this.signals.reset('anomaly');
    if (this.#server.policy !== server.policy || JSON.stringify(this.state.requiredModels) !== JSON.stringify(server.requiredModels ?? [])) {
      this.#thresholds.reset();
      this.recoveryIssues.clear();
    }
    this.#server = server;
    this.#pollMs = pollSeconds * 1000;
    Object.assign(this.state, { name: server.name, group: server.group, tags: server.tags, production: server.production ?? null, machine: server.machine ?? null, alerts: server.alerts, requiredModels: server.requiredModels ?? [], commands: server.commands === true });
    return true;
  }

  /** Set when the server left the list: a reading still under way must not write anything. */
  retired = false;

  get unloadsWhenIdle(): boolean { return this.#autoUnload; }
  get observed(): boolean { return this.#everPolled && !this.#until && this.#readingEpoch === this.#epoch; }

  maintenance(now: number) { return maintenanceState(this.#server.maintenance ?? [], now); }

  /** A reading taken during maintenance must never be the reason we notify afterwards. */
  transition(now: number, until: number | null): boolean {
    if (this.#until === until || (!this.#server.maintenance && !this.#until)) return false;
    const ended = !!this.#until && !until;
    try {
      this.#store.recordMaintenance(this.state.id, now, until);
      this.#observations.record(now, until ? 'maintenance' : null, Math.max(30000, 3 * this.#pollMs));
    }
    catch (e) { console.error('Could not record maintenance for', this.state.id, e); }
    this.#until = until;
    this.signals.reset();
    if (ended) this.#epoch++;
    this.#thresholds.reset();
    this.recoveryIssues.clear();
    return ended;
  }

  /** What is in memory now, asked now, and how many models of each type the server keeps. */
  async residents(): Promise<{ loaded: Resident[]; places: Record<string, number> }> {
    const health = await this.#health();
    return {
      places: Object.fromEntries(Object.entries(obj(health['max_models'])).filter(([, v]) => num(v) !== null)),
      loaded: list(health['all_models_loaded']).map(obj).filter((m) => str(m['model_name'])).map((m) => ({
        name: m['model_name'], type: str(m['type']) ?? 'unknown', recipe: str(m['recipe']) ?? 'unknown', device: str(m['device']) ?? '', pinned: m['pinned'] === true,
        ...requirement(m['recipe'], m['recipe_options']),
        backend: engineOf(this.backends.items, m['recipe'], list(m['launch_command']).map(String),
          obj(m['recipe_options'])[m['recipe'] + '_backend'], false)?.backend,
        busy: m['is_busy'] === true || m['backend_health'] === 'busy',
        ready: m['status'] === 'ready' && m['is_busy'] === false && m['backend_health'] !== 'busy',
        lastUse: num(m['last_use']) ?? 0, helper: (str(m['residency_class']) ?? 'standard') !== 'standard',
      })),
    };
  }

  async inference(model: string, kind: Kind, signal: AbortSignal) {
    this.#testing.set(model, Infinity);
    try { return await infer(this.#server.url, this.#server.apiKey, model, kind, signal); }
    finally { this.#testing.set(model, this.#now()); }
  }

  /** Model management commands. `fetch` gives up after five minutes, a load may not. */
  order(path: '/v1/load' | '/v1/unload' | '/internal/pin', body: { model_name: string; pinned?: boolean }, timeout: number): Promise<void> {
    const url = new URL(this.#server.url + path);
    const data = JSON.stringify(body);
    return new Promise((done, fail) => {
      const req = (url.protocol === 'https:' ? secureRequest : plainRequest)(url, {
        method: 'POST', agent: false, signal: AbortSignal.timeout(timeout),
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...(this.#server.apiKey ? { authorization: `Bearer ${this.#server.apiKey}` } : {}) },
      }, (res) => {
        let text = '';
        res.setEncoding('utf8').on('data', (part: string) => { if (text.length < 64_000) text += part; }).on('error', fail).on('end', () => {
          if (res.statusCode === 200) done(); else fail(new Error(refusalOf(res.statusCode ?? 0, text)));
        });
      });
      req.on('error', (e) => fail(e.name === 'AbortError' || e.name === 'TimeoutError' ? new Error(`No answer within ${timeout / 60_000} minutes: the server may still be working on it`) : new Error(`The connection failed: ${e.message}`))).end(data);
    });
  }

  #backendAt = 0;
  #diskAt = 0;
  #current(at: number) {
    const age = Date.now() - at;
    return this.fresh && at > 0 && age >= 0 && age <= SLOW_MS + this.#pollMs + TIMEOUT_MS;
  }
  get runtimes() { return this.#current(this.#backendAt) ? this.backends.items : null; }

  runtimeCatalog() {
    return runtimeWorkloads(this.backends.items, this.runtimes && this.#current(this.#diskAt) ? this.catalog : null);
  }

  choices() {
    const items = this.#current(this.#diskAt) ? this.runtimes : null;
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const m of this.catalog) {
      if (seen.has(m.name)) duplicates.add(m.name);
      seen.add(m.name);
    }
    return this.catalog.flatMap(m => {
      const decision = compatibility(m, items);
      return decision.state === 'ready' && !duplicates.has(m.name) ? [{ ...m, backends: decision.choices }] : [];
    });
  }

  requiredChoices() {
    const names = new Set(this.choices().map(m => m.name));
    for (const m of this.state.models) if (this.canCheck(m.name)) names.add(m.name);
    return [...names].sort();
  }

  #activeOptions = new Map<string, ReturnType<typeof requirement>>();

  canCheck(name: string) {
    const m = this.state.models.find(m => m.name === name);
    if (!m || m.type !== 'llm' || m.status !== 'ready') return false;
    const disk = this.catalog.filter(d => d.name === name);
    if (disk.length && (!this.#current(this.#diskAt) || disk.length > 1 || disk[0]?.recipe !== m.recipe)) return false;
    const live = { recipe: m.recipe, ...this.#activeOptions.get(name) };
    return running(live, this.runtimes, m.engine?.backend) && (!disk.length ||
      running(disk[0]!, this.runtimes, m.engine?.backend ?? live.requiredBackend ?? undefined));
  }

  async verifyModel(name: string) {
    const [disk, catalog] = await Promise.all([this.diskModels(), this.backendCatalog()]);
    const entries = disk.filter(m => m.name === name);
    return this.fresh && entries.length === 1 && compatibility(entries[0]!, catalog.items).state === 'ready';
  }

  async backendCatalog() {
    const catalog = backendCatalog(await this.#json('/v1/system-info').catch(() => null));
    this.#backendAt = catalog.items.length ? Date.now() : 0;
    if (!catalog.items.length) throw new Error('Backend catalog unavailable');
    return this.backends = catalog;
  }

  async downloads() {
    const jobs = await this.#json('/v1/downloads');
    if (!Array.isArray(jobs)) throw new Error('Invalid download list');
    return jobs.map(obj);
  }

  async modelLibrary() {
    const data = obj(await this.#json('/v1/models?show_all=true'))['data'];
    if (!Array.isArray(data)) throw Error('Invalid model catalog');
    return data.map(obj).filter(m => str(m['id']) && typeof m['downloaded'] === 'boolean').map(m => ({
      ...requirement(m['recipe'], m['recipe_options']),
      ...({ loadable: !NOT_LOADABLE.test(String(m['recipe'])) && !list(m['labels']).includes('on-demand') } as { loadable?: boolean }),
      // Keep checkpoint roles and quantization suffixes for cross-node matching only.
      ...({ repositories: repositories(m), variantKey: JSON.stringify([m['checkpoint'],
        Object.entries(obj(m['checkpoints'])).sort(([a],[b]) => a.localeCompare(b))]) } as
        { repositories?: string[]; variantKey?: string }),
      name: String(m['id']), size: num(m['size']), type: catalogType(list(m['labels'])),
      ...workloadFields(m),
      recipe: str(m['recipe']), installed: m['downloaded'] === true, pinned: obj(m['recipe_options'])['pinned'] === true,
      eligible: m['downloaded'] === false && !m['user_registered'] && !String(m['id']).startsWith('user.') &&
        !!str(m['recipe']) && !/^(collection|cloud)/.test(m['recipe']) && !list(m['labels']).includes('on-demand') &&
        !['local_upload', 'local_path', 'extra_models_dir'].includes(m['source']),
    }));
  }

  /** Only the administrator's explicit inventory request asks Lemonade for checkpoint paths. */
  async checkpointInventory(routes: Route[]) {
    const data = obj(await this.#json('/v1/models?include_paths=true'))['data'];
    return checkpoints(data,routes,catalogType);
  }

  // Compare privately. A checkpoint path can disclose usernames or directory layouts.
  async usesCheckpoint(model: string, file: string) {
    const data = obj(await this.#json('/v1/models?include_paths=true'))['data'];
    const entries = list(data).map(obj).filter(m => m['id'] === model && m['downloaded'] === true);
    if (entries.length !== 1) return false;
    const checkpoints = list(entries[0]!['checkpoint_status']).map(obj);
    return checkpoints.length === 1 && checkpoints[0]!['type'] === 'main' &&
      checkpoints[0]!['present'] === true && checkpoints[0]!['path'] === file;
  }

  async storageFree() {
    return num(obj(obj(await this.#json('/v1/system-info'))['model_storage'])['free_bytes']);
  }

  async backendRequest(path: '/v1/pull' | '/v1/install' | '/v1/install/dry-run' | '/v1/uninstall' | '/v1/downloads/control',
      input: Record<string, unknown>) {
    const res = await fetch(this.#server.url + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(path.endsWith('dry-run') ? 8000 : 30000),
      headers: { 'content-type': 'application/json', ...(this.#server.apiKey ? { authorization: 'Bearer ' + this.#server.apiKey } : {}) },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(path + ' answered HTTP ' + res.status);
    }
    return obj(await res.json());
  }

  async #get(path: string): Promise<Response> {
    const headers: Record<string, string> = this.#server.apiKey ? { authorization: `Bearer ${this.#server.apiKey}` } : {};
    const res = await fetch(this.#server.url + path, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'error' });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(res.status === 401 ? 'The server refused the API key' : `${path} answered ${res.status}`);
    }
    return res;
  }
  async #json(path: string): Promise<unknown> { return (await this.#get(path)).json(); }
  async #health(): Promise<Obj> {
    const health = obj(await this.#json('/v1/health'));
    const models = health['all_models_loaded'];
    if (!Array.isArray(models) || models.some((m) => !str(obj(m)['model_name']))) throw new Error('No valid list of loaded models');
    return health;
  }
  async #optional<T>(read: Promise<T>): Promise<T | null> { try { return await read; } catch { return null; } }

  /** Reads the server once and returns how long to wait before the next time. */
  async poll(): Promise<number> {
    this.readings.lastAttempt = this.#now();
    const started = this.#epoch;
    let health: Obj;
    try {
      health = await this.#health();
    } catch (e) {
      return this.retired ? OFFLINE_RETRY_MS : this.#failed(e, started);
    }
    const t = this.#now();
    if (!this.state.online && this.#everPolled && !this.retired) this.#store.addEvent(t, this.state.id, 'online');
    this.readings.consecutive = 0;

    const loaded = list(health['all_models_loaded']).map(obj);
    // A model that was not there may run on an engine installed or updated since the last slow reading.
    const arrived = loaded.some((m) => !this.state.models.some((x) => x.name === m['model_name']));
    const slow = arrived || t - this.#slowAt >= SLOW_MS || !this.state.online || health['version'] !== this.state.version;
    const inventoryReady = slow && await this.#readSlow(t);
    if (slow || num(health['models_generation']) !== this.#generation) await this.#readCatalog(num(health['models_generation']));

    // CPU load is measured by the server since the previous call to either of these two routes. Asking in this order,
    // one after the other, gives the first one the whole interval; in parallel they would halve each other's.
    const stats = obj(await this.#optional(this.#json('/v1/system-stats')));
    const live = obj(obj(await this.#optional(this.#json('/v1/stats')))['live']);
    const samples = (await this.#optional(this.#get('/metrics').then((r) => r.text()).then(parsePrometheus))) ?? [];

    // Lemonade counts a call to /v1/slots as a use of the model, which restarts its idle timer: polling it would keep
    // models in memory. So ask only while the model it answers for is already working, on a backend that has slots.
    const recent = loaded.find((m) => m['model_name'] === health['model_loaded']);
    const progress = recent?.['is_busy'] === true && HAS_SLOTS.has(recent['recipe']) ? readProgress(await this.#optional(this.#json('/v1/slots'))) : null;

    if (this.retired) return OFFLINE_RETRY_MS;
    const gpus = list(stats['gpus']).map(obj).map((gpu, i) => ({
      name: str(gpu['name']) ?? 'GPU ' + (i + 1), total: num(gpu['memory_total_gb']), used: num(gpu['memory_used_gb']),
    }));
    const s = this.state;
    s.version = str(health['version']);
    this.#performance = { speed: null, ttft: null };
    this.#readingEpoch = started;
    this.#activeOptions = new Map(loaded.map(m => [m['model_name'], requirement(m['recipe'], m['recipe_options'])]));
    this.#readModels(t, loaded, samples, recent, progress);
    s.meters = { cpu: num(stats['cpu_percent']), gpu: num(stats['gpu_percent']), npu: num(stats['npu_percent']), gpuMem: num(stats['vram_gb']), ram: num(stats['memory_gb']), tps: num(live['estimated_tokens_per_second']), read: total(s.models.map((m) => m.readRate)), requests: total(s.models.map((m) => m.running + (m.waiting ?? 0))) };
    s.gpuCapacity = gpus;
    s.gpuMemTotal = gpus.length && gpus.every((g) => g.total != null) ? total(gpus.map((g) => g.total)) : null;
    if (inventoryReady && s.specs) {
      const { diskFree, gpus: detected, engines, ...hardware } = s.specs;
      // An unavailable stats endpoint is not evidence that a GPU disappeared.
      const previous = !Array.isArray(stats['gpus']) ? this.#store.inventory(s.id, 1)[0]?.data : undefined;
      const devices = detected.length ? detected : previous?.gpus ?? gpus.map(({ name }) => ({ name, family: null }));
      this.#store.recordInventory(s.id, t, {
        version: s.version, ...hardware, ram: s.ramTotal, gpuMemory: s.gpuMemTotal ?? previous?.gpuMemory ?? null, hasNpu: s.hasNpu,
        gpus: [...devices].sort((a, b) => a.name.localeCompare(b.name)),
        engines: [...engines].sort((a, b) => a.recipe.localeCompare(b.recipe) || a.backend.localeCompare(b.backend)),
      });
    }
    if (gpus.length && gpus.every((g) => g.used != null)) s.meters.gpuMem = total(gpus.map((g) => g.used));
    s.online = true;
    for (const [name, issue] of this.recoveryIssues) if (this.canResolve(issue)) this.recoveryIssues.delete(name);
    s.error = null;
    s.lastSeen = t;
    this.#lastPoll = t;
    this.#everPolled = true;
    if (this.observed && !this.maintenance(t).until) this.#thresholds.sample(s, this.#server.policy?.rules ?? [], t, this.#performance);
    this.#store.addMeters(s.id, t, s.meters);
    if (this.#readingEpoch === this.#epoch) this.#recordStatus(this.#now());
    return this.#pollMs;
  }

  #recordStatus(t: number): void {
    const gap = Math.max(30000, 3 * this.#pollMs);
    if (this.#until || this.maintenance(t).until) this.#observations.record(t, 'maintenance', gap);
    else {
      const { online, models, requiredModels } = this.state;
      const missing = online ? requiredModels.filter((name) => !models.some((m) => m.name === name)) : [];
      this.#observations.record(t, online ? 'up' : 'down', gap, requiredModels, missing);
    }
  }

  #failed(e: unknown, started: number): number {
    this.readings.failures++;
    this.readings.consecutive++;
    const s = this.state;
    const cause = e instanceof Error && e.cause instanceof Error ? e.cause.message : null;
    s.error = e instanceof Error ? (e.name === 'TimeoutError' ? 'No answer in time' : (cause ?? e.message)) : String(e);
    // One missed answer is not an outage: a server that is loading a model can be slow once.
    if (this.readings.consecutive < 2 && s.online) return this.#pollMs;
    if (s.online) this.#store.addEvent(this.#now(), s.id, 'offline');
    this.#thresholds.reset();
    s.online = false;
    s.models = [];
    s.meters = { ...NO_METERS };
    this.#seen.clear();
    this.#lastPoll = null;
    this.#readingEpoch = started;
    this.#everPolled = true;
    if (started === this.#epoch) this.#recordStatus(this.#now());
    return OFFLINE_RETRY_MS;
  }

  async #readSlow(t: number): Promise<boolean> {
    this.#slowAt = t;
    // Only this setting is kept; the rest of the configuration is not our business and is not stored.
    this.#autoUnload = obj(await this.#optional(this.#json('/internal/config')))['auto_evict'] === true;
    const answer = await this.#optional(this.#json('/v1/system-info'));
    const info = obj(answer);
    if (!Object.keys(info).length) { this.#backendAt = 0; return false; }
    const s = this.state;
    s.specs = readSpecs(info);
    this.backends = backendCatalog(info);
    this.#backendAt = t;
    const ram = parseFloat(String(info['Physical Memory'] ?? ''));
    if (Number.isFinite(ram)) s.ramTotal = ram;
    s.hasNpu = obj(obj(info['devices'])['amd_npu'])['available'] === true;
    const npuBackends = Object.values(obj(info['recipes'])).map((r) => obj(obj(obj(r)['backends'])['npu'])['state']).filter((x) => x !== undefined);
    s.npuUsable = npuBackends.length === 0 || npuBackends.some((x) => x !== 'unsupported');
    return true;
  }

  async #readCatalog(generation: number | null): Promise<void> {
    const catalog = await this.#optional(this.diskModels());
    this.#diskAt = catalog ? Date.now() : 0;
    if (catalog === null) return;
    this.#generation = generation;
    this.catalog = catalog;
  }

  /** Loads need a fresh catalog. A failed read must never fall back to the display cache. */
  async diskModels(): Promise<OnDisk[]> {
    const res = obj(await this.#json('/v1/models'));
    if (!Array.isArray(res['data'])) throw new Error('Invalid model catalog');
    return list(res['data']).map(obj).filter((m) => m['downloaded'] === true && str(m['id']))
      .map((m) => {
        const recipe = str(m['recipe']) ?? 'unknown';
        const options = obj(m['recipe_options']);
        return {
          ...requirement(recipe, m['recipe_options']),
          name: m['id'], type: catalogType(list(m['labels'])), sizeGb: num(m['size']), recipe, pinned: options['pinned'] === true,
          ...workloadFields(m),
          npu: recipe === 'flm' || recipe === 'ryzenai-llm' || options[`${recipe}_backend`] === 'npu', loadable: !NOT_LOADABLE.test(recipe) && !list(m['labels']).includes('on-demand'),
        };
      });
  }

  /** Records the requests finished since the previous poll, also by models that came and went in between. */
  #readRequests(t: number, samples: Sample[]): Map<string, number> {
    const finished = new Map<string, number>();
    const counters = samples.filter((x) => x.name === 'lemonade_model_requests_total' && x.labels['model_name']);
    if (!samples.length) return finished;
    const before = this.#counted;
    this.#counted = new Map(before);
    // Lemonade reports only the last completion for a polling interval. Never attribute a
    // possibly mixed observation to real traffic. Resume after a fresh counter baseline.
    const resynced = new Set<string>();
    for (const c of counters) {
      const key = JSON.stringify(c.labels);
      this.#counted.set(key, c.value);
      const model = c.labels['model_name']!;
      const ended = this.#testing.get(model);
      if (ended !== undefined) {
        if (t > ended) resynced.add(model);
        continue;
      }
      const count = before ? growth(before.get(key) ?? 0, c.value) : 0;
      if (count === 0) continue;
      const last = (name: string): number | null => samples.find((x) => x.name === name && JSON.stringify(x.labels) === key)?.value ?? null;
      finished.set(model, (finished.get(model) ?? 0) + count);
      const speed = last('lemonade_model_tokens_per_second'), ttft = last('lemonade_model_time_to_first_token_seconds');
      if (speed != null && speed > 0 && (last('lemonade_model_output_tokens') ?? 0) >= 16) this.#performance.speed = Math.min(this.#performance.speed ?? Infinity, speed);
      if (ttft != null && ttft >= 0) this.#performance.ttft = Math.max(this.#performance.ttft ?? 0, ttft);
      this.#store.addRequest({ t, node: this.state.id, model, count, promptTokens: last('lemonade_model_prompt_tokens'), outputTokens: last('lemonade_model_output_tokens'), tps: speed, ttft });
      if (this.#server.deviation && this.#readingEpoch === this.#epoch && !this.#until && !this.maintenance(t).until &&
          speed != null && speed > 0 && (last('lemonade_model_output_tokens') ?? 0) >= 16) {
        this.signals.observe(this.#store, this.state.id, model, this.#server.deviation, ttft != null && ttft >= 0);
      }
    }
    for (const model of resynced) this.#testing.delete(model);
    return finished;
  }

  #readModels(t: number, loaded: Obj[], samples: Sample[], recent: Obj | undefined, progress: Progress | null): void {
    const s = this.state;
    const metric = (model: string, name: string): number | null => samples.find((x) => x.name === name && x.labels['model_name'] === model)?.value ?? null;
    const before = new Map(s.models.map((m) => [m.name, m]));
    const from = this.#lastPoll ?? t;
    const gap = this.#pollMs * 3;
    const finishedBy = this.#readRequests(t, samples);
    for (const name of finishedBy.keys()) if (!loaded.some((m) => m['model_name'] === name)) this.#store.touchSpan(s.id, name, 'busy', from, t, 0);

    const models = loaded.filter((m) => str(m['model_name'])).map((m): LoadedModel => {
      const name: string = m['model_name'];
      const opts = obj(m['recipe_options']);
      const lastUse = num(m['last_use']);
      const promptTokens = metric(name, 'lemonade_llamacpp_prompt_tokens_total');
      const old = this.#seen.get(name);
      const read = old?.promptTokens != null && promptTokens != null ? growth(old.promptTokens, promptTokens) : 0;
      const finished = finishedBy.get(name) ?? 0;
      const used = old !== undefined && old.lastUse !== lastUse;
      const busy = m['is_busy'] === true;
      // `last_use` runs on the server's own clock, whose present is not told: the idle time is known once we see it move.
      const usedAt = used || busy || (old === undefined && this.#lastPoll !== null) ? t : (old?.usedAt ?? null);
      this.#seen.set(name, { lastUse, usedAt, promptTokens });

      const pinned = m['pinned'] === true;
      const unloadsWhenIdle = !pinned && (typeof opts['auto_evict'] === 'boolean' ? opts['auto_evict'] : this.#autoUnload);
      const idleSeconds = usedAt === null ? null : Math.round((t - usedAt) / 1000);
      const bytes = num(m['memory_used_bytes']);
      const recipe = str(m['recipe']) ?? 'unknown';
      const launch = list(m['launch_command']).map(String);

      this.#store.touchSpan(s.id, name, 'loaded', old ? from : t, t, gap);
      // Embedding requests are often shorter than one poll: the counters show the ones that health missed.
      if (busy || read > 0 || finished > 0) this.#store.touchSpan(s.id, name, 'busy', old ? from : t, t, 0);
      return {
        name, type: str(m['type']) ?? 'unknown', device: str(m['device']) ?? 'unknown', recipe, engine: engineOf(s.specs?.engines ?? [], recipe, launch, opts[`${recipe}_backend`]), status: str(m['status']) ?? 'unknown',
        pinned, busy, contextTokens: num(opts['ctx_size']) ?? num(m['max_context_window']), memoryGb: bytes === null ? null : bytes / 2 ** 30,
        launchOptions: { context: num(opts['ctx_size']), parallel: num(opts['parallel_requests']) },
        launch: maskCommand(launch), idleSeconds, unloadsWhenIdle,
        unloadsIn: unloadsWhenIdle && idleSeconds !== null && !busy ? Math.max(0, (num(opts['evict_idle_timeout']) ?? DEFAULT_IDLE_UNLOAD_S) - idleSeconds) : null,
        readRate: old?.promptTokens != null && promptTokens != null && t > from ? (read * 1000) / (t - from) : null,
        running: Math.max(busy ? 1 : 0, metric(name, 'lemonade_llamacpp_requests_processing') ?? 0),
        waiting: metric(name, 'lemonade_llamacpp_requests_deferred'),
        progress: m === recent ? progress : null,
      };
    });

    for (const m of models) if (!before.has(m.name) && this.#lastPoll !== null) this.#store.addEvent(t, s.id, 'loaded', m.name);
    for (const [name, m] of before) {
      if (models.some((x) => x.name === name)) continue;
      this.#seen.delete(name);
      // Within one poll and a second of its deadline, the unload is the idle one.
      const idle = m.unloadsIn !== null && m.unloadsIn <= (t - from) / 1000 + this.#pollMs / 1000 + 1;
      this.#store.addEvent(t, s.id, idle ? 'unloaded-idle' : 'unloaded', name);
    }
    s.models = models;
  }
}

/** Lemonade's reason, in one line; plain words for the cases it words for programmers. */
function refusalOf(status: number, text: string): string {
  let error: unknown;
  try { error = obj(JSON.parse(text))['error']; } catch { /* not JSON */ }
  const code = str(obj(error)['code']);
  if (status === 401 || status === 403) return 'The server refused the API key. Pinning may need its administrator key';
  if (code === 'slots_pinned_error') return 'Every place for this type of model is held by a pinned one';
  const said = str(error) ?? str(obj(error)['message']);
  return said ? `Lemonade says: ${said.replace(/\s+/g, ' ').slice(0, 300)}` : `The server answered ${status}`;
}

/** As Lemonade decides it: a model that chats is an LLM, whatever else it can do. */
function workloadFields(model: Obj): { workloads?: string[] } {
  const workloads = workloadLabels(list(model['labels']));
  return workloads.length ? { workloads } : {};
}

function catalogType(labels: string[]): string {
  if (labels.includes('chat')) return 'llm';
  for (const [label, type] of [['embeddings', 'embedding'], ['embedding', 'embedding'], ['reranking', 'reranking'], ['transcription', 'transcription'], ['audio', 'transcription'], ['image', 'image'], ['tts', 'tts'], ['classification', 'classification']] as const) if (labels.includes(label)) return type;
  return 'llm';
}

export class Fleet {
  readonly busy = new Set<string>();
  nodes: NodeCollector[] = [];
  readonly store: Store;
  #listeners = new Set<() => void>();
  #timers = new Map<NodeCollector, NodeJS.Timeout>();
  #compact: NodeJS.Timeout | undefined;
  #boundary: NodeJS.Timeout | undefined;
  #running = false;
  get running(): boolean { return this.#running; }
  #pending = new Set<Promise<unknown>>();
  stopping = false;
  track(work: Promise<unknown>): void {
    this.#pending.add(work);
    void work.then(() => this.#pending.delete(work), () => this.#pending.delete(work));
  }
  async drain(): Promise<void> {
    this.stopping = true;
    this.stop();
    while (this.#pending.size) await Promise.allSettled(this.#pending);
  }

  constructor(config: Config, store: Store) {
    this.store = store;
    this.configure(config.servers, config.pollSeconds);
  }

  /** Takes a new list of servers at once. The ones that did not change go on without losing what they have seen. */
  configure(servers: ServerConfig[], pollSeconds: number): void {
    const old = new Map(this.nodes.map((n) => [n.state.id, n]));
    this.nodes = servers.map((s) => {
      const n = old.get(s.id);
      if (n?.reconfigure(s, pollSeconds)) { old.delete(s.id); return n; }
      return new NodeCollector(s, this.store, pollSeconds);
    });
    for (const n of old.values()) { n.retired = true; clearTimeout(this.#timers.get(n)); this.#timers.delete(n); }
    this.#scheduleMaintenance();
    if (this.#running) for (const n of this.nodes) if (!this.#timers.has(n) && !this.#reading.has(n)) this.track(this.#loop(n));
    this.#changed();
  }
  #reading = new Set<NodeCollector>();
  changed(): void { this.#changed(); }
  /** Reads a server now instead of at its turn. If a reading is under way, the next one is near anyway. */
  readNow(node: NodeCollector): void {
    const timer = this.#timers.get(node);
    if (!timer || !this.#running) return;
    clearTimeout(timer);
    this.#timers.delete(node);
    this.track(this.#loop(node));
  }
  #changed(): void { for (const f of this.#listeners) f(); }

  #scheduleMaintenance(): void {
    clearTimeout(this.#boundary);
    const now = Date.now();
    let next = Infinity;
    for (const n of this.nodes) {
      const state = n.maintenance(now);
      if (state.next !== null) next = Math.min(next, state.next);
      if (n.transition(now, state.until)) this.readNow(n);
    }
    if (this.#running && Number.isFinite(next)) {
      this.#boundary = setTimeout(() => {
        this.#scheduleMaintenance();
        this.#changed();
      }, Math.min(next - now, 2_147_483_647));
    }
  }

  start(): void {
    this.#running = true;
    this.#scheduleMaintenance();
    this.nodes.forEach((n, i) => {
      if (!i) { this.track(this.#loop(n)); return; }
      this.#timers.set(n, setTimeout(() => { this.#timers.delete(n); this.track(this.#loop(n)); }, i * 1000 / this.nodes.length));
    });
    const compact = (): void => { try { this.store.compact(Date.now()); } catch (e) { console.error('History clean-up failed:', e); } };
    compact();
    this.#compact = setInterval(compact, 60_000);
  }

  async #loop(node: NodeCollector): Promise<void> {
    let wait = OFFLINE_RETRY_MS;
    this.#reading.add(node);
    try {
      wait = await node.poll();
    } catch (e) {
      console.error(`Reading ${node.state.id} failed:`, e);
    }
    this.#reading.delete(node);
    if (!this.#running || node.retired) return;
    this.#changed();
    this.#timers.set(node, setTimeout(() => { this.#timers.delete(node); this.track(this.#loop(node)); }, wait));
  }

  onChange(f: () => void): () => void { this.#listeners.add(f); return () => this.#listeners.delete(f); }
  snapshot(): { t: number; historyDays: number; nodes: (NodeState & { warnings: Warning[]; maintenanceUntil: number | null })[] } {
    const t = Date.now();
    const newest = newestVersion(this.nodes.map((n) => n.state));
    const nodes = this.nodes.map((n) => {
      const maintenanceUntil = n.maintenance(t).until;
      return { ...n.state, maintenanceUntil, warnings: n.observed && !maintenanceUntil ? n.alerts(newest) : [] };
    });
    return { t, historyDays: this.store.historyDays, nodes };
  }

  catalog(): CatalogModel[] {
    const all = new Map<string, CatalogModel>();
    for (const n of this.nodes) for (const m of n.catalog) {
      const c = all.get(m.name) ?? { name: m.name, type: m.type, sizeGb: m.sizeGb, nodes: [] };
      c.nodes.push(n.state.id);
      all.set(m.name, c);
    }
    return [...all.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  stop(): void {
    this.#running = false;
    clearInterval(this.#compact);
    clearTimeout(this.#boundary);
    for (const t of this.#timers.values()) clearTimeout(t);
  }
}
