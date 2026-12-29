import type { DatabaseSync } from 'node:sqlite';
import type { Change } from './types.ts';
import type { Warning } from './alerts.ts';
import type { Store } from './store.ts';

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b);
  return (sorted[Math.floor((values.length - 1) / 2)]! + sorted[Math.floor(values.length / 2)]!) / 2;
}

/** Newest first. Require complete, disjoint windows so missing latency cannot masquerade as zero. */
export function compare(values: (number | null)[]): Change | null {
  if (values.length !== 25 || values.some((v) => v == null || v < 0)) return null;
  const recent = median(values.slice(0, 5) as number[]);
  const baseline = median(values.slice(5) as number[]);
  return baseline > 0 ? { recent, baseline, percent: 100 * (recent - baseline) / baseline } : null;
}

export class ModelSignals {
  #alerts = new Map<string, Warning>();
  #clear = new Set<string>();
  reset(group?: 'synthetic' | 'anomaly') {
    const matches = (key: string) => !group || key.startsWith('synthetic:') === (group === 'synthetic');
    for (const key of this.#alerts.keys()) if (matches(key)) this.#alerts.delete(key);
    for (const key of this.#clear) if (matches(key)) this.#clear.delete(key);
  }
  warnings() { return [...this.#alerts.values()]; }
  resolved(w: Warning) { return this.#clear.has(w.rule + ':' + w.model); }

  #update(w: Warning, active: boolean) {
    const key = w.rule + ':' + w.model;
    if (active) { this.#clear.delete(key); this.#alerts.set(key, w); }
    else { this.#alerts.delete(key); this.#clear.add(key); }
  }

  check(model: string, reason: string | null) {
    this.#update({ rule: 'synthetic', model, severity: 'critical',
      message: 'Synthetic check failed for ' + model + ' · ' + reason }, reason !== null);
  }

  observe(store: Store, node: string, model: string, threshold: number, hasLatency: boolean) {
    const stats = store.performance(node, model);
    const assess = (rule: 'slowdown' | 'latency', change: Change | null) => {
      if (!change) return;
      // Freeze the reference during an incident so sustained regressions do not heal themselves.
      const pinned = store.incidents.reference(node, model, rule);
      const baseline = pinned ?? change.baseline;
      const delta = 100 * (change.recent - baseline) / baseline * (rule === 'slowdown' ? -1 : 1);
      const label = rule === 'slowdown' ? 'Generation slower' : 'First token slower';
      this.#update({ rule, model, baseline, severity: 'warning',
        message: label + ' by ' + Math.round(delta) + '% for ' + model + ' vs ' + Number(baseline.toFixed(3)) +
          (rule === 'slowdown' ? ' tokens/s.' : ' s.') }, pinned ? delta > threshold / 2 : delta >= threshold);
    };
    assess('slowdown', stats.speed);
    if (hasLatency) assess('latency', stats.latency);
  }
}

export interface Measurement { duration: number; ttft: number; tokens: number | null }
export type Kind = 'benchmark' | 'synthetic';
export interface Probe {
  t: number; node: string; model: string; kind: Kind; outcome: 'passed' | 'failed' | 'skipped';
  reason: string | null; duration: number | null; ttft: number | null; tokens: number | null;
  who: string | null; batch: string;
}

export class ProbeLog {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; }

  add(r: Probe) {
    this.#db.prepare(`INSERT INTO probe(t,node,model,kind,outcome,reason,duration,ttft,tokens,who,batch)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(r.t, r.node, r.model, r.kind, r.outcome, r.reason,
      r.duration, r.ttft, r.tokens, r.who, r.batch);
  }

  last(node: string, kind: Kind, model: string): number {
    return Number(this.#db.prepare('SELECT max(t) t FROM probe WHERE node=? AND kind=? AND model=?')
      .get(node, kind, model)!['t'] ?? 0);
  }

  list(node = '') {
    return this.#db.prepare("SELECT * FROM probe WHERE (?='' OR node=?) ORDER BY id DESC LIMIT 100")
      .all(node, node) as unknown as Probe[];
  }
}
