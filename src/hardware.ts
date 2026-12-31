import type { Backend } from './specs.ts';

type Variant = { recipe: string | null; requiredBackend?: string | null; loadable?: boolean };
type Decision = { state: 'ready' | 'install' | 'unknown' | 'unsupported'; reason: string; choices: string[] };

// Keep display fallbacks out of the function filters. A generic audio label alone
// cannot distinguish speech recognition from synthesis.
const workloads = new Set(['chat','embedding','reranking','image','vision','transcription','tts','classification']);
export function workloadLabels(labels: unknown[]): string[] {
  const found = new Set<string>();
  for (const raw of labels) {
    if (typeof raw !== 'string') continue;
    const label = raw === 'embeddings' ? 'embedding' : raw;
    if (workloads.has(label)) found.add(label);
  }
  return [...found];
}

type Evidence = Variant & {name:string; workloads?:string[]};
export function runtimeWorkloads(items: Backend[], models: Evidence[] | null) {
  const names = new Map<string, Evidence | null>();
  for (const model of models ?? []) names.set(model.name, names.has(model.name) ? null : model);
  const byRecipe = new Map<string, Map<string, Set<string>>>();
  for (const model of names.values()) {
    if (!model?.recipe || model.recipe === 'unknown' || model.loadable === false ||
        model.requiredBackend === null || !model.workloads?.length) continue;
    const recipe = byRecipe.get(model.recipe) ?? new Map<string, Set<string>>();
    const key = model.requiredBackend ?? '*';
    const functions = recipe.get(key) ?? new Set<string>();
    for (const kind of model.workloads) functions.add(kind);
    recipe.set(key,functions);
    byRecipe.set(model.recipe,recipe);
  }
  const keys = new Map<string,number>();
  for (const b of items) {
    const key = b.recipe + ':' + b.backend;
    keys.set(key,(keys.get(key) ?? 0)+1);
  }
  return items.map(b => {
    const recipe = byRecipe.get(b.recipe);
    const matches = keys.get(b.recipe + ':' + b.backend) === 1 &&
      ['installed','installable','update_available','update_required'].includes(b.state);
    const functions = matches && recipe ?
      new Set([...(recipe.get('*') ?? []), ...(recipe.get(b.backend) ?? [])]) : [];
    return {...b, workloads:[...functions]};
  });
}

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
