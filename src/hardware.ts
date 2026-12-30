import type { Backend } from './specs.ts';

type Variant = { recipe: string | null; requiredBackend?: string | null; loadable?: boolean };
type Decision = { state: 'ready' | 'install' | 'unknown' | 'unsupported'; reason: string; choices: string[] };

/** Preserve an invalid explicit requirement as ambiguous, never as an automatic choice. */
export function requirement(recipe: string, options: unknown): Pick<Variant, 'requiredBackend'> {
  if (options == null) return {};
  if (typeof options !== 'object' || Array.isArray(options)) return { requiredBackend: null };
  const value = (options as Record<string, unknown>)[recipe + '_backend'];
  if (value === undefined || value === 'auto') return {};
  return { requiredBackend: typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/i.test(value) ? value : null };
}

// A flexible variant can load with any matching runtime. A running process needs
// an identified backend (or exactly one possible installed runtime).
export function running(model: Variant, items: Backend[] | null, backend?: string) {
  if (!backend && !model.requiredBackend && items?.filter(b => b.recipe === model.recipe &&
      ['installed','update_available','update_required'].includes(b.state)).length !== 1) return false;
  return compatibility(model, items, backend).state === 'ready';
}

export function compatibility(model: Variant, items: Backend[] | null, active?: string): Decision {
  const { recipe, requiredBackend } = model;
  const unknown: Decision = { state: 'unknown', reason: 'Unverified runtime. Refresh node inventory.', choices: [] };
  if (!items || !recipe || recipe === 'unknown' || requiredBackend === null ||
      (active && requiredBackend && active !== requiredBackend)) return unknown;
  if (model.loadable === false) return { state: 'unsupported', reason: 'Cannot load independently', choices: [] };
  const key = requiredBackend ?? active;
  const matches = items.filter(b => b.recipe === recipe && b.backend !== 'auto' && (!key || key === b.backend));
  if (!matches.length || new Set(matches.map(b => b.backend)).size !== matches.length) return unknown;
  const installed = matches.filter(b => b.state === 'installed');
  if (installed.length) return { state: 'ready', reason: '',
    choices: installed.filter(b => b.selectable && b.backend !== 'system').map(b => b.backend) };
  const available = matches.filter(b => b.state === 'installable');
  if (available.length) return { state: 'install', reason: 'Install a runtime first · ' + available.map(b => b.backend).join(', '), choices: [] };
  if (matches.every(b => b.state === 'unsupported')) return {
    state: 'unsupported', reason: 'Unsupported runtime · ' + recipe + (key ? ':' + key : ''), choices: [],
  };
  return { ...unknown, reason: 'Check backend updates and setup requirements' };
}
