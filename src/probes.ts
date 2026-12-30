import { running } from './hardware.ts';
import { randomUUID } from 'node:crypto';
import type { Fleet, NodeCollector } from './collector.ts';
import { InferenceError } from './inference.ts';
import type { Kind, Probe } from './performance.ts';
import { Refused } from './settings.ts';

const LIMIT = 3;
const MINUTE = 60000;

function available(node: NodeCollector, model: string) {
  const s = node.state;
  if (node.retired || !s.commands || !node.fresh || node.maintenance(Date.now()).until !== null) return false;
  if (s.command || s.models.some((m) => m.busy || m.running || m.waiting)) return false;
  if ((s.meters.cpu ?? 0) >= 85 || (s.meters.gpu ?? 0) >= 85 || (s.meters.npu ?? 0) >= 85) return false;
  return s.models.some((m) => m.name === model && m.type === 'llm' && m.status === 'ready');
}

/** Manual and scheduled work share the command lock. A skipped preflight is not a failed inference. */
export class Probes {
  #fleet: Fleet;
  #running = new Map<string, AbortController>();

  constructor(fleet: Fleet) { this.#fleet = fleet; }

  start() {
    const timer = setInterval(() => {
      if (!this.#fleet.stopping) this.#fleet.track(this.tick().catch(() => console.error('Could not run model checks')));
    }, 30000).unref();
    return () => {
      clearInterval(timer);
      for (const controller of this.#running.values()) controller.abort();
    };
  }

  #next(node: NodeCollector) {
    const check = node.synthetic;
    if (!check) return null;
    return Math.max(check.since, this.#fleet.store.probes.last(node.state.id, 'synthetic', check.model)) + check.minutes * MINUTE;
  }

  view(id: string) {
    return { items: this.#fleet.store.probes.list(id), nodes: this.#fleet.nodes.map((n) => ({
      id: n.state.id, next: this.#next(n), running: this.#running.has(n.state.id),
      models: n.state.models.filter(m => n.canCheck(m.name)).map((m) => m.name),
    })) };
  }

  async tick(now = Date.now()) {
    const tasks: Promise<Probe>[] = [];
    // Oldest deadline first so a large fleet cannot starve the last configured servers.
    const due = this.#fleet.nodes.map((node) => ({ node, next: this.#next(node) ?? Infinity }))
      .filter((entry) => entry.next <= now).sort((a, b) => a.next - b.next);
    for (const { node } of due) {
      if (this.#fleet.stopping || this.#running.size >= LIMIT) break;
      const check = node.synthetic;
      if (!node.state.commands || !check || this.#fleet.busy.has(node.state.id)) continue;
      tasks.push(this.#run(node, check.model, 'synthetic', null, randomUUID(), now));
    }
    await this.#batch(tasks);
  }

  async run(input: Record<string, unknown>, who: string, guard?: () => boolean): Promise<Probe[]> {
    const { targets, model, kind } = input;
    if ((kind !== 'benchmark' && kind !== 'synthetic') || typeof model !== 'string' || !model ||
        !Array.isArray(targets) || !targets.length || targets.length > (kind === 'benchmark' ? LIMIT : 1)) {
      throw new Refused('Choose a model and up to three servers for a benchmark, or one for a check');
    }
    const now = Date.now();
    const nodes = targets.map((target) => {
      const node = this.#fleet.nodes.find((n) => n.state.id === target?.node);
      if (!node || !node.matches(target.url) || target.confirm !== node.state.name || !node.state.commands) {
        throw new Refused('Check server names, addresses and command permissions');
      }
      if (kind === 'synthetic' && node.synthetic?.model !== model) throw new Refused('Enable a check for this model first');
      if (!node.state.models.some((m) => m.name === model && m.type === 'llm')) throw new Refused('Select a loaded chat model');
      if (this.#fleet.busy.has(node.state.id) || now - this.#fleet.store.probes.last(node.state.id, kind, model) < MINUTE) {
        throw new Refused('Server busy or tested in the last minute');
      }
      return node;
    });
    if (new Set(nodes).size !== nodes.length || this.#running.size + nodes.length > LIMIT || this.#fleet.stopping) {
      throw new Refused('Select distinct servers and wait for other tests to finish');
    }
    const batch = randomUUID();
    return this.#batch(nodes.map((n) => this.#run(n, model, kind, who, batch, now, guard)));
  }

  async #batch(tasks: Promise<Probe>[]) {
    // Keep every sibling tracked during shutdown even if one database write fails.
    const outcomes = await Promise.allSettled(tasks);
    return outcomes.map((r) => {
      if (r.status === 'rejected') throw r.reason;
      return r.value;
    });
  }

  async #run(node: NodeCollector, model: string, kind: Kind, who: string | null, batch: string, t: number, guard?: () => boolean) {
    const id = node.state.id, check = node.synthetic;
    const controller = new AbortController();
    const valid = () => (!guard || guard()) && !this.#fleet.stopping && !controller.signal.aborted && !node.retired && node.state.commands &&
      (kind === 'benchmark' || node.synthetic === check) && !node.maintenance(Date.now()).until;
    const off = this.#fleet.onChange(() => { if (!valid()) controller.abort(); });
    this.#fleet.busy.add(id);
    this.#running.set(id, controller);
    const result: Probe = { t, node: id, model, kind, who, batch, outcome: 'skipped', reason: 'Busy, stale or in maintenance',
      duration: null, ttft: null, tokens: null };
    try {
      if (valid() && available(node, model)) {
        const [runtime, files] = await Promise.all([
          node.backendCatalog().catch(() => null), node.diskModels().catch(() => null),
        ]);
        const residents = await node.residents().catch(() => null);
        const target = residents?.loaded.find((m) => m.name === model && !m.helper && m.type === 'llm');
        const disk = files?.filter(d => d.name === model);
        const verified = target && disk && runtime && residents?.loaded.filter(m => m.name === model).length === 1 &&
          running(target, runtime.items, target.backend) &&
          (!disk.length ? !node.catalog.some(m => m.name === model) : disk.length === 1 && disk[0]!.recipe === target.recipe &&
            running(disk[0]!, runtime.items, target.backend ?? target.requiredBackend ?? undefined));
        if (!verified) result.reason = 'Refresh model and backend compatibility';
        if (verified && target?.ready && !residents?.loaded.some((m) => m.busy) && valid() && available(node, model)) {
          const timeout = AbortSignal.timeout(20000);
          const started = performance.now();
          try {
            const measurement = await node.inference(model, kind, AbortSignal.any([controller.signal, timeout]));
            Object.assign(result, measurement, { outcome: 'passed', reason: null });
          } catch (e) {
            result.outcome = 'failed';
            result.duration = performance.now() - started;
            result.reason = timeout.aborted ? 'Timeout' : e instanceof InferenceError ? e.message : 'Connection or stream error';
          }
          if (!valid()) {
            result.outcome = 'skipped';
            result.reason = 'Cancelled after a state change';
          }
        } else result.reason = 'Could not confirm an idle, loaded model';
      }
      this.#fleet.store.probes.add(result);
      if (kind === 'synthetic' && result.outcome !== 'skipped') node.signals.check(model, result.reason);
      return result;
    } finally {
      off();
      this.#running.delete(id);
      this.#fleet.busy.delete(id);
      this.#fleet.changed();
    }
  }
}
