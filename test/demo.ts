// Runs the console on four simulated servers: no Lemonade needed.
import { Access } from '../src/access.ts';
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { Settings } from '../src/settings.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model, type FakeModel } from './fake-lemonade.ts';

const between = (a: number, b: number): number => a + Math.random() * (b - a);
const disk = [['Qwen3-Embedding-0.6B', 0.6, 'embeddings'], ['bge-reranker-v2-m3', 0.6, 'reranking'], ['LFM2.5-1.2B-FLM', 1.2, 'chat'], ['Gemma-4-26B-A4B', 16.9, 'chat'], ['Too-Big-70B', 48.2, 'chat'], ['Qwen3-4B', 2.5, 'chat'], ['embeddinggemma-300M', 0.3, 'embeddings']] as const;
function make(names: number[], models: FakeModel[], over: Partial<FakeLemonade> = {}): FakeLemonade {
  return Object.assign(new FakeLemonade(), { onDisk: names.map((i) => ({ id: disk[i]![0], size: disk[i]![1], labels: [disk[i]![2]], recipe: i === 2 ? 'flm' : 'llamacpp' })), loadMs: 6000, models, ...over });
}
const GB = 1e9;
/** What each kind of server says of itself: the same facts, worded differently, as the real ones do. */
const info = (cpu: string, cores: number, gpu: string, family: string, npu: Record<string, unknown> | null, os: string, disk: [number, number], backends: Record<string, Record<string, string>>): Record<string, unknown> => ({
  'OS Version': os, Processor: cpu, model_storage: { free_bytes: disk[0] * GB, total_bytes: disk[1] * GB },
  devices: { cpu: { cores, threads: cores * 2 }, amd_gpu: [{ available: true, integrated: true, name: gpu, family }], amd_npu: npu ? { available: true, ...npu } : { available: false } },
  recipes: Object.fromEntries(Object.entries(backends).map(([r, b]) => [r, { backends: Object.fromEntries(Object.entries(b).map(([k, v]) => [k, v === '' ? { state: 'unsupported' } : { state: v.startsWith('!') ? 'update_required' : 'installed', version: v.replace('!', '') }])) }])),
});
const debian = 'Linux-6.12.1-generic (Debian GNU/Linux 13)';
const rocm = { options: { llamacpp_backend: 'rocm' } };
const vulkan = { options: { llamacpp_backend: 'vulkan' } };
const servers = [
  make([0, 1, 4, 5, 6], [model('Qwen3-Embedding-0.6B', { type: 'embedding', pinned: true, ctx: 32768, ...vulkan }), model('bge-reranker-v2-m3', { type: 'reranking', pinned: true, ...rocm })], { gpuTotal: 47, info: info('AMD Ryzen 9 7940HS w/ Radeon 780M Graphics', 8, 'AMD Radeon 780M (gfx1103)', 'gfx1103', { family: '' }, debian, [83, 90], { llamacpp: { vulkan: 'b12973', rocm: 'b12973' }, flm: { npu: '' }, onnxruntime: { cpu: '!0.3.7' } }) }),
  make([0, 1, 5, 6], [model('Qwen3-Embedding-0.6B', { type: 'embedding', ctx: 32768, ...vulkan })], { gpuTotal: 70, version: '2026.45.0', info: info('AMD Ryzen 7 8700G w/ Radeon 780M Graphics', 8, 'AMD Radeon Graphics (gfx1103)', 'gfx1103', null, debian, [80, 90], { llamacpp: { vulkan: 'b12109' } }) }),
  make([0, 2, 5], [model('LFM2.5-1.2B-FLM', { device: 'npu', recipe: 'flm', pinned: true })], { gpuTotal: 70, npu: true, ramTotal: 32, info: info('AMD Ryzen AI 9 HX 370 w/ Radeon 890M', 12, 'AMD Radeon Graphics (gfx1150)', 'gfx1150', { family: 'XDNA2' }, debian, [1188, 1610], { flm: { npu: 'v1.0.15' }, llamacpp: { vulkan: 'b12973' } }) }),
  make([0, 1, 2, 3, 4, 5], [model('Gemma-4-26B-A4B', { pinned: true, ctx: 131072, launch: ['C:\\srv\\bin\\llamacpp\\vulkan\\llama-server.exe', '--ctx-size', '131072'] })], { gpuTotal: 111, npu: true, ramTotal: 128, info: info('AMD RYZEN AI MAX+ 395 w/ Radeon 8060S (16 cores, 32 logical processors)', 16, 'AMD Radeon(TM) 8060S Graphics', 'gfx1151', { family: 'XDNA2' }, 'Windows 11 Pro 6.3 (Build 26300)', [631, 1800], { llamacpp: { vulkan: 'b12973', rocm: 'b12973' }, flm: { npu: 'v1.0.15' }, moonshine: { cpu: 'moonshine0.0.62' } }) }),
];
for (const s of servers) s.unloadable.add('Too-Big-70B');
const jobs = new Map<FakeModel, { prompt: number; read: number; written: number; goal: number }>();
setInterval(() => {
  for (const s of servers) {
    let gpu = 0;
    let npu = 0;
    let tps = 0;
    s.slots = [];
    for (const m of s.models) {
      let j = jobs.get(m);
      if (!j && Math.random() < 0.08) { j = { prompt: Math.round(between(500, 6000)), read: 0, written: 0, goal: m.type === 'llm' ? between(80, 500) : 0 }; jobs.set(m, j); m.lastUse = Date.now(); m.busy = true; m.waiting = Math.random() < 0.4 ? 2 : 0; }
      if (!j) continue;
      if (m.device === 'npu') npu = between(60, 90); else gpu = between(70, 97);
      if (j.read < j.prompt) { const n = Math.min(j.prompt - j.read, 1200); j.read += n; m.promptTokens += n; } else { j.written = Math.min(j.goal, j.written + 40); tps += between(36, 44); }
      s.slots = [{ is_processing: true, n_prompt_tokens: j.prompt, n_prompt_tokens_processed: j.read, next_token: [{ n_decoded: Math.round(j.written) }] }];
      if (j.read >= j.prompt && j.written >= j.goal) { jobs.delete(m); m.busy = false; m.waiting = 0; m.outputTokens = Math.round(j.written); m.tps = between(36, 44); if (m.type === 'llm') m.requests++; }
    }
    s.stats = { cpu: gpu || npu ? between(12, 30) : between(1, 7), gpu: gpu || between(0, 3), npu: s.npu && s !== servers[3] ? npu : null, vram: 0.3 + s.models.length * 3, ram: s.ramTotal > 64 ? 17 : 0.1, tps };
  }
}, 1000);

const names = ['Alfa', 'Bravo', 'Charlie', 'Delta'];
const config = parseConfig({
  listen: { port: Number(process.env['PORT'] ?? 13400) }, database: ':memory:',
  servers: [...await Promise.all(servers.map(async (s, i) => ({ id: names[i]!.toLowerCase(), name: names[i], url: await s.start(), machine: ['lxc', 'container', 'vm', 'bare-metal'][i], ...(i === 1 ? { production: 'Search service', requiredModels: ['Qwen3-Embedding-0.6B', 'Qwen3-4B'] } : {}) }))), { id: 'echo', name: 'Echo', url: 'http://127.0.0.1:13999' }],
});
// The first three take orders; Delta only shows itself, as every server does until someone allows more.
for (const s of config.servers.slice(0, 3)) s.commands = true;
const store = new Store(config.database);
// Give the history page a month of simulated readings, including a maintenance gap.
const now = Math.floor(Date.now() / 60_000) * 60_000;
for (const [i, s] of servers.entries()) {
  const id = config.servers[i]!.id;
  // The same model was used on all four machines. Charlie has only a few samples.
  for (let j = 0; j < [18, 12, 3, 26][i]!; j++) {
    store.addRequest({ node: id, model: 'Qwen3-4B', t: now - (j + 1) * 3_600_000, count: 1,
      promptTokens: 512, outputTokens: 128, tps: [28, 37, 45, 59][i]! + (j % 5) - 2,
      ttft: i === 2 ? null : [0.7, 0.3, 0, 0.45][i]! + (j % 3) * 0.03 });
  }
  for (let age = 10; age <= 30 * 86400; age += age < 3600 ? 10 : age < 86400 ? 60 : age < 7 * 86400 ? 900 : 3600) {
    if (age >= 6 * 3600 && age < 7 * 3600) continue;
    const load = Math.max(0, Math.sin(age / 980 + i) * 0.3 + Math.cos(age / 4800) * 0.2 + 0.35 + between(-0.15, 0.15));
    store.addMeters(id, now - age * 1000, { cpu: 4 + 55 * load, gpu: 95 * load, npu: i === 2 ? load * 80 : null,
      ram: s.ramTotal * (0.25 + 0.3 * load), gpuMem: s.gpuTotal * (0.15 + 0.1 * load), read: load * 900, tps: i >= 2 ? load * 45 : 0, requests: Math.round(3 * load) });
  }
  store.addEvent(now - 7 * 3600_000, id, 'offline');
  store.addEvent(now - 6 * 3600_000, id, 'online');
  const history = store.observe(id);
  const required = config.servers[i]!.requiredModels ?? [];
  const gap = 31 * 86400_000;
  history.record(now - 30 * 86400_000, 'up', gap, required);
  history.record(now - 7 * 3600_000, 'down', gap, required);
  history.record(now - 6 * 3600_000, 'up', gap, required);
  history.record(now - 3600_000, 'maintenance', gap);
  history.record(now - 45 * 60000, 'up', gap, required, required.slice(1));
  history.record(now, null, gap);
  store.addEvent(now - 18 * 60_000, id, 'loaded', s.models[0]!.name);
}
const fleet = new Fleet(config, store);
const access = new Access(store);
if (!process.env['DEMO_SETUP']) await access.setup({ code: access.setupCode, name: 'demo', password: 'lemonade-demo' }, '', '');
createApp(fleet, [], new Settings(store, fleet, config), access).listen(config.port, config.host, () => { fleet.start(); console.log(`Demo with simulated servers: http://${config.host}:${config.port} (${access.setupCode ? `code ${access.setupCode}` : 'user demo, password lemonade-demo'})`); });
