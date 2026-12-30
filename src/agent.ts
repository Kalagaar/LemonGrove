import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { realpath } from 'node:fs/promises';
import { createServer } from 'node:https';
import { UncertainSwitch, cachePlan, changeCache, counters, inventory, measureReads, observe, parseAgent,
  type AgentConfig, type CacheModel } from './agent-storage.ts';

type Input = Record<string, unknown>;
type Job = { id: string; status: string; bytes: number; approve: () => void; done: Promise<void> };

export class StorageAgent {
  readonly #machine?: string;
  config: AgentConfig;
  check: (model: CacheModel, action: string) => Promise<void>;
  grants: { moves?: boolean; reads?: boolean };
  job?: Job;
  busy = false;
  lastRead = -Infinity;

  constructor(config: AgentConfig, check: StorageAgent['check'], grants: StorageAgent['grants'] = {}, machine?: unknown) {
    if (machine !== undefined) {
      if (typeof machine !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/.test(machine) ||
          config.models.length || [grants.reads, grants.moves].some(v => v !== undefined && v !== false)) {
        throw Error('Machine enrollment requires a valid identity and no operational grants');
      }
      this.#machine = machine;
    }
    this.config = config;
    this.check = check;
    this.grants = grants;
  }

  async handle(input: Input): Promise<Input> {
    const c = this.config;
    const { node, action, model, target, revision } = input;
    if (node !== c.node) throw Error('Unknown node');
    if (this.#machine && (action !== 'inventory' || c.models.length || this.grants.moves || this.grants.reads)) {
      throw Error('Inventory only');
    }
    if (action === 'inventory') {
      const models = [];
      for (const m of c.models) {
        const observed = await observe(c,m).catch(() => null);
        models.push({ model: m.model, repo: m.repo, location: observed?.location ?? 'unknown', sha256: m.sha256 });
      }
      const report = await inventory(c);
      if (this.#machine) return { ...report, machine: this.#machine, protocol: 1, version: '0.10.0',
        inventoryOnly: true, models: [], moves: false, reads: false };
      return { ...report, models, moves: this.grants.moves === true && report.kind === 'view',
        reads: this.grants.reads === true && report.kind !== 'unknown' };
    }
    if (action === 'progress' || action === 'commit') {
      const job = this.job;
      if (!job || job.id !== input.id) throw Error('Unknown job');
      if (action === 'commit') {
        if (this.grants.moves !== true || job.status !== 'prepared') throw Error('No pending switch');
        job.status = 'checking';
        job.approve();
        await job.done;
      }
      return { status: job.status, bytes: job.bytes };
    }
    const m = c.models.find(x => x.model === model);
    if (!m || this.busy) throw Error('Unknown model or busy');
    if (action === 'plan') return cachePlan(c,m);
    if (action === 'sample') {
      await this.check(m,action);
      return { location: (await observe(c,m)).location, sha256: m.sha256, counters: await counters(c.scope) };
    }
    if (action === 'read' && this.grants.reads === true && performance.now()-this.lastRead >= 60000) {
      this.busy = true;
      this.lastRead = performance.now();
      try {
        await this.check(m,action);
        return await measureReads(c,m);
      } finally { this.busy = false; }
    }
    if (action !== 'prepare' || this.grants.moves !== true || typeof revision !== 'string' || !revision ||
        (target !== 'local' && target !== 'shared')) throw Error('Operation denied');
    this.busy = true;
    try {
      await this.check(m,action);
      const approval = Promise.withResolvers<void>();
      const job: Job = { id: randomUUID(), bytes: 0, status: 'copying', approve: approval.resolve, done: Promise.resolve() };
      this.job = job;
      job.done = changeCache(c,m,target,async () => {
        job.status = 'prepared';
        const expiry = setTimeout(() => approval.reject(Error('Approval expired')),60000).unref();
        try { await approval.promise; } finally { clearTimeout(expiry); }
        await this.check(m,'commit');
      }, size => { job.bytes += size; }, revision)
        .then(() => { job.status = 'switched'; }, error => { job.status = error instanceof UncertainSwitch ? 'unknown' : 'failed'; })
        .finally(() => { this.busy = job.status === 'unknown'; });
      return { id: job.id };
    } catch (e) { this.busy = false; throw e; }
  }
}

export function localCheck(c: AgentConfig, port: number, key?: string): StorageAgent['check'] {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid port');
  async function get(path: string) {
    const res = await fetch('http://127.0.0.1:' + port + '/v1/' + path, { redirect: 'error',
      headers: key ? { authorization: 'Bearer ' + key } : {}, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw Error('Unavailable');
    return res.json();
  }
  return async (m,action) => {
    const data = (await get('models?include_paths=true') as Input).data;
    if (!Array.isArray(data)) throw Error('Invalid catalog');
    const matches = data.filter(x => x.id === m.model && x.downloaded === true);
    const files = matches[0]?.checkpoint_status;
    if (matches.length !== 1 || !Array.isArray(files) || files.length !== 1 || files[0].type !== 'main' ||
        files[0].present !== true || await realpath(files[0].path) !== (await observe(c,m)).file) throw Error('Checkpoint mismatch');
    if (action === 'sample') return;
    if (action !== 'read' && relative(join(c.view,m.repo,m.file),files[0].path) !== '') throw Error('View mismatch');
    const jobs = await get('downloads');
    const loaded = (await get('health') as Input).all_models_loaded;
    if (!Array.isArray(jobs) || jobs.some(x => x.running !== false) || !Array.isArray(loaded) || loaded.length) throw Error('Busy');
  };
}

if (import.meta.main) {
  const raw = JSON.parse(readFileSync(process.argv[3]!, 'utf8'));
  const config = parseAgent(raw);
  const grants = { moves: raw.moves, reads: raw.reads };
  if (process.argv[2] === 'inventory') {
    const agent = new StorageAgent(config,async () => { throw Error('Inventory only'); },
      raw.machine === undefined ? {} : grants, raw.machine);
    console.log(JSON.stringify(await agent.handle({ node: config.node, action: 'inventory' })));
  } else if (process.argv[2] === 'serve') {
    const agent = new StorageAgent(config,localCheck(config,raw.lemonadePort ?? 13305,process.env.LEMONADE_API_KEY),
      grants, raw.machine);
    const server = createServer({ ca: readFileSync(raw.ca), cert: readFileSync(raw.cert), key: readFileSync(raw.key),
      requestCert: true, rejectUnauthorized: true, requestTimeout: 10000 }, async (req,res) => {
      res.setHeader('content-type','application/json');
      try {
        if (req.method !== 'POST' || req.url !== '/v1/storage') throw Error();
        let body = '';
        req.setEncoding('utf8');
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 4096) throw Error();
        }
        res.end(JSON.stringify(await agent.handle(JSON.parse(body))));
      } catch { res.writeHead(409).end('{}'); }
    });
    server.listen(raw.port ?? 9443,raw.bind ?? '127.0.0.1');
  } else throw Error('Expected inventory or serve and a configuration file');
}
