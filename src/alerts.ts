import type { Alert } from './config.ts';
import type { NodeState } from './types.ts';
import type { Metric, Rule } from './policy.ts';

export interface Warning { rule: Alert | Metric | 'recovery' | 'synthetic' | 'slowdown' | 'latency'; model?: string; message: string; severity?: Rule['severity']; baseline?: number }

const gb = (bytes: number): string => bytes < 1e12 ? Math.round(bytes / 1e9) + ' GB' : (bytes / 1e12).toFixed(1) + ' TB';
const time = (s: number): string => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');

export function newestVersion(nodes: NodeState[]): string | undefined {
  return nodes.map((n) => n.version).filter((v) => v !== null).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
}

/** One rule set for the page and the webhook. Changing numbers do not identify a new incident. */
export function warnings(n: NodeState, newest?: string): Warning[] {
  const on = (rule: Alert): boolean => n.alerts.includes(rule);
  if (!n.online) return on('offline') ? [{ rule: 'offline', message: 'This server does not answer.' }] : [];
  const out: Warning[] = [];
  for (const model of n.requiredModels) if (!n.models.some((m) => m.name === model)) {
    out.push({ rule: 'required', model, message: 'Required model ' + model + ' is not loaded.' });
  }
  if (on('unpinned')) for (const m of n.models) if (m.unloadsWhenIdle) {
    const when = m.unloadsIn === null ? 'after a pause' : 'in ' + time(m.unloadsIn);
    out.push({ rule: 'unpinned', model: m.name, message: m.name + ' is not pinned and unloads ' + when + '.' });
  }
  if (on('empty') && !n.models.length) out.push({ rule: 'empty', message: 'No model is loaded. The next request will wait while one loads.' });
  if (on('outdated') && n.version && newest && n.version.localeCompare(newest, 'en', { numeric: true }) < 0) {
    out.push({ rule: 'outdated', message: 'Lemonade ' + n.version + ' is older than ' + newest + ' on another server.' });
  }
  const { diskFree, diskTotal } = n.specs ?? {};
  if (on('disk') && diskFree != null && diskTotal && diskFree / diskTotal < 0.1) {
    out.push({ rule: 'disk', message: 'Only ' + gb(diskFree) + ' of ' + gb(diskTotal) + ' are free on the model disk.' });
  }
  return out;
}
