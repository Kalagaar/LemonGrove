import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeModel {
  name: string; type: string; pinned: boolean; busy: boolean; lastUse: number;
  promptTokens: number; requests: number; outputTokens: number; tps?: number; running?: number; waiting?: number; device?: string; recipe?: string; ctx?: number; options?: Record<string, unknown>; launch?: string[];
}
export const model = (name: string, over: Partial<FakeModel> = {}): FakeModel => ({ name, type: 'llm', pinned: false, busy: false, lastUse: 1000, promptTokens: 0, requests: 0, outputTokens: 0, ...over });

/** A stand-in for one Lemonade server. It answers the read routes the console uses and records every call. */
export class FakeLemonade {
  models: FakeModel[] = [];
  /** Models no longer loaded, whose counters the server still reports. */
  past: FakeModel[] = [];
  onDisk: { id: string; size: number; labels: string[]; downloaded?: boolean }[] = [];
  autoEvict = true;
  version = '2026.47.1';
  generation = 1;
  npu = false;
  /** State of each backend that runs on an NPU. */
  npuBackends: Record<string, string> = {};
  gpuName = 'Radeon Test';
  /** Replaces parts of the system-info answer. */
  info: Record<string, unknown> = {};
  gpuTotal = 64;
  ramTotal = 16;
  stats = { cpu: 5 as number | null, gpu: 0 as number | null, npu: null as number | null, vram: 1 as number | null, ram: 0.1 as number | null, tps: 0 };
  slots: unknown[] = [];
  apiKey: string | null = null;
  /** Routes that answer 500. */
  broken = new Set<string>();
  calls: { method: string; path: string }[] = [];
  #server: Server = createServer((req, res) => {
    const path = req.url ?? '';
    this.calls.push({ method: req.method ?? '', path });
    const send = (status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    if (this.apiKey && req.headers.authorization !== `Bearer ${this.apiKey}`) return send(401, { error: 'Invalid or missing API key' });
    if (this.broken.has(path)) return send(500, { error: 'broken' });
    if (path === '/metrics') { res.writeHead(200, { 'content-type': 'text/plain' }).end(this.#metrics()); return; }
    const recent = this.models.toSorted((a, b) => b.lastUse - a.lastUse)[0];
    const routes: Record<string, () => unknown> = {
      '/v1/health': () => ({ status: 'ok', version: this.version, models_generation: this.generation, model_loaded: recent?.name ?? null, all_models_loaded: this.models.map((m) => ({ model_name: m.name, type: m.type, device: m.device ?? 'gpu', recipe: m.recipe ?? 'llamacpp', status: 'ready', pinned: m.pinned, is_busy: m.busy, last_use: m.lastUse, launch_command: m.launch ?? ['llama-server', '--ctx-size', String(m.ctx ?? 4096)], recipe_options: { ctx_size: m.ctx ?? 4096, ...m.options } })) }),
      '/v1/system-stats': () => ({ cpu_percent: this.stats.cpu, gpu_percent: this.stats.gpu, npu_percent: this.stats.npu, vram_gb: this.stats.vram, memory_gb: this.stats.ram, gpus: [{ name: this.gpuName, memory_total_gb: this.gpuTotal }] }),
      '/v1/stats': () => ({ live: { active_requests: 0, estimated_tokens_per_second: this.stats.tps } }),
      '/v1/system-info': () => ({ 'OS Version': 'Test OS', Processor: 'Test CPU', 'Physical Memory': `${this.ramTotal}.00 GB`, devices: { amd_npu: { available: this.npu } }, recipes: { llamacpp: { backends: { vulkan: { state: 'installed' } } }, ...Object.fromEntries(Object.entries(this.npuBackends).map(([r, state]) => [r, { backends: { npu: { state } } }])) }, ...this.info }),
      '/internal/config': () => ({ auto_evict: this.autoEvict, private_setting: 'must-not-leak' }),
      '/v1/models': () => ({ data: this.onDisk.map((m) => ({ downloaded: true, ...m })) }),
      '/v1/slots': () => { if (recent) recent.lastUse += 1; return this.slots; },
    };
    const route = routes[path];
    return route ? send(200, route()) : send(404, { error: 'not found' });
  });

  #metrics(): string {
    return ['lemonade_server_up 1', ...[...this.models, ...this.past].flatMap((m) => {
      const l = `{model_name="${m.name}",type="${m.type}"}`;
      const llamacpp = [`lemonade_llamacpp_prompt_tokens_total${l} ${m.promptTokens}`, `lemonade_llamacpp_requests_processing${l} ${m.running ?? (m.busy ? 1 : 0)}`, `lemonade_llamacpp_requests_deferred${l} ${m.waiting ?? 0}`];
      return [`lemonade_model_requests_total${l} ${m.requests}`, `lemonade_model_prompt_tokens${l} ${m.promptTokens}`, `lemonade_model_output_tokens${l} ${m.outputTokens}`, `lemonade_model_tokens_per_second${l} ${m.tps ?? 40.5}`, ...((m.recipe ?? 'llamacpp') === 'llamacpp' ? llamacpp : [])];
    })].join('\n');
  }

  async start(port = 0): Promise<string> {
    await new Promise<void>((done) => this.#server.listen(port, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    this.#server.closeAllConnections();
    await new Promise((done) => this.#server.close(done));
  }
}
