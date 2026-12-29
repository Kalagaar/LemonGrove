import type { Warning } from './alerts.ts';
import type { NodeState } from './types.ts';

export const metrics = {
  cpu: 'CPU (%)', gpu: 'GPU (%)', vram: 'GPU memory (%)', ram: 'RAM (%)',
  freeDisk: 'Free disk (GB)', queue: 'Queued requests', speed: 'Generation (tokens/s)',
  ttft: 'Time to first token (s)', required: 'Missing required model',
};
export type Metric = keyof typeof metrics;
export interface Rule {
  metric: Metric;
  threshold: number;
  clear: number;
  seconds: number;
  cooldown: number;
  severity: 'info' | 'warning' | 'critical';
}
export interface Recovery { mode: 'reload' | 'pin'; delay: number; attempts: number; shared: boolean }
export interface Policy { rules: Rule[]; recovery?: Recovery }

function object(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('Invalid monitoring settings');
  return v as Record<string, unknown>;
}
function bounded(v: unknown, min: number, max: number, label: string, integer = true): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || (integer && !Number.isInteger(v)) || v < min || v > max) {
    throw new Error(label + ' must be between ' + min + ' and ' + max);
  }
  return v;
}
const low = (k: Metric) => k === 'freeDisk' || k === 'speed';

export function parsePolicy(input: unknown): Policy {
  const raw = object(input);
  const items = raw['rules'];
  if (!Array.isArray(items) || items.length > Object.keys(metrics).length) throw new Error('Invalid list of rules');
  const seen = new Set<Metric>();
  const rules = items.map((item): Rule => {
    const row = object(item);
    const metric = row['metric'] as Metric;
    if (typeof metric !== 'string' || !Object.hasOwn(metrics, metric) || seen.has(metric)) throw new Error('Unknown or duplicate metric');
    seen.add(metric);
    const severity = row['severity'];
    if (severity !== 'info' && severity !== 'warning' && severity !== 'critical') throw new Error('Choose a severity');
    const seconds = bounded(row['seconds'], 0, 86400, 'Duration in seconds');
    const max = ['cpu', 'gpu', 'vram', 'ram'].includes(metric) ? 100 : 1e9;
    const value = (v: unknown) => metric === 'required' ? 0 : bounded(v, 0, max, metrics[metric], metric === 'queue');
    const threshold = value(row['threshold']), clear = value(row['clear'] ?? threshold);
    if (low(metric) ? clear < threshold : clear > threshold) throw new Error('Check the recovery threshold for ' + metrics[metric]);
    const cooldown = bounded(row['cooldown'] ?? 0, 0, 86400, 'Notification cooldown');
    return { metric, threshold, clear, seconds, severity, cooldown };
  });
  const result: Policy = { rules };
  if (raw['recovery'] != null) {
    const r = object(raw['recovery']);
    const mode = r['mode'];
    if (mode !== 'reload' && mode !== 'pin') throw new Error('Choose a recovery mode');
    result.recovery = { mode, shared: r['shared'] === true, delay: bounded(r['delay'], 10, 86400, 'Recovery delay'),
      attempts: bounded(r['attempts'], 1, 5, 'Hourly attempts') };
  }
  return result;
}

export type Performance = { speed: number | null; ttft: number | null };
function reading(n: NodeState, metric: Metric, performance: Performance): number | null {
  const percent = (used: number | null, total: number | null) => used != null && total && total > 0 ? 100 * used / total : null;
  switch (metric) {
    case 'cpu': case 'gpu': return n.meters[metric];
    case 'vram': return percent(n.meters.gpuMem, n.gpuMemTotal);
    case 'ram': return percent(n.meters.ram, n.ramTotal);
    case 'freeDisk': return n.specs?.diskFree == null ? null : n.specs.diskFree / 1e9;
    case 'queue': return n.models.some((m) => m.waiting === null) ? null : n.models.reduce((count, m) => count + m.waiting!, 0);
    case 'speed': case 'ttft': return performance[metric];
    case 'required': return null;
  }
}

/** Advance timers on observations, never on a dashboard refresh or another server's poll. */
export class Thresholds {
  #pending = new Map<string, number>();
  #active = new Map<string, Warning>();
  #cleared = new Set<string>();
  reset(): void { this.#active.clear(); this.#pending.clear(); this.#cleared.clear(); }
  warnings(): Warning[] { return [...this.#active.values()]; }
  clearFor(rule: string): boolean { return this.#cleared.has(rule); }

  sample(n: NodeState, rules: Rule[], t: number, performance: Performance): void {
    this.#cleared.clear();
    for (const r of rules) {
      const k = r.metric;
      if (k === 'required') {
        for (const name of n.requiredModels) {
          const missing = !n.models.some((m) => m.name === name);
          this.#update('required:' + name, r, t, missing, !missing, 'Required model ' + name + ' is not loaded.', name);
        }
        continue;
      }
      const v = reading(n, k, performance);
      if (v == null) {
        this.#pending.delete(k);
        continue;
      }
      const trigger = low(k) ? v < r.threshold : v > r.threshold;
      const clear = low(k) ? v >= r.clear : v <= r.clear;
      if (clear) this.#cleared.add(k);
      this.#update(k, r, t, trigger, clear, metrics[k] + ' ' + Number(v.toFixed(2)) +
        (trigger ? (low(k) ? ' below ' : ' above ') + r.threshold : ' · waiting to clear at ' + r.clear) + '.');
    }
  }

  #update(key: string, r: Rule, t: number, trigger: boolean, clear: boolean, message: string, model?: string): void {
    if (clear) this.#active.delete(key);
    if (!trigger) {
      this.#pending.delete(key);
      const active = this.#active.get(key);
      if (active) active.message = message;
      return;
    }
    const since = this.#pending.get(key) ?? t;
    this.#pending.set(key, since);
    if (t - since >= r.seconds * 1000) {
      this.#active.set(key, { rule: r.metric, severity: r.severity, message, ...(model && { model }) });
    }
  }
}
