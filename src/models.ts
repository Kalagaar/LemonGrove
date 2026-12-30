import { createHash } from 'node:crypto';
import type { Fleet, NodeCollector } from './collector.ts';
import { inspectRoute, relocate, type Route } from './placement.ts';
import type { Probes } from './probes.ts';
import { Refused } from './settings.ts';

type Input = Record<string, unknown>;
function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor(sorted.length / 2)]! + sorted[Math.floor((sorted.length - 1) / 2)]!) / 2;
}

/** Newest result defines the cohort. Compare identical output lengths, including first token latency. */
export function comparePlacement(samples: Input[], copySeconds: number | null) {
  const first = samples[0];
  if (!first?.fingerprint || !Number.isSafeInteger(first.tokens) || Number(first.tokens) < 16) return null;
  function stats(location: string) {
    const rows = samples.filter(r => r.location === location && r.profile === first!.profile &&
      r.fingerprint === first!.fingerprint && r.tokens === first!.tokens &&
      typeof r.duration === 'number' && r.duration > 0 && typeof r.ttft === 'number' && r.ttft >= 0).slice(0, 15);
    if (rows.length < 3) return null;
    const duration = median(rows.map(r => Number(r.duration)));
    return { duration, count: rows.length, ttft: median(rows.map(r => Number(r.ttft))), rate: Number(first!.tokens) * 1000 / duration };
  }
  const local = stats('local'), shared = stats('shared');
  if (!local || !shared) return null;
  const delta = shared.duration - local.duration;
  return { local, shared, fastest: delta === 0 ? 'tie' : delta > 0 ? 'local' : 'shared',
    payback: copySeconds !== null && delta > 0 ? Math.ceil(copySeconds * 1000 / delta) : null,
    balanced: local.duration * 1.1 < shared.duration ? 'local' : 'shared', profile: first.profile, tokens: first.tokens };
}

const number = (v: unknown) => typeof v === 'number' && v >= 0 && Number.isFinite(v) ? v : null;
function jobView(job: Input) {
  if (job.type !== 'model' || typeof job.id !== 'string' || typeof job.model_name !== 'string') return [];
  return [{ id: job.id, model: job.model_name, status: String(job.status), running: job.running === true,
    percent: number(job.percent), received: number(job.cumulative_bytes_downloaded ?? job.overall_bytes_downloaded),
    total: number(job.total_download_size) }];
}

export class Models {
  #fleet: Fleet;
  #probes: Probes;
  #routes: Route[];
  #moves = new Map<string, { model: string; bytes: number; total: number }>();
  #writing = false;
  #watch = new Map<string, { model: string; who: string; job: string; target: string }>();
  #polling = false;

  constructor(fleet: Fleet, probes: Probes, routes: Route[]) {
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

  start() {
    const timer = setInterval(() => {
      if (!this.#fleet.stopping && !this.#polling && this.#watch.size) {
        this.#fleet.track(this.tick().catch(() => console.error('Download verification failed')));
      }
    }, 5000).unref();
    return () => clearInterval(timer);
  }

  async tick() {
    this.#polling = true;
    try {
      for (const [id, task] of this.#watch) {
        const node = this.#fleet.nodes.find(n => n.state.id === id);
        if (this.#fleet.stopping) return;
        let status = 'interrupted';
        if (node?.modelDownloads && task.target === node.endpointId) {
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
    const route = routes.find(r => r.model === model);
    if (action === 'activity') return {
      audit: this.#fleet.store.modelOperations(id).filter(a => ['pull', 'pause', 'cancel'].includes(a.action)),
      watching: this.#watch.has(id),
    };
    if (action === 'inspect' || action === 'summary') {
      const audit = this.#fleet.store.modelOperations(id);
      const storage = action === 'summary' ? [] : await Promise.all(routes.map(async r => ({
        model: r.model, volume: r.volume, peers: this.#routes.filter(p => p.shared === r.shared).map(p => p.node),
        detail: await inspectRoute(r).catch(() => null),
      })));
      const endpoint = n.endpointId;
      const measurements = audit.filter(a => a.action === 'benchmark' && a.data.endpoint === endpoint &&
        a.data.digest === (routes.find(r => r.model === a.model)?.sha256 ?? null));
      const comparisons = [...new Set(measurements.map(a => a.model))].map(name => {
        const samples = measurements.filter(a => a.model === name).map(a => a.data);
        const copy = audit.find(a => a.model === name && a.action === 'move' && a.data.copied &&
          a.data.endpoint === endpoint && a.data.target === 'local' && a.data.sha256 === routes.find(r => r.model === name)?.sha256);
        return { model: name, result: comparePlacement(samples, number(copy?.data.seconds)) };
      });
      if (action === 'summary') return { comparisons };
      return { storage, audit, comparisons, move: this.#moves.get(id) ?? null, watching: this.#watch.has(id) };
    }
    try {
      if (action === 'library') return { items: await n.modelLibrary(), free: await n.storageFree().catch(() => null) };
      if (action === 'jobs') return { items: (await n.downloads()).flatMap(jobView) };
      if (typeof model !== 'string' || !model || input.confirm !== n.state.name) throw new Refused('Type the server name');
      const valid = () => {
        if (n.retired || !n.fresh || this.#fleet.stopping || n.maintenance(Date.now()).until ||
            n.state.name !== input.confirm || !n.matches(input.url)) throw new Refused('Server unavailable or changed');
      };
      valid();
      if (action === 'benchmark') return await this.#benchmark(n, model, input, who, route);
      const writesFiles = action === 'move' || action === 'pull';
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
        if (action === 'move') {
          if (this.#watch.has(id)) throw new Refused('Wait for download verification before switching');
          const target = input.target;
          if (!route || (target !== 'local' && target !== 'shared')) throw new Refused('No managed route');
          const recheck = async () => {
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
        if (action === 'pull' && this.#watch.has(id)) throw new Refused('Waiting for the previous download to finish');
        const jobs = await n.downloads();
        let result;
        if (action === 'pull') {
          const entry = (await n.modelLibrary()).find(m => m.name === model);
          if (!entry?.eligible || !entry.size || entry.size <= 0 || input.size !== entry.size) throw new Refused('Refresh the catalog and size');
          if (jobs.some(j => j.running)) throw new Refused('Another download is running');
          if (n.modelVolume) {
            for (const peer of this.#fleet.nodes.filter(p => p !== n && p.modelVolume === n.modelVolume)) {
              if ((await peer.downloads()).some(j => j.running)) throw new Refused('Shared volume has an active download');
            }
          }
          const free = await n.storageFree();
          if (free === null || free < entry.size * 1e9) throw new Refused('Insufficient or unknown free space');
          permission();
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

  async #benchmark(n: NodeCollector, model: string, input: Input, who: string, route?: Route) {
    const { location, profile } = input;
    if ((location !== 'local' && location !== 'shared') || typeof profile !== 'string' ||
        !profile.trim() || profile.length > 64) throw new Refused('Choose the storage and execution profile');
    const loaded = () => n.state.models.find(m => m.name === model);
    // The launcher may allocate a new HTTP port on every load. It has no bearing on the workload.
    const normalizeLaunch = (args: string[]) => args.map((arg, i) =>
      args[i - 1] === '--port' ? '<port>' : arg.replace(/^--port=\d+$/, '--port=<port>'));
    const fingerprint = () => {
      const m = loaded();
      return createHash('sha256').update(JSON.stringify([input.url, route?.sha256, n.state.version,
        m?.recipe, m?.engine?.backend, m?.engine?.version, m?.contextTokens, m?.device, normalizeLaunch(m?.launch ?? [])])).digest('hex');
    };
    const before = fingerprint();
    if (route && ((await inspectRoute(route)).current !== location || !await n.usesCheckpoint(model, route.link))) {
      throw new Refused('Check the storage route and registered checkpoint');
    }
    if (n.retired || !n.fresh || n.state.name !== input.confirm) throw new Refused('Refresh the server first');
    const [result] = await this.#probes.run({ kind: 'benchmark', model, targets: [{ node: n.state.id,
      url: input.url, confirm: input.confirm }] }, who);
    if (!result || result.outcome !== 'passed') throw new Refused(result?.reason ?? 'No successful measurement');
    if (n.retired || !loaded() || fingerprint() !== before || (route && (await inspectRoute(route)).current !== location)) {
      throw new Refused('Profile changed during the test');
    }
    const data = { location, endpoint: n.endpointId, digest: route?.sha256 ?? null, profile: profile.trim(), fingerprint: before, duration: result.duration,
      ttft: result.ttft, tokens: result.tokens, batch: result.batch, managed: !!route };
    this.#fleet.store.modelOperation(n.state.id, 'benchmark', model, who, data);
    return data;
  }
}
