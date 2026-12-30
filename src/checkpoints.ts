import { requirement } from './hardware.ts';
import { repositories } from './agent-client.ts';
import type { Route } from './placement.ts';

type Row = Record<string,unknown>;
const object = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const safe = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,80}$/.test(value) ? value : null;

function describe(value: unknown) {
  const f = object(value);
  const role = safe(f.type) ?? 'unknown';
  const raw = typeof f.path === 'string' ? f.path : '';
  const normalized = raw.replaceAll('\\','/');
  const path = /^(?:[a-z]:)?\//i.test(normalized) && !/[\x00-\x1f]/.test(normalized) &&
    !normalized.split('/').some(s => s === '.' || s === '..') && !normalized.endsWith('/') ? normalized : null;
  const snapshot = path?.match(/\/(models--[\w][\w.-]{0,200})\/snapshots\/([a-f0-9]{40})\//i);
  const name = path?.split('/').at(-1) ?? '';
  const suffix = name.match(/\.([a-z0-9]{1,16})$/i)?.[1]?.toLowerCase();
  const split = name.match(/-(\d{1,6})-of-(\d{1,6})\.gguf$/i);
  const file = {
    role, present: typeof f.present === 'boolean' ? f.present : null,
    format: suffix && ['gguf','safetensors','onnx','bin','json','pt','pth'].includes(suffix) ? suffix : 'unknown',
    shard: split ? Number(split[1]) : null, parts: split ? Number(split[2]) : null,
  };
  return { file, path, raw, repo: snapshot?.[1] ?? null, revision: snapshot?.[2] ?? null };
}

// Paths stay in this function. Equal catalog paths identify logical aliases only.
export function checkpoints(data: unknown, routes: Route[], typeOf: (labels: string[]) => string) {
  if (!Array.isArray(data)) throw Error('Invalid inventory');
  const groups = new Map<string,Set<string>>();
  const rows = data.map(object).flatMap(m => {
    if (m.downloaded !== true || typeof m.id !== 'string' || !m.id || m.id.length > 256) return [];
    const model = m.id;
    const entries = Array.isArray(m.checkpoint_status) ? m.checkpoint_status.map(describe) : [];
    const files = entries.map(e => e.file);
    const mains = entries.filter(e => e.file.role === 'main');
    const main = mains.length === 1 ? mains[0] : undefined;
    const path = main?.path ?? null;
    if (path) {
      const group = groups.get(path) ?? new Set<string>();
      group.add(model);
      groups.set(path,group);
    }
    const names = repositories(m);
    const declared = names.length === 1 ? 'models--' + names[0]!.replace('/','--') : null;
    const repo = main?.repo ?? declared;
    const conflict = !!(main?.repo && declared && main.repo !== declared);
    const state = files.some(f => f.present === false) ? 'missing' :
      files.some(f => f.parts !== null) ? 'split' : files.length > 1 ? 'multi' :
      !main || !path || main.file.present !== true || conflict ? 'unknown' :
      main.file.format === 'gguf' ? 'single' : 'unsupported';
    const route = routes.find(r => r.model === model);
    return [{ path, routeMatches: !!route && main?.raw === route.link,
      ...requirement(safe(m.recipe) ?? 'unknown', m.recipe_options),
      model, type: typeOf(Array.isArray(m.labels) ? m.labels : []), recipe: safe(m.recipe) ?? 'unknown',
      sizeGb: typeof m.size === 'number' && Number.isFinite(m.size) && m.size > 0 ? m.size : null,
      repo, revision: main?.revision ?? null, state, files }];
  });
  return rows.map(({ path, ...row }) => ({ ...row,
    aliases: path ? [...groups.get(path)!].filter(name => name !== row.model) : [] as string[],
  }));
}

export type Checkpoint = ReturnType<typeof checkpoints>[number];
