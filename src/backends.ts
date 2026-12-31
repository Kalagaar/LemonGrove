import type { Fleet, NodeCollector } from './collector.ts';
import { compatibility } from './hardware.ts';
import type { BackendTask } from './backend-log.ts';
import type { Backend } from './specs.ts';
import { Refused } from './settings.ts';

type Input = Record<string, unknown>;
export interface BackendPlan {
  action: BackendTask['action'];
  entries: Backend[];
  model?: string;
  effects: string[];
  confirm: string | null;
}

function allowed(node: NodeCollector) {
  if (node.retired || !node.backendCommands) throw new Refused('Enable backend management in Servers first');
  if (node.maintenance(Date.now()).until) throw new Refused('In maintenance');
  if (!node.state.online) throw new Refused('Server offline');
  if (!node.fresh) throw new Refused('Refresh stale server inventory');
}
function comparable(node: NodeCollector, checkLoad = true) {
  if (!node.state.commands) throw new Refused('Enable model commands for comparisons');
  if (node.state.requiredModels.length || node.synthetic) throw new Refused('Choose a test server without required models or scheduled checks');
  if (checkLoad && (node.state.models.some((m) => m.running || m.waiting || m.busy) ||
      [node.state.meters.cpu, node.state.meters.gpu, node.state.meters.npu].some((v) => (v ?? 0) >= 85))) {
    throw new Refused('Wait for an idle test server');
  }
}
function message(e: unknown) {
  if (e instanceof Refused) return e.message;
  if (e instanceof Error && /^\/v1\/[a-z\/-]+ answered HTTP \d+$/.test(e.message)) return e.message;
  return 'Could not verify the operation. Check the server before retrying';
}
const usable = (b: Backend) => b.selectable && b.state === 'installed' && b.backend !== 'system';
const bytes = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0;

export class Backends {
  #fleet: Fleet;
  #active = new Map<number, { task: BackendTask; node: NodeCollector }>();
  #polling = false;
  constructor(fleet: Fleet) { this.#fleet = fleet; }

  start() {
    // Only resume observation. Never replay a command after a restart or restore.
    for (const task of this.#fleet.store.backends.list('', true)) {
      const node = this.#fleet.nodes.find((n) => n.state.id === task.node);
      if (node?.backendCommands && task.job && !this.#fleet.busy.has(task.node)) {
        this.#fleet.busy.add(task.node);
        this.#active.set(task.id, { task, node });
      } else {
        task.status = 'interrupted';
        task.detail = 'Console restarted. Check the server before retrying';
        task.ended = Date.now();
        this.#fleet.store.backends.save(task);
      }
    }
    const timer = setInterval(() => {
      if (this.#active.size && !this.#polling && !this.#fleet.stopping) {
        this.#fleet.track(this.poll().catch(() => console.error('Backend status unavailable')));
      }
    }, 2000).unref();
    return () => clearInterval(timer);
  }

  view(id = '') {
    return {
      nodes: this.#fleet.nodes.map((n) => ({
        id: n.state.id, name: n.state.name, online: n.state.online, enabled: n.backendCommands, commands: n.state.commands,
        group: n.state.group, tags: n.state.tags, ...n.backends,
        verified: !!n.runtimes, items: n.runtimeCatalog(),
        models: n.choices().filter(m => m.type === 'llm' && m.backends.length >= 2)
          .map(({ name, recipe, backends }) => ({ name, recipe, backends })),
      })),
      active: [...this.#active.values()].map(({ task }) => task),
      history: this.#fleet.store.backends.list(id),
    };
  }

  async plan(node: NodeCollector, input: Input): Promise<BackendPlan> {
    allowed(node);
    const { action, recipe, backend, model, backends } = input;
    const { items, blocked } = await node.backendCatalog();
    const jobs = await node.downloads();
    if (jobs.some((j) => j['type'] === 'backend' && j['running'])) throw new Refused('A backend download is already running');
    const confirm = node.state.production ? node.state.name : null;
    const effects: string[] = [];
    if (action === 'compare') {
      comparable(node);
      if (typeof model !== 'string' || !model.trim() || !Array.isArray(backends) || backends.length < 2 ||
          backends.length > 3 || new Set(backends).size !== backends.length) throw new Refused('Choose a model and two or three different backends');
      const matches = (await node.diskModels()).filter(m => m.name === model);
      const disk = matches.length === 1 && matches[0]?.type === 'llm' && matches[0].loadable ? matches[0] : null;
      if (!disk) throw new Refused('Choose a downloaded chat model');
      const entries = backends.map((key) => {
        const b = items.find((item) => item.recipe === disk.recipe && item.backend === key && usable(item));
        if (!b || !compatibility(disk, items).choices.includes(b.backend)) throw new Refused('Choose installed, up-to-date backends for this model');
        return b;
      });
      if ((await node.residents()).loaded.length) throw new Refused('Use an empty test server. Unload resident models first');
      effects.push('Temporarily load ' + model + ' on ' + entries.map((b) => b.recipe + ':' + b.backend).join(', '),
        'Run one fixed chat request per backend and unload each test model. Keep external traffic off this server.');
      return { action, entries, model, effects, confirm };
    }
    if (action !== 'install' && action !== 'uninstall' && action !== 'update') throw new Refused('Invalid backend action');
    const b = items.find((item) => item.recipe === recipe && item.backend === backend);
    if (!b || b.backend === 'system' || b.backend === 'auto' ||
        !(action === 'install' ? b.state === 'installable' : action === 'update' ? b.state.startsWith('update_') :
          ['installed', 'update_available', 'update_required'].includes(b.state))) {
      throw new Refused('This backend is unavailable for that operation');
    }
    effects.push(action + ' · ' + b.recipe + ':' + b.backend + ' · ' + [b.version, b.tier, b.format, b.publisher].filter(Boolean).join(' · '));
    if (action !== 'uninstall') {
      if (blocked) throw new Refused('Server policy blocks executable downloads');
      if (b.format === 'native' || !b.format) {
        try {
          const meta = await node.backendRequest('/v1/install/dry-run', { recipe, backend });
          if (meta['supported'] === false) throw new Refused('Unsupported architecture');
          if (meta['supported'] !== true) throw new Refused('Cannot verify package support. Refresh the catalog');
          const asset = [meta['repo'], meta['version'], meta['filename']].filter((v) => typeof v === 'string').join(' · ');
          if (asset) effects.push('Package · ' + asset.slice(0, 400));
        } catch (e) {
          if (e instanceof Refused) throw e;
          throw new Refused('Package preview unavailable. Refresh before installing');
        }
      }
    }
    const { loaded } = await node.residents();
    if (loaded.some((m) => m.busy || !m.ready || (action !== 'install' && (m.recipe === recipe || m.recipe === 'unknown')))) {
      throw new Refused('Wait for idle models and unload models using this recipe before updating or removing it');
    }
    if (action === 'uninstall') effects.push('Models using this backend may need it installed again.');
    return { action, entries: [b], effects, confirm };
  }

  async submit(node: NodeCollector, plan: BackendPlan, input: Input, who: string, batch: string, unchanged: () => boolean) {
    const id = node.state.id;
    if (this.#fleet.busy.has(id) || this.#fleet.stopping) throw new Refused('Server busy or stopping');
    this.#fleet.busy.add(id);
    try {
      const current = await this.plan(node, input);
      allowed(node);
      if (!unchanged() || this.#fleet.stopping || JSON.stringify(current) !== JSON.stringify(plan)) {
        throw new Refused('Backend or configuration changed. Preview again');
      }
      const first = plan.entries[0]!;
      const task = this.#fleet.store.backends.begin({ node: id, who, batch, action: plan.action, model: plan.model,
        recipe: first.recipe, backend: plan.entries.map((b) => b.backend).join(', '), version: first.state === 'installable' ? null : first.version });
      this.#active.set(task.id, { task, node });
      this.#fleet.track(this.#run(node, task, plan, unchanged).catch(() => console.error('Unable to record backend result')));
    } catch (e) { this.#fleet.busy.delete(id); throw e; }
  }

  #finish(task: BackendTask, status: BackendTask['status'], detail?: string) {
    const node = this.#active.get(task.id)?.node;
    if (!node) return;
    this.#active.delete(task.id);
    this.#fleet.busy.delete(task.node);
    task.status = status;
    task.ended = Date.now();
    task.detail = detail;
    this.#fleet.store.backends.save(task);
    if (!node.retired) { node.invalidateCatalog(); this.#fleet.readNow(node); }
    this.#fleet.changed();
  }

  async #run(node: NodeCollector, task: BackendTask, plan: BackendPlan, unchanged: () => boolean) {
    try {
      if (plan.action === 'compare') {
        await this.#compare(node, task, plan.entries, unchanged);
        return this.#finish(task, 'completed');
      }
      const { recipe, backend } = task;
      const remove = task.action === 'uninstall';
      const response = remove ? await node.backendRequest('/v1/uninstall', { recipe, backend }) :
        await node.backendRequest('/v1/install', { recipe, backend, stream: true, subscribe: false });
      if (response['action']) return this.#finish(task, 'manual', 'Manual setup required on the host. Review the backend requirements.');
      if (response['status'] === 'success') return await this.#verify(node, task);
      if (remove || response['type'] !== 'backend' || response['id'] !== 'backend:' + recipe + ':' + backend) {
        throw new Refused('Unexpected response. Verify installation on the server');
      }
      task.job = response['id'];
      await this.#progress(node, task, response);
    } catch (e) { this.#finish(task, 'failed', message(e)); }
  }

  async #verify(node: NodeCollector, task: BackendTask) {
    const { items } = await node.backendCatalog();
    const actual = items.find((b) => b.recipe === task.recipe && b.backend === task.backend);
    if (actual && actual.state !== 'installable') task.after = actual.version;
    const verified = task.action === 'uninstall' ? actual?.state === 'installable' : actual?.state === 'installed';
    this.#finish(task, verified ? 'completed' : 'failed', verified ? undefined : 'Final backend state not verified. Refresh the catalog');
  }

  async #progress(node: NodeCollector, task: BackendTask, job: Input) {
    const state = job['status'];
    if (job['running'] === false) {
      if (state === 'completed' && job['complete'] === true) return this.#verify(node, task);
      if (state === 'paused' || state === 'cancelled') return this.#finish(task, state);
      return this.#finish(task, 'failed', 'Download failed. Check Lemonade logs');
    }
    const previous = [task.status, task.total, task.received, task.percent, task.detail].join('/');
    task.status = 'downloading';
    task.detail = undefined;
    task.total = bytes(job['total_download_size']);
    task.received = bytes(job['cumulative_bytes_downloaded'] ?? job['overall_bytes_downloaded']);
    task.percent = Math.min(100, task.total ? Math.floor(100 * task.received / task.total) : bytes(job['percent']));
    if ([task.status, task.total, task.received, task.percent, task.detail].join('/') !== previous) this.#fleet.store.backends.save(task);
  }

  async poll() {
    if (this.#polling) return;
    this.#polling = true;
    try {
      await Promise.all([...this.#active.values()].map(async ({ task, node }) => {
        if (!task.job) return;
        if (node.retired || Date.now() - task.t > 2 * 3600000) {
          return this.#finish(task, 'interrupted', 'Monitoring stopped. The remote job may still be running');
        }
        try {
          const job = (await node.downloads()).find((j) => j['id'] === task.job && j['type'] === 'backend');
          if (job) await this.#progress(node, task, job);
          else await this.#verify(node, task);
        } catch {
          if (!task.ended && !task.detail) {
            task.detail = 'Status unavailable. Retrying without resubmitting';
            this.#fleet.store.backends.save(task);
          }
        }
      }));
    } finally { this.#polling = false; }
  }

  async control(input: Input, who: string) {
    const active = typeof input['id'] === 'number' && this.#active.get(input['id']);
    const action = input['action'];
    if (!active || !active.task.job || (action !== 'pause' && action !== 'cancel')) throw new Refused('Choose an active backend job');
    const { node, task } = active;
    if (node.retired || !node.backendCommands) throw new Refused('Backend management disabled');
    try {
      await node.backendRequest('/v1/downloads/control', { id: task.job, action });
      task.control = action + ' requested by ' + who;
      this.#fleet.store.backends.save(task);
    } catch (e) { throw new Refused(message(e)); }
  }

  async #compare(node: NodeCollector, task: BackendTask, entries: Backend[], unchanged: () => boolean) {
    const model = task.model!;
    const valid = (checkLoad = false) => {
      allowed(node);
      comparable(node, checkLoad);
      if (!unchanged()) throw new Refused('Configuration changed during comparison');
      if (this.#fleet.stopping) throw new Refused('Console stopping');
    };
    task.status = 'testing';
    task.results = [];
    for (const entry of entries) {
      valid(true);
      const catalog = await node.backendCatalog();
      const matches = (await node.diskModels()).filter(m => m.name === model);
      if (!catalog.items.some((b) => b.recipe === entry.recipe && b.backend === entry.backend && usable(b) && b.version === entry.version) ||
          matches.length !== 1 || !matches.some(m => m.recipe === entry.recipe && m.type === 'llm' && compatibility(m, catalog.items).choices.includes(entry.backend)) ||
          (await node.residents()).loaded.length) throw new Refused('Model, backend or server occupancy changed');
      valid();
      task.detail = 'Testing ' + entry.backend;
      this.#fleet.store.backends.save(task);
      await node.order('/v1/load', { model_name: model, pinned: false, [entry.recipe + '_backend']: entry.backend }, 1200000);
      // Never unload an unrelated, pinned, busy or unidentified model after an external change.
      const verify = async () => {
        const { loaded } = await node.residents();
        const m = loaded[0];
        if (node.retired || !node.backendCommands || !node.state.commands || loaded.length !== 1 || !m?.ready || m.pinned ||
            m.helper || m.name !== model || m.recipe !== entry.recipe || m.backend !== entry.backend) {
          throw new Refused('Cannot verify idle test model on ' + entry.backend + '. Inspect the server before unloading');
        }
      };
      await verify();
      try {
        valid();
        const controller = new AbortController();
        const off = this.#fleet.onChange(() => {
          try { valid(); } catch { controller.abort(); }
        });
        const measurement = await node.inference(model, 'benchmark', AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]))
          .finally(off);
        await verify();
        valid();
        task.results.push({ backend: entry.backend, version: entry.version, ...measurement });
      } finally {
        await verify();
        await node.order('/v1/unload', { model_name: model }, 300000);
        if ((await node.residents()).loaded.length) throw new Refused('Check the server. Test model removal not verified');
      }
    }
  }
}
