import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeModel {
  ttft?: number;
  name: string; type: string; pinned: boolean; busy: boolean; lastUse: number;
  promptTokens: number; requests: number; outputTokens: number; tps?: number; running?: number; waiting?: number; device?: string; recipe?: string; ctx?: number; options?: Record<string, unknown>; launch?: string[];
}
export const model = (name: string, over: Partial<FakeModel> = {}): FakeModel => ({ name, type: 'llm', pinned: false, busy: false, lastUse: 1000, promptTokens: 0, requests: 0, outputTokens: 0, ...over });

/** A stand-in for one Lemonade server. It answers the routes the console uses as 2026.51.5 does, and records every call. */
export class FakeLemonade {
  models: FakeModel[] = [];
  /** Models no longer loaded, whose counters the server still reports. */
  past: FakeModel[] = [];
  onDisk: { id: string; size: number; labels: string[]; downloaded?: boolean; recipe?: string; recipe_options?: Record<string, unknown> }[] = [];
  /** How many models of each type it keeps. */
  places = 1;
  /** Models whose loading fails, as when the memory is not enough. */
  unloadable = new Set<string>();
  loadMs = 0;
  adminKey: string | null = null;
  orders: { path: string; body: any }[] = [];
  autoEvict = true;
  version = '2026.47.1';
  generation = 1;
  npu = false;
  /** State of each backend that runs on an NPU. */
  npuBackends: Record<string, string> = {};
  gpuName = 'Radeon Test';
  /** Replaces parts of the system-info answer. */
  info: Record<string, unknown> = {};
  jobs: Record<string, unknown>[] = [];
  install: 'job' | 'manual' | 'success' | 'unchanged' = 'job';
  runtimeOverride?: string;
  testBackends() {
    const backends = {
      cpu: { state: 'installed', version: 'b3' }, vulkan: { state: 'installed', version: 'b3' },
      rocm: { state: 'installable', version: 'b3' }, old: { state: 'update_available', version: 'b2' },
      other: { state: 'update_required', version: 'b1' }, cuda: { state: 'unsupported' }, container: { state: 'action_required' },
    };
    this.info['recipes'] = { llamacpp: { selectable_backend: true, backends } };
    this.onDisk = [{ id: 'chat', labels: ['chat'], size: 2, recipe: 'llamacpp' }];
    return backends;
  }
  gpuTotal = 64;
  gpus?: Record<string, unknown>[];
  ramTotal = 16;
  stats = { cpu: 5 as number | null, gpu: 0 as number | null, npu: null as number | null, vram: 1 as number | null, ram: 0.1 as number | null, tps: 0 };
  slots: unknown[] = [];
  apiKey: string | null = null;
  /** Routes that answer 500. */
  broken = new Set<string>();
  calls: { method: string; path: string }[] = [];
  completions: Record<string, unknown>[] = [];
  completionDelay = 0;
  stream = [
    { choices: [{ delta: { role: 'assistant' } }] },
    { choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] },
    { choices: [], usage: { completion_tokens: 2 } },
  ].map((part) => 'data: ' + JSON.stringify(part) + '\n\n').join('') + 'data: [DONE]\n\n';
  #server: Server = createServer((req, res) => {
    const path = req.url ?? '';
    this.calls.push({ method: req.method ?? '', path });
    const send = (status: number, body: unknown): void => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
    if (this.apiKey && req.headers.authorization !== `Bearer ${this.apiKey}`) return send(401, { error: 'Invalid or missing API key' });
    if (this.broken.has(path)) return send(500, { error: 'broken' });
    if (path === '/v1/chat/completions' && req.method === 'POST') {
      let text = '';
      req.on('data', (part) => { text += part; });
      req.on('end', () => {
        this.completions.push(JSON.parse(text));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(this.stream.slice(0, 9));
        setTimeout(() => res.end(this.stream.slice(9)), this.completionDelay);
      });
      return;
    }
    if (req.method === 'POST') { let text = ''; req.on('data', (part) => { text += part; }).on('end', () => void this.#order(path, JSON.parse(text), req.headers.authorization, send)); return; }
    if (path === '/metrics') { res.writeHead(200, { 'content-type': 'text/plain' }).end(this.#metrics()); return; }
    const recent = this.models.toSorted((a, b) => b.lastUse - a.lastUse)[0];
    const routes: Record<string, () => unknown> = {
      '/v1/downloads': () => this.jobs,
      '/v1/health': () => ({ status: 'ok', version: this.version, models_generation: this.generation, max_models: Object.fromEntries(['llm', 'embedding', 'reranking', 'transcription'].map((t) => [t, this.places])), model_loaded: recent?.name ?? null, all_models_loaded: this.models.map((m) => ({ model_name: m.name, type: m.type, device: m.device ?? 'gpu', recipe: m.recipe ?? 'llamacpp', status: 'ready', pinned: m.pinned, is_busy: m.busy, last_use: m.lastUse, launch_command: m.launch ?? ['llama-server', '--ctx-size', String(m.ctx ?? 4096)], recipe_options: { ctx_size: m.ctx ?? 4096, ...m.options } })) }),
      '/v1/system-stats': () => ({ cpu_percent: this.stats.cpu, gpu_percent: this.stats.gpu, npu_percent: this.stats.npu, vram_gb: this.stats.vram, memory_gb: this.stats.ram, gpus: this.gpus ?? [{ name: this.gpuName, memory_total_gb: this.gpuTotal }] }),
      '/v1/stats': () => ({ live: { active_requests: 0, estimated_tokens_per_second: this.stats.tps } }),
      '/v1/system-info': () => ({ 'OS Version': 'Test OS', Processor: 'Test CPU', 'Physical Memory': `${this.ramTotal}.00 GB`, devices: { amd_npu: { available: this.npu } }, recipes: { llamacpp: { backends: { vulkan: { state: 'installed' } } }, ...Object.fromEntries(Object.entries(this.npuBackends).map(([r, state]) => [r, { backends: { npu: { state } } }])) }, ...this.info }),
      '/internal/config': () => ({ auto_evict: this.autoEvict, private_setting: 'must-not-leak' }),
      '/v1/models?show_all=true': () => ({ data: this.onDisk.map((m) => ({ downloaded: true, recipe: 'llamacpp', ...m })) }),
      '/v1/models?include_paths=true': () => ({ data: this.onDisk.map((m) => ({ downloaded: true, recipe: 'llamacpp', ...m })) }),
      '/v1/models': () => ({ data: this.onDisk.map((m) => ({ downloaded: true, recipe: 'llamacpp', ...m })) }),
      '/v1/slots': () => { if (recent) recent.lastUse += 1; return this.slots; },
    };
    const route = routes[path];
    return route ? send(200, route()) : send(404, { error: 'not found' });
  });

  async #order(path: string, body: any, key: string | undefined, send: (status: number, body: unknown) => void): Promise<void> {
    this.orders.push({ path, body });
    if (path === '/v1/downloads/control') {
      const job = this.jobs.find((j) => j['id'] === body.id);
      if (!job) return send(404, {});
      Object.assign(job, { running: false, status: body.action === 'pause' ? 'paused' : 'cancelled' });
      return send(200, job);
    }
    if (path.startsWith('/v1/install') || path === '/v1/uninstall') {
      const { backend, recipe } = body;
      const entry = (this.info['recipes'] as any)?.[recipe]?.backends?.[backend];
      if (!entry) return send(400, {});
      if (path.endsWith('dry-run')) return send(200, { supported: true, version: 'b3', filename: backend + '.zip' });
      if (path === '/v1/uninstall') entry.state = 'installable';
      else if (this.install === 'manual') return send(200, { action: 'https://example.org/setup.html' });
      else if (this.install === 'job') {
        const job = { id: 'backend:' + recipe + ':' + backend, type: 'backend', running: true,
          status: 'downloading', total_download_size: 1000, cumulative_bytes_downloaded: 200 };
        this.jobs = [job];
        return send(200, job);
      } else if (this.install === 'success') Object.assign(entry, { state: 'installed', version: 'b3' });
      return send(200, { status: 'success', recipe, backend });
    }
    const name = body.model_name as string;
    const it = this.models.find((m) => m.name === name);
    if (path === '/v1/unload') {
      if (name && !it) return send(404, { error: `Model not loaded: ${name}` });
      this.models = name ? this.models.filter((m) => m !== it) : [];
      return send(200, { status: 'success' });
    }
    if (path === '/internal/pin') {
      if (this.adminKey && key !== `Bearer ${this.adminKey}`) return send(401, { error: 'Invalid or missing API key' });
      if (!it) return send(400, { error: { message: `Model not loaded: ${name}` } });
      it.pinned = body.pinned;
      return send(200, { status: 'success', pinned: body.pinned });
    }
    if (path !== '/v1/load') return send(404, { error: 'not found' });
    const file = this.onDisk.find((m) => m.id === name);
    if (!file) return send(404, { error: { message: 'Model not found', code: 'model_not_found' } });
    const type = file.labels.includes('embeddings') ? 'embedding' : file.labels.includes('reranking') ? 'reranking' : 'llm';
    const same = this.models.filter((m) => m.type === type);
    if (same.length >= this.places) {
      const out = same.filter((m) => !m.pinned).sort((a, b) => a.lastUse - b.lastUse)[0];
      if (!out) return send(409, { error: { message: `All slots for ${type} are pinned`, code: 'slots_pinned_error' } });
      this.models = this.models.filter((m) => m !== out);
    }
    await new Promise((done) => setTimeout(done, this.loadMs));
    if (this.unloadable.has(name)) { this.models = []; return send(500, { error: { message: 'llama-server failed\n  to start', code: 'model_load_error' } }); }
    this.models = [...this.models, model(name, { type, recipe: file.recipe ?? 'llamacpp', device: file.recipe === 'flm' ? 'npu' : 'gpu', pinned: body.pinned ?? file.recipe_options?.['pinned'] === true, lastUse: Date.now(), options: { llamacpp_backend: this.runtimeOverride ?? body.llamacpp_backend ?? 'vulkan' } })];
    send(200, { status: 'success', model_name: name });
  }

  #metrics(): string {
    return ['lemonade_server_up 1', ...[...this.models, ...this.past].flatMap((m) => {
      const l = `{model_name="${m.name}",type="${m.type}"}`;
      const llamacpp = [`lemonade_llamacpp_prompt_tokens_total${l} ${m.promptTokens}`, `lemonade_llamacpp_requests_processing${l} ${m.running ?? (m.busy ? 1 : 0)}`, `lemonade_llamacpp_requests_deferred${l} ${m.waiting ?? 0}`];
      return [`lemonade_model_requests_total${l} ${m.requests}`, `lemonade_model_prompt_tokens${l} ${m.promptTokens}`, `lemonade_model_output_tokens${l} ${m.outputTokens}`, `lemonade_model_tokens_per_second${l} ${m.tps ?? 40.5}`,
        ...(m.ttft === undefined ? [] : [`lemonade_model_time_to_first_token_seconds${l} ${m.ttft}`]),
        ...((m.recipe ?? 'llamacpp') === 'llamacpp' ? llamacpp : [])];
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
