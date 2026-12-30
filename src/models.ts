import { compatibility } from './hardware.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { countersDelta } from './agent-storage.ts';
import { inspectAgent, reviewedPlan, readResult, type Binding, type Call } from './agent-client.ts';
import { intelligence, timely } from './intelligence.ts';
import { comparePlacement, runtimeFingerprint } from './measurements.ts';
export { comparePlacement } from './measurements.ts';
import type { Fleet, NodeCollector } from './collector.ts';
import { inspectRoute, relocate, type Route } from './placement.ts';
import type { Probes } from './probes.ts';
import { Refused } from './settings.ts';

type Input = Record<string, unknown>;
const number = (v: unknown) => typeof v === 'number' && v >= 0 && Number.isFinite(v) ? v : null;
function jobView(job: Input) {
  if (job.type !== 'model' || typeof job.id !== 'string' || typeof job.model_name !== 'string') return [];
  return [{ id: job.id, model: job.model_name, status: String(job.status), running: job.running === true,
    percent: number(job.percent), received: number(job.cumulative_bytes_downloaded ?? job.overall_bytes_downloaded),
    total: number(job.total_download_size) }];
}

type Pending = { node: string; endpoint: string; model: string; who: string; job: string; target: string };

export class Models {
  #fleet: Fleet;
  #probes: Probes;
  #routes: Route[];
  #agents?: Binding[];
  #moves = new Map<string, { model: string; bytes: number; total: number }>();
  #writing = false;
  #watch = new Map<string, { model: string; who: string; job: string; target: string }>();
  #polling = false;

  constructor(fleet: Fleet, probes: Probes, routes: Route[], agents?: Binding[]) {
    this.#agents = agents;
    this.#fleet = fleet;
    this.#probes = probes;
    this.#routes = routes;
    for (const n of fleet.nodes) {
      const row = fleet.store.modelOperations(n.state.id).find(r => r.action === 'pull');
      if (row?.data.status === 'downloading' && typeof row.data.job === 'string' && typeof row.data.target === 'string') {
        this.#watch.set(n.state.id, { model: row.model, who: row.who, job: row.data.job, target: row.data.target });
      }
    }
  }

  // The intent must survive loss of the commit reply, a console restart and audit rotation.
  get #pending() { return this.#fleet.store.setting<Pending>('pendingStorageSwitch'); }

  #recordPending(value: Pending | null) {
    this.#fleet.store.saveSettings({ pendingStorageSwitch: value }, Date.now(), []);
  }

  async #reconcile(task: Pending) {
    const n = this.#fleet.nodes.find(p => p.state.id === task.node && p.endpointId === task.endpoint);
    const call = n && this.#agents?.find(b => b.node === task.node && n.matches(b.url))?.call;
    if (!n || !call) return;
    const state = await call('progress',{ id: task.job }).catch(() => null);
    if (!state || !['switched','failed'].includes(state.status) || this.#pending?.job !== task.job) return;
    n.invalidateCatalog();
    this.#fleet.store.modelOperation(task.node,'switch',task.model,task.who,{
      status: state.status, target: task.target, endpoint: task.endpoint, reconciled: true,
    });
    this.#recordPending(null);
  }

  start() {
    const timer = setInterval(() => {
      if (!this.#fleet.stopping && !this.#polling && (this.#watch.size || this.#pending)) {
        this.#fleet.track(this.tick().catch(() => console.error('Download verification failed')));
      }
    }, 5000).unref();
    return () => clearInterval(timer);
  }

  async tick() {
    this.#polling = true;
    try {
      const pending = this.#pending;
      if (pending && !this.#writing && !this.#fleet.stopping) await this.#reconcile(pending);
      for (const [id, task] of this.#watch) {
        const node = this.#fleet.nodes.find(n => n.state.id === id);
        if (this.#fleet.stopping) return;
        let status = 'interrupted';
        if (node && (node.modelDownloads || this.#agents) && task.target === node.endpointId) {
          if (!node.fresh || this.#fleet.busy.has(id)) continue;
          try {
            const job = (await node.downloads()).flatMap(jobView).find(j => j.id === task.job && j.model === task.model);
            if (job?.running) continue;
            if (job && job.status !== 'completed') status = job.status;
            else {
              const found = (await node.modelLibrary()).some(m => m.name === task.model && m.installed);
              status = found ? 'verified' : 'unverified';
              if (found) node.invalidateCatalog();
            }
          } catch { continue; }
        }
        if (this.#watch.get(id) === task) {
          this.#fleet.store.modelOperation(id, 'pull', task.model, task.who, { status, job: task.job });
          this.#watch.delete(id);
        }
      }
    } finally { this.#polling = false; }
  }

  async request(input: Input, who: string): Promise<unknown> {
    const n = this.#fleet.nodes.find(n => n.state.id === input.node);
    if (!n || !n.matches(input.url)) throw new Refused('Refresh the server list');
    const { action, model } = input;
    const id = n.state.id;
    const routes = this.#routes.filter(r => r.node === id && n.matches(r.url));
    const binding = this.#agents?.find(b => b.node === id && n.matches(b.url));
    const call = binding?.call;
    const inferenceNode = () => {
      // A volume groups downloads. The writer's hardware says nothing about a peer's runtime.
      const target = input.inferenceNode === undefined || input.inferenceNode === id ? n :
        this.#fleet.nodes.find(peer => peer.state.id === input.inferenceNode && !!n.modelVolume &&
          peer.modelVolume === n.modelVolume && peer.matches(input.inferenceUrl));
      if (!target) throw new Refused('Refresh inference server and download volume');
      return target;
    };
    const library = async () => {
      const target = inferenceNode();
      const [rows, remote, runtimes] = await Promise.all([
        n.modelLibrary(), target === n ? null : target.modelLibrary().catch(() => []),
        target.backendCatalog().catch(() => null),
      ]);
      const report = call ? await inspectAgent(call,id).catch(() => null) : null;
      const allowed = (repo: string) => {
        if (!binding?.repositories.includes(repo)) return false;
        if (!call) return true;
        const key = 'models--' + repo.toLowerCase().replace('/','--');
        return report?.kind === 'direct' && timely(report) && !report.truncated &&
          !report.models.some(m => m.repo.toLowerCase() === key) &&
          !report.entries.some(e => e.repo.toLowerCase() === key && (e.linked || e.location !== 'shared'));
      };
      const variants = new Map<string, typeof rows[number] | null>();
      for (const row of remote ?? rows) variants.set(row.name, variants.has(row.name) ? null : row);
      const seen = new Set<string>(), ambiguous = new Set<string>();
      for (const row of rows) {
        if (seen.has(row.name)) ambiguous.add(row.name);
        seen.add(row.name);
      }
      return rows.map(({ repositories, variantKey, ...item }) => {
        const variant = variants.get(item.name);
        const same = variant && !ambiguous.has(item.name) && (!remote || (repositories?.length &&
          variantKey && variantKey === variant.variantKey && variant.recipe === item.recipe &&
          variant.size === item.size && variant.type === item.type && variant.requiredBackend === item.requiredBackend &&
          JSON.stringify(variant.repositories) === JSON.stringify(repositories)));
        const hardware = compatibility(variant ?? item, same && target.fresh && !target.retired ? runtimes?.items ?? null : null);
        const blocked = item.eligible && !!this.#agents && !(repositories?.length && repositories.every(allowed) &&
          !report?.models.some(m => m.model === item.name));
        return { ...item, hardware, eligible: item.eligible && !blocked && hardware.state === 'ready', blocked };
      });
    };
    const route = routes.find(r => r.model === model);
    if (action === 'activity') return {
      audit: this.#fleet.store.modelOperations(id).filter(a => ['pull', 'pause', 'cancel'].includes(a.action)),
      watching: this.#watch.has(id),
    };
    if (action === 'intelligence' || action === 'inspect' || action === 'summary' || action === 'storage') {
      const agent = call ? await inspectAgent(call,id).catch(() => null) : null;
      const available = { agent, offline: !!call && !agent, unresolved: !!this.#pending && !this.#writing };
      if (action === 'storage') return available;
      const digest = (name: string) => routes.find(r => r.model === name)?.sha256 ??
        agent?.models.find(m => m.model === name)?.sha256 ?? (call && !agent ? undefined : null);
      const audit = this.#fleet.store.modelOperations(id);
      const storage = action === 'summary' ? [] : await Promise.all(routes.map(async r => ({
        model: r.model, volume: r.volume, peers: this.#routes.filter(p => p.shared === r.shared).map(p => p.node),
        detail: await inspectRoute(r).catch(() => null),
      })));
      const extra = action === 'intelligence' || (action === 'inspect' && input.intelligence === true) ?
        await intelligence({ fleet: this.#fleet, selected: n, url: input.url, bindings: this.#agents, report: agent,
          routes, storage, audit, pending: () => !!this.#pending, writing: () => this.#writing,
          watching: () => this.#watch.size > 0 }).catch(() => { throw new Refused('Refresh storage and server inventory'); }) : null;
      if (action === 'intelligence') return extra;
      const endpoint = n.endpointId;
      const measurements = audit.filter(a => a.action === 'benchmark' && a.data.endpoint === endpoint &&
        a.data.digest === digest(a.model));
      const comparisons = [...new Set(measurements.map(a => a.model))].map(name => {
        const samples = measurements.filter(a => a.model === name).map(a => a.data);
        const copy = audit.find(a => a.model === name && (a.action === 'move' || a.action === 'switch') && a.data.copied &&
          a.data.endpoint === endpoint && a.data.target === 'local' && a.data.sha256 === digest(name));
        return { model: name, result: comparePlacement(samples, number(copy?.data.seconds)) };
      });
      if (action === 'summary') return { comparisons };
      return { ...available, ...(extra ? { intelligence: extra } : {}), storage, audit, comparisons, move: this.#moves.get(id) ?? null, watching: this.#watch.has(id) };
    }
    try {
      const verifyRuntime = async () => {
        if (!await n.verifyModel(String(model)).catch(() => false)) throw new Refused('Refresh model and backend compatibility');
      };
      if (action === 'cachePlan' && call && !routes.length && typeof model === 'string') {
        const report = await inspectAgent(call,id);
        if (!timely(report) || !n.fresh) throw new Refused('Stale server or agent inventory');
        if (report.kind !== 'view' || report.truncated || !report.models.some(m => m.model === model)) {
          throw new Refused('Check agent inventory and mapping');
        }
        await verifyRuntime();
        const plan = await reviewedPlan(call,model);
        if (!timely(report) || !n.fresh || n.retired || !n.matches(input.url)) throw new Refused('Stale placement plan');
        return plan;
      }
      if (action === 'library') return { items: await library(), free: await n.storageFree().catch(() => null) };
      if (action === 'jobs') return { items: (await n.downloads()).flatMap(jobView) };
      if (typeof model !== 'string' || !model || input.confirm !== n.state.name) throw new Refused('Type the server name');
      const valid = () => {
        if (n.state.production && ['benchmark','move','read','switch'].includes(String(action))) {
          throw new Refused('Production server protected');
        }
        if (n.retired || !n.fresh || this.#fleet.stopping || n.maintenance(Date.now()).until ||
            n.state.name !== input.confirm || !n.matches(input.url)) throw new Refused('Server unavailable or changed');
      };
      valid();
      if (action === 'benchmark') return await this.#benchmark(n, model, input, who, route, call);
      const writesFiles = action === 'switch' || action === 'move' || action === 'pull';
      if (writesFiles && this.#pending) throw new Refused('Unresolved storage switch. Check agent status');
      if (this.#fleet.busy.has(id) || (writesFiles && this.#writing)) throw new Refused('Another operation is in progress');
      if (writesFiles) this.#writing = true;
      this.#fleet.busy.add(id);
      let background = false;
      const release = () => {
        if (writesFiles) this.#writing = false;
        this.#fleet.busy.delete(id);
        this.#moves.delete(id);
      };
      const log = (status: string, extra = {}) => this.#fleet.store.modelOperation(id, String(action), model, who, { status, ...extra });
      try {
        if (action === 'switch' || action === 'read') {
          if (!call || routes.length) throw new Refused('Check agent and route configuration');
          const recheck = async () => {
            const report = await inspectAgent(call,id);
            if (!timely(report)) throw new Refused('Stale agent inventory');
            if (report.truncated || !(action === 'read' ? report.reads : report.moves) ||
                !report.models.some(m => m.model === model && m.location !== 'unknown')) throw new Refused('Check agent permissions');
            if (action === 'switch') await verifyRuntime();
            if ((await n.residents()).loaded.length || (await n.downloads()).some(j => j.running !== false)) {
              throw new Refused('An idle server with no loaded models is required');
            }
            valid();
            if (!timely(report) || this.#watch.size || (action === 'read' ? n.state.commands !== true :
                n.modelPlacement !== true || n.state.requiredModels.length || n.synthetic)) throw new Refused('Check grants and server workload');
          };
          await recheck();
          if (action === 'read') {
            try {
              const { location, sequentialBytes, mbps, randomReads, block, p95ms } = await readResult(call,model);
              log('measured',{ location, sequentialBytes, mbps, randomReads, block, p95ms, endpoint: n.endpointId });
              return { status: 'measured', mbps, p95ms };
            } catch (e) { log('failed'); throw e; }
          }
          const { target, revision } = input;
          const plan = await reviewedPlan(call,model);
          if ((target !== 'local' && target !== 'shared') || target === plan.location || revision !== plan.revision ||
              !plan.fits) throw new Refused('Review storage and available space again');
          await recheck();
          const progress = { model, bytes: 0, total: plan.repositoryBytes };
          const start = performance.now();
          log('started',{ target });
          const work = async () => {
            const job = await call('prepare',{ target, revision, model });
            if (typeof job.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(job.id)) throw Error();
            while (!this.#fleet.stopping && performance.now()-start < 12*3600000) {
              await delay(1000);
              const state = await call('progress',{ id: job.id });
              if (!Number.isSafeInteger(state.bytes) || state.bytes < 0) throw Error();
              progress.bytes = state.bytes;
              if (state.status === 'copying') continue;
              if (state.status !== 'prepared') throw Error();
              await recheck();
              this.#recordPending({ node: id, endpoint: n.endpointId, model, who, job: job.id, target });
              const reply = await call('commit',{ id: job.id }).catch(() => null);
              const result = reply?.status === 'switched' ? reply : await call('progress',{ id: job.id });
              n.invalidateCatalog();
              if (result.status === 'failed') log('failed',{ target });
              else if (result.status === 'switched') log('switched',{ target, endpoint: n.endpointId, copied: plan.needed > 0,
                sha256: plan.sha256, seconds: (performance.now()-start)/1000 });
              else throw Error('Unconfirmed switch');
              this.#recordPending(null);
              return;
            }
            throw Error();
          };
          this.#moves.set(id,progress);
          this.#fleet.track(work().catch(() => {
            if (this.#pending) n.invalidateCatalog();
            log(this.#pending ? 'unknown' : 'failed',{ target });
          }).finally(release));
          background = true;
          return { started: true };
        }
        if (action === 'move') {
          if (this.#watch.has(id) || (this.#agents && this.#watch.size)) throw new Refused('Wait for download verification before switching');
          const target = input.target;
          if (!route || (target !== 'local' && target !== 'shared')) throw new Refused('No managed route');
          const recheck = async () => {
            await verifyRuntime();
            if (!await n.usesCheckpoint(model, route.link)) throw new Refused('The checkpoint does not match the managed link');
            const residents = await n.residents();
            valid();
            if (!n.modelPlacement || residents.loaded.some(m => m.name === model) || n.state.requiredModels.includes(model) ||
                n.synthetic?.model === model) throw new Refused('Check placement permission and unload non-required models first');
          };
          if (!n.modelPlacement) throw new Refused('Enable placement permission first');
          const detail = await inspectRoute(route);
          if (target !== detail.target || detail.bytes !== input.bytes || detail.existing !== input.existing || !detail.fits) {
            throw new Refused('Placement changed or insufficient space');
          }
          await recheck();
          log('started', { target });
          const progress = { model, bytes: 0, total: detail.bytes };
          this.#moves.set(id, progress);
          const start = performance.now();
          const work = relocate(route, target, recheck, bytes => { progress.bytes = bytes; })
            .then(() => {
              n.invalidateCatalog();
              log('switched', { target, endpoint: n.endpointId, sha256: route.sha256, copied: detail.existing === null,
                seconds: (performance.now() - start) / 1000 });
            }, () => log('failed', { target })).finally(release);
          this.#fleet.track(work);
          background = true;
          return { started: true };
        }
        if (typeof action !== 'string' || !['pull', 'pause', 'cancel'].includes(action)) throw new Refused('Unknown model action');
        const permission = () => {
          valid();
          if (!n.modelDownloads || input.volume !== n.modelVolume) throw new Refused('Check model download permission and volume');
        };
        permission();
        if (action === 'pull' && [...this.#watch.keys()].some(peer => peer === id || this.#agents ||
            (n.modelVolume && this.#fleet.nodes.find(p => p.state.id === peer)?.modelVolume === n.modelVolume))) {
          throw new Refused('Waiting for the previous download to finish');
        }
        const jobs = await n.downloads();
        let result;
        if (action === 'pull') {
          const matches = (await library()).filter(m => m.name === model);
          const entry = matches.length === 1 ? matches[0] : null;
          if (entry?.blocked) throw new Refused('Download blocked by repository policy');
          if (!entry?.eligible || !entry.size || entry.size <= 0 || input.size !== entry.size) throw new Refused('Refresh the catalog and size');
          if (jobs.some(j => this.#agents ? j.running !== false : j.running)) throw new Refused('Another download is running');
          if (n.modelVolume) {
            for (const peer of this.#fleet.nodes.filter(p => p !== n && p.modelVolume === n.modelVolume)) {
              if ((await peer.downloads()).some(j => this.#agents ? j.running !== false : j.running)) throw new Refused('Shared volume has an active download');
            }
          }
          const free = await n.storageFree();
          if (free === null || free < entry.size * 1e9) throw new Refused('Insufficient or unknown free space');
          permission();
          if (!inferenceNode().fresh) throw new Refused('Refresh inference server');
          log('requested');
          result = await n.backendRequest('/v1/pull', { model_name: model, stream: true, subscribe: false, do_not_upgrade: true });
        } else {
          const job = jobs.flatMap(jobView).find(j => j.id === input.job && j.model === model && j.running);
          if (!job) throw new Refused('Refresh active model jobs');
          permission();
          log('requested');
          result = await n.backendRequest('/v1/downloads/control', { id: job.id, action });
        }
        const snapshot = jobView(result)[0];
        if (!snapshot || snapshot.model !== model) throw new Refused('Unverified response. Refresh jobs before retrying');
        if (action === 'pull') {
          const target = n.endpointId;
          this.#watch.set(id, { model, who, job: snapshot.id, target });
          log('downloading', { job: snapshot.id, target });
        } else log(snapshot.status, { job: snapshot.id });
        return snapshot;
      } finally { if (!background) release(); }
    } catch (e) {
      if (e instanceof Refused) throw e;
      throw new Refused('Cannot verify the operation. Check storage and server jobs before retrying');
    }
  }

  async #benchmark(n: NodeCollector, model: string, input: Input, who: string, route?: Route, call?: Call) {
    const { location, profile } = input;
    if ((location !== 'local' && location !== 'shared') || typeof profile !== 'string' ||
        !profile.trim() || profile.length > 64) throw new Refused('Choose the storage and execution profile');
    const report = !route && call ? await inspectAgent(call,n.state.id) : null;
    if (report && !timely(report)) throw new Refused('Stale agent inventory');
    const mapped = report?.models.find(m => m.model === model);
    const digest = route?.sha256 ?? mapped?.sha256 ?? null;
    const sample = async () => {
      if (!mapped || !call) return null;
      const value = await call('sample',{ model });
      if (value.location !== location || mapped.location !== location || value.sha256 !== digest || !value.counters) throw new Refused('Storage mapping changed');
      return value.counters;
    };
    const loaded = () => n.state.models.find(m => m.name === model);
    const fingerprint = () => runtimeFingerprint(n,input.url,model,digest,!!mapped);
    const before = fingerprint();
    if (route && ((await inspectRoute(route)).current !== location || !await n.usesCheckpoint(model, route.link))) {
      throw new Refused('Check the storage route and registered checkpoint');
    }
    if (n.retired || !n.fresh || n.state.name !== input.confirm) throw new Refused('Refresh the server first');
    const initial = await sample();
    if (n.state.production || !n.matches(input.url) || (report && !timely(report))) throw new Refused('Refresh benchmark permissions');
    const [result] = await this.#probes.run({ kind: 'benchmark', model, targets: [{ node: n.state.id,
      url: input.url, confirm: input.confirm }] }, who,
      () => !n.state.production && n.matches(input.url) && n.state.name === input.confirm && (!report || timely(report)));
    if (!result || result.outcome !== 'passed') throw new Refused(result?.reason ?? 'No successful measurement');
    if (n.retired || !loaded() || fingerprint() !== before || (route && (await inspectRoute(route)).current !== location)) {
      throw new Refused('Profile changed during the test');
    }
    const final = await sample();
    const io = initial && final ? countersDelta(initial,final) : null;
    if (io && report?.memory.scope !== 'host') {
      io.disk = io.faults = null;
      if (report?.memory.scope !== 'container') io.rx = null;
    }
    const data = { location, endpoint: n.endpointId, digest, io, scope: report?.memory.scope, profile: profile.trim(), fingerprint: before, duration: result.duration,
      ttft: result.ttft, tokens: result.tokens, batch: result.batch, managed: !!route };
    this.#fleet.store.modelOperation(n.state.id, 'benchmark', model, who, data);
    return data;
  }
}
