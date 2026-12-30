import type { Engine, Specs } from './types.ts';

// Lemonade passes on what each system calls its own parts, so the same hardware reads differently from server to server.
// Everything here turns those texts into one form. A part the server does not describe stays null.

type Obj = Record<string, any>;
const obj = (v: unknown): Obj => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const tidy = (s: string): string => s.replace(/\((?:TM|R|C)\)|[™®]/gi, '').replace(/\s+/g, ' ').trim();

const ENGINES: Record<string, string> = {
  llamacpp: 'llama.cpp', flm: 'FastFlowLM', 'ryzenai-llm': 'Ryzen AI', whispercpp: 'whisper.cpp', 'sd-cpp': 'stable-diffusion.cpp',
  onnxruntime: 'ONNX Runtime', kokoro: 'Kokoro', moonshine: 'Moonshine', vllm: 'vLLM',
};
const BACKENDS: Record<string, string> = { vulkan: 'Vulkan', rocm: 'ROCm', cuda: 'CUDA', metal: 'Metal', cpu: 'CPU', npu: 'NPU', system: 'System' };
export const engineName = (recipe: string): string => ENGINES[recipe] ?? recipe;
export const backendName = (backend: string): string => BACKENDS[backend] ?? backend;

/** "AMD RYZEN AI MAX+ 395 w/ Radeon 8060S (16 cores, ...)" becomes "AMD Ryzen AI Max+ 395". */
export function cpuName(raw: string): string {
  return tidy(raw).replace(/\s+(?:w\/|with)\s+.*$/i, '').replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+\d+-Core Processor$/i, '')
    .replace(/\bRYZEN\b/, 'Ryzen').replace(/\bMAX\b/, 'Max').replace(/\bPRO\b/, 'Pro');
}

/** Drops the architecture and filler words. An integrated GPU without a model name takes it from its processor's name. */
export function gpuName(raw: string, processor: string | null): string {
  const name = tidy(raw).replace(/\s*\([^)]*\)\s*$/, '').replace(/\s+Graphics$/i, '');
  if (!/^(?:AMD )?Radeon$/i.test(name)) return name;
  const model = /(?:w\/|with)\s+(Radeon\s+[^\s(]+)/i.exec(tidy(processor ?? ''))?.[1];
  return model && !/graphics$/i.test(model) ? `AMD ${model}` : 'AMD Radeon';
}

/** The name of the system, and the detail that tells two of the same name apart: the kernel or the build. */
export function systemName(raw: string): { os: string; osDetail: string | null } {
  const linux = /^Linux-(\S+)\s*\((.+)\)$/.exec(raw);
  if (linux) return { os: linux[2]!.replace('GNU/Linux ', ''), osDetail: `kernel ${linux[1]}` };
  const windows = /^(Windows .+?)(?:\s+\d+\.\d+)?\s*\(Build (\d+)\)$/i.exec(raw);
  if (windows) return { os: windows[1]!, osDetail: `build ${windows[2]}` };
  return { os: raw, osDetail: null };
}

/** "v1.0.15" and "moonshine0.0.62" become "1.0.15" and "0.0.62"; llama.cpp's "b12973" stays as it is. */
export function engineVersion(recipe: string, raw: unknown): string | null {
  const v = str(raw);
  if (v === null) return null;
  return (v.toLowerCase().startsWith(recipe.toLowerCase()) ? v.slice(recipe.length) : v).replace(/^[-_]?v?(?=\d)/i, '');
}

export function readEngines(recipes: unknown): Engine[] {
  return Object.entries(obj(recipes)).flatMap(([recipe, r]) => Object.entries(obj(obj(r)['backends']))
    .filter(([, b]) => ['installed', 'update_required', 'update_available'].includes(obj(b)['state']))
    .map(([backend, b]): Engine => ({ recipe, backend, name: engineName(recipe), on: backendName(backend), version: engineVersion(recipe, obj(b)['version']), updateNeeded: obj(b)['state'] !== 'installed' })));
}

const states = ['installed', 'installable', 'update_available', 'update_required', 'action_required', 'unsupported'];
const identifier = /^[a-z0-9][a-z0-9._-]{0,79}$/i;

/** Separate admin catalog. Never forward provider credentials or arbitrary server configuration. */
export function backendCatalog(info: unknown) {
  const root = obj(info);
  const items = Object.entries(obj(root['recipes'])).flatMap(([recipe, value]) => {
    if (!identifier.test(recipe) || recipe === 'cloud') return [];
    const r = obj(value);
    return Object.entries(obj(r['backends'])).flatMap(([backend, raw]) => {
      const b = obj(raw), state = str(b['state']);
      if (!identifier.test(backend) || backend === 'cloud' || !state || !states.includes(state)) return [];
      return [{ recipe, backend, state, version: engineVersion(recipe, b['version']),
        selectable: r['selectable_backend'] === true || (r['selectable_backend'] == null && ['llamacpp', 'whispercpp'].includes(recipe)),
        tier: str(b['tier']), format: str(b['format']), publisher: str(b['publisher']),
        message: str(b['message'])?.slice(0, 500) ?? null, action: state === 'action_required' ? str(b['action'])?.slice(0, 500) : undefined }];
    });
  });
  return { items, blocked: root['no_fetch_executables'] === true || root['offline'] === true };
}
export type Backend = ReturnType<typeof backendCatalog>['items'][number];

export function readSpecs(info: unknown): Specs {
  const i = obj(info);
  const devices = obj(i['devices']);
  const cpu = obj(devices['cpu']);
  const processor = str(i['Processor']) ?? str(cpu['name']);
  const gpus = ['amd_gpu', 'nvidia_gpu', 'intel_gpu', 'metal'].flatMap((k) => (Array.isArray(devices[k]) ? list(devices[k]) : [devices[k]])).map(obj)
    .filter((g) => g['available'] === true && str(g['name']))
    .map((g) => ({ name: gpuName(g['name'], g['integrated'] === true ? processor : null), family: str(g['family']) }));
  const npu = obj(devices['amd_npu']);
  const disk = obj(i['model_storage']);
  const system = str(i['OS Version']);
  return {
    cpu: processor === null ? null : cpuName(processor), cores: num(cpu['cores']), threads: num(cpu['threads']), gpus, sharedMemory: list(devices['amd_gpu']).concat(devices['amd_gpu'], devices['intel_gpu']).some((g) => obj(g)['integrated'] === true),
    npuFamily: str(npu['family'])?.replace(/^XDNA(\d)/, 'XDNA $1') ?? null,
    ...(system === null ? { os: null, osDetail: null } : systemName(system)),
    diskFree: num(disk['free_bytes']), diskTotal: num(disk['total_bytes']), engines: readEngines(i['recipes']),
  };
}

/** The installed engine a loaded model runs on. Its program's path is the surest sign, then the option it was loaded with. */
export function engineOf<T extends Pick<Engine, 'recipe' | 'backend'>>(engines: T[], recipe: string, launch: string[], option: unknown, inferSingle = true): T | null {
  const own = engines.filter((e) => e.recipe === recipe);
  const parts = (launch[0] ?? '').split(/[\\/]/);
  const folder = parts[parts.indexOf(recipe) + 1] ?? '';
  const byPath = parts.includes(recipe) ? own.find((e) => folder === e.backend || folder.startsWith(`${e.backend}-`)) : undefined;
  return byPath ?? own.find((e) => e.backend === option) ?? (inferSingle && own.length === 1 ? own[0]! : null);
}
