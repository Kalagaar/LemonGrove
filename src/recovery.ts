import type { Fleet, NodeCollector } from './collector.ts';
import type { Recovery } from './policy.ts';

export const AUTOMATIC = '[automatic recovery]';
type Attempt = (node: NodeCollector, model: string, action: 'load' | 'pin', policy: Recovery) => Promise<void>;
interface Pending { policy: Recovery; last: number; due: Map<string, number> }

/** No timer can send a command on stale data. Only fresh observations advance the schedule. */
export class RecoveryMonitor {
  #fleet: Fleet;
  #attempt: Attempt;
  #pending = new WeakMap<NodeCollector, Pending>();
  constructor(fleet: Fleet, attempt: Attempt) { this.#fleet = fleet; this.#attempt = attempt; }

  check(): void {
    if (this.#fleet.stopping) return;
    const now = Date.now();
    for (const node of this.#fleet.nodes) {
      const policy = node.recovery;
      const s = node.state;
      if (!policy || !s.commands || !node.fresh || node.maintenance(now).until || s.command) {
        this.#pending.delete(node);
        continue;
      }
      const t = s.lastSeen!;
      let pending = this.#pending.get(node);
      if (!pending || pending.policy !== policy) {
        pending = { policy, last: 0, due: new Map() };
        this.#pending.set(node, pending);
      }
      if (pending.last === t) continue;
      pending.last = t;
      for (const model of s.requiredModels) {
        const loaded = s.models.find((m) => m.name === model);
        if (loaded && (policy.mode !== 'pin' || loaded.pinned)) {
          pending.due.delete(model);
          continue;
        }
        const due = pending.due.get(model) ?? now + policy.delay * 1000;
        pending.due.set(model, due);
        if (t < due) continue;
        pending.due.set(model, now + 60_000);
        this.#fleet.track(this.#try(node, model, loaded ? 'pin' : 'load', policy, now));
        break;
      }
    }
  }

  async #try(node: NodeCollector, model: string, action: 'load' | 'pin', policy: Recovery, now: number): Promise<void> {
    try {
      const past = this.#fleet.store.recentAttempts(node.state.id, model, AUTOMATIC, now - 3600_000);
      if (past.length >= policy.attempts) throw new Error('Hourly attempt limit reached');
      if (past.length && now - past[0]! < 60_000) return;
      await this.#attempt(node, model, action, policy);
    } catch (e) {
      if (node.retired || node.recovery !== policy || node.maintenance(Date.now()).until || this.#fleet.stopping) return;
      const reason = e instanceof Error ? e.message : 'Preflight failed';
      node.recoveryIssues.set(model, { rule: 'recovery', model, severity: 'critical', message: 'Automatic recovery of ' + model + ' paused. ' + reason });
      this.#fleet.changed();
    }
  }
}
