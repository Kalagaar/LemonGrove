// Runs the console on four simulated servers: no Lemonade needed.
import { Fleet } from '../src/collector.ts';
import { parseConfig } from '../src/config.ts';
import { createApp } from '../src/http.ts';
import { Store } from '../src/store.ts';
import { FakeLemonade, model, type FakeModel } from './fake-lemonade.ts';

const between = (a: number, b: number): number => a + Math.random() * (b - a);
const disk = [['Qwen3-Embedding-0.6B', 0.6, 'embeddings'], ['bge-reranker-v2-m3', 0.6, 'reranking'], ['LFM2.5-1.2B-FLM', 1.2, 'chat'], ['Gemma-4-26B-A4B', 16.9, 'chat']] as const;
function make(names: number[], models: FakeModel[], over: Partial<FakeLemonade> = {}): FakeLemonade {
  return Object.assign(new FakeLemonade(), { onDisk: names.map((i) => ({ id: disk[i]![0], size: disk[i]![1], labels: [disk[i]![2]] })), models, ...over });
}
const servers = [
  make([0, 1], [model('Qwen3-Embedding-0.6B', { type: 'embedding', pinned: true, ctx: 32768 }), model('bge-reranker-v2-m3', { type: 'reranking', pinned: true })], { gpuName: 'Radeon 780M', gpuTotal: 47, npu: true, npuBackends: { flm: 'unsupported' } }),
  make([0, 1], [model('Qwen3-Embedding-0.6B', { type: 'embedding', ctx: 32768 })], { gpuName: 'Radeon 780M', gpuTotal: 70 }),
  make([0, 2], [model('LFM2.5-1.2B-FLM', { device: 'npu', recipe: 'flm', pinned: true })], { gpuName: 'Radeon 890M', gpuTotal: 70, npu: true, ramTotal: 32 }),
  make([0, 1, 2, 3], [model('Gemma-4-26B-A4B', { pinned: true, ctx: 131072 })], { gpuName: 'Radeon 8060S', gpuTotal: 111, npu: true, ramTotal: 128, version: '2026.50.2' }),
];
const jobs = new Map<FakeModel, { prompt: number; read: number; written: number; goal: number }>();
setInterval(() => {
  for (const s of servers) {
    let gpu = 0;
    let npu = 0;
    let tps = 0;
    s.slots = [];
    for (const m of s.models) {
      let j = jobs.get(m);
      if (!j && Math.random() < 0.08) { j = { prompt: Math.round(between(500, 6000)), read: 0, written: 0, goal: m.type === 'llm' ? between(80, 500) : 0 }; jobs.set(m, j); m.lastUse = Date.now(); m.busy = true; }
      if (!j) continue;
      if (m.device === 'npu') npu = between(60, 90); else gpu = between(70, 97);
      if (j.read < j.prompt) { const n = Math.min(j.prompt - j.read, 1200); j.read += n; m.promptTokens += n; } else { j.written = Math.min(j.goal, j.written + 40); tps += between(36, 44); }
      s.slots = [{ is_processing: true, n_prompt_tokens: j.prompt, n_prompt_tokens_processed: j.read, next_token: [{ n_decoded: Math.round(j.written) }] }];
      if (j.read >= j.prompt && j.written >= j.goal) { jobs.delete(m); m.busy = false; m.outputTokens = Math.round(j.written); if (m.type === 'llm') m.requests++; }
    }
    s.stats = { cpu: gpu || npu ? between(12, 30) : between(1, 7), gpu: gpu || between(0, 3), npu: s.npu && s !== servers[0] && s !== servers[3] ? npu : null, vram: 0.3 + s.models.length * 3, ram: s.ramTotal > 64 ? 17 : 0.1, tps };
  }
}, 1000);

const names = ['Alfa', 'Bravo', 'Charlie', 'Delta'];
const config = parseConfig({
  listen: { port: Number(process.env['PORT'] ?? 13400) }, database: ':memory:',
  servers: [...await Promise.all(servers.map(async (s, i) => ({ id: names[i]!.toLowerCase(), name: names[i], url: await s.start(), ...(i === 1 ? { production: 'Search service' } : {}) }))), { id: 'echo', name: 'Echo', url: 'http://127.0.0.1:13999' }],
});
const fleet = new Fleet(config, new Store(config.database));
createApp(fleet, []).listen(config.port, config.host, () => { fleet.start(); console.log(`Demo with simulated servers: http://${config.host}:${config.port}`); });
