import type { Fleet, NodeCollector, OnDisk, Resident } from './collector.ts';
import { compatibility } from './hardware.ts';
import { Refused } from './settings.ts';
import { RecoveryMonitor, AUTOMATIC } from './recovery.ts';
import type { Recovery } from './policy.ts';
import type { CommandRecord } from './types.ts';

export const ACTIONS = ['load', 'unload', 'pin', 'unpin'] as const;
export type Action = typeof ACTIONS[number];
type Obj = Record<string, unknown>;

/** What a command would do now, told before it is sent. */
export interface Plan {
  options?: { ctx_size?: number; parallel_requests?: number };
  backend?: string;
  recipe?: string;
  action: Action;
  model: string;
  /** Why it cannot be done. Nothing is sent. */
  refusal: string | null;
  effects: string[];
  warnings: string[];
  /** The models that leave the memory if all goes well. They are sent back with the order, which holds only for these. */
  unloads: string[];
  /** The name to type first, on a server that production depends on. */
  confirm: string | null;
}

/** Loading a big model from a slow disk takes minutes. */
const LOAD_MS = 20 * 60_000;
/** An unload waits for the answers under way. */
const OTHER_MS = 5 * 60_000;
/** A type inside a sentence. */
const word = (type: string): string => (type === 'llm' ? 'LLM' : type);
const names = (list: { name: string }[]): string => list.map((m) => m.name).join(', ');

/**
 * What Lemonade unloads by itself to load a model, in its own order (router.cpp, 2026.51.5): first what cannot share the
 * machine or the NPU, pinned or not; then, when the places for that type are over, the unpinned one used least recently.
 */
export function makeRoom(wanted: { type: string; recipe: string; npu: boolean }, loaded: Resident[], places: number | null): { unloads: Resident[]; full: Resident[] | null } {
  const local = loaded.filter((m) => m.recipe !== 'cloud');
  const onNpu = (m: Resident): boolean => m.device.includes('npu');
  const unloads = local.filter((m) =>
    wanted.recipe === 'halogen' || m.recipe === 'halogen'
    || (wanted.recipe === 'flm' ? onNpu(m) && (m.recipe !== 'flm' || m.type === wanted.type) : wanted.npu && onNpu(m)));
  const same = local.filter((m) => m.type === wanted.type && !m.helper && !unloads.includes(m));
  if (places === null || places < 0 || same.length < places) return { unloads, full: null };
  const free = same.filter((m) => !m.pinned).sort((a, b) => a.lastUse - b.lastUse)[0];
  return free ? { unloads: [...unloads, free], full: null } : { unloads, full: same };
}

/** Model management and recovery share a per-server lock with inference tests. */
export class Commands {
  #fleet: Fleet;

  constructor(fleet: Fleet) {
    this.#fleet = fleet;
    fleet.store.interruptCommands(Date.now());
    const monitor = new RecoveryMonitor(fleet, (n, model, action, policy) => this.#recover(n, model, action, policy));
    fleet.onChange(() => monitor.check());
  }

  view(id: string): { models: { name: string; type: string; sizeGb: number | null; pinned: boolean; recipe: string; backends: string[] }[]; recent: CommandRecord[] } {
    const node = this.#node(id);
    const loaded = new Set(node.state.models.map((m) => m.name));
    return {
      models: node.choices().filter(m => !loaded.has(m.name)).map(({ name, type, sizeGb, pinned, recipe, backends }) => ({
        name, type, sizeGb, pinned, recipe, backends,
      })),
      recent: this.#fleet.store.commands(id, 20),
    };
  }

  async plan(id: string, action: unknown, model: unknown, backend?: unknown, options?: unknown): Promise<Plan> {
    return (await this.#check(this.#node(id), action, model, backend, options)).plan;
  }

  async #check(node: NodeCollector, action: unknown, model: unknown, backend?: unknown, options?: unknown): Promise<{ plan: Plan; loaded: Resident[] }> {
    if (!ACTIONS.includes(action as Action)) throw new Refused('Unknown command');
    // Lemonade takes an unload without a name as "unload everything".
    if (typeof model !== 'string' || !model.trim()) throw new Refused('Choose a model');
    if (!node.state.commands) throw new Refused(`Commands are off for ${node.state.name}: turn them on in Settings`);
    if (backend && (action !== 'load' || typeof backend !== 'string')) throw new Refused('Choose a backend for a load');
    const checked = await this.#look(node, action as Action, model, typeof backend === 'string' ? backend : undefined);
    if (node.retired || !node.state.commands) throw new Refused('Server settings changed. Review the command again');
    if (options !== undefined && !checked.plan.refusal) {
      if (action !== 'load' || checked.saved?.recipe !== 'llamacpp' || checked.saved.type !== 'llm' ||
          !options || typeof options !== 'object' || Array.isArray(options) || !Object.keys(options).length ||
          Object.keys(options).some(k => k !== 'ctx_size' && k !== 'parallel_requests')) {
        throw new Refused('Temporary options require a llama.cpp chat model');
      }
      const values = options as Obj;
      const parsed: NonNullable<Plan['options']> = {};
      for (const key of ['ctx_size', 'parallel_requests'] as const) {
        const value = values[key];
        if (value === undefined) continue;
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 ||
            value > (key === 'ctx_size' ? 1048576 : 32)) throw new Refused('Invalid context or parallel request count');
        parsed[key] = value;
      }
      checked.plan.options = parsed;
      checked.plan.warnings.push(`Temporary context: ${parsed.ctx_size ?? 'default'} tokens per slot. Parallel requests: ${parsed.parallel_requests ?? 'default'}. Each slot consumes memory. Check capacity before loading.`);
    }
    for (const name of checked.plan.unloads) if (node.state.requiredModels.includes(name)) {
      checked.plan.warnings.push(name + ' is required on this server. Removing it will trigger an alert.');
      if (node.recovery) checked.plan.warnings.push('Automatic recovery will try to reload ' + name + ' after the configured delay.');
    }
    if (action === 'unpin' && node.state.requiredModels.includes(model)) {
      checked.plan.warnings.push(model + ' is required on this server. Unpinning allows Lemonade to unload it.');
      if (node.recovery?.mode === 'pin') checked.plan.warnings.push('Automatic recovery will try to pin this model again.');
    }
    return checked;
  }

  /** Checks again, on what the server says now, then sends. It returns at once: loading can take minutes. */
  async run(input: Obj, who: string, allowed?: () => boolean): Promise<void> {
    const node = this.#node(String(input['node'] ?? ''));
    const s = node.state;
    if (this.#fleet.busy.has(s.id)) throw new Refused(`${s.name} is still carrying out another command`);
    this.#fleet.busy.add(s.id);
    try {
      const { plan, loaded } = await this.#check(node, input['action'], input['model'], input['backend'], input['options']);
      if (plan.refusal) throw new Refused(plan.refusal);
      const seen = Array.isArray(input['unloads']) ? input['unloads'] : [];
      const warnings = input['warnings'] ?? [];
      if (seen.length !== plan.unloads.length || plan.unloads.some((m) => !seen.includes(m))
        || !Array.isArray(warnings) || warnings.length !== plan.warnings.length || plan.warnings.some((w, i) => warnings[i] !== w)) {
        throw new Refused('Something changed on the server since you looked. Read the effects again, then confirm');
      }
      if (plan.confirm && input['confirm'] !== plan.confirm) throw new Refused(`Type ${plan.confirm} to confirm: ${s.production} depends on this server`);
      if (this.#fleet.stopping) throw new Refused('Console is stopping');
      if (allowed && !allowed()) throw new Refused('Settings or maintenance changed. Preview again');
      const pinned = plan.action === 'load' && typeof input['pinned'] === 'boolean' ? input['pinned'] : undefined;
      const t = Date.now();
      const record = this.#fleet.store.startCommand({ t, node: s.id, model: plan.model, action: plan.action, who });
      s.command = { action: plan.action, model: plan.model, who, since: t };
      this.#fleet.changed();
      this.#fleet.track(this.#send(node, plan, pinned, loaded, record));
    } catch (e) {
      this.#fleet.busy.delete(s.id);
      throw e;
    }
  }

  async #recover(node: NodeCollector, model: string, action: 'load' | 'pin', policy: Recovery): Promise<void> {
    const s = node.state;
    if (this.#fleet.busy.has(s.id)) return;
    this.#fleet.busy.add(s.id);
    try {
      const { plan, loaded, saved } = await this.#look(node, action, model);
      const allowed = () => !this.#fleet.stopping && !node.retired && s.commands && node.recovery === policy &&
        node.fresh && !node.maintenance(Date.now()).until && s.requiredModels.includes(model);
      if (!allowed()) return;
      if (plan.refusal) throw new Refused(plan.refusal);
      if (plan.unloads.length || loaded.some((m) => m.busy) || s.models.some((m) => m.running || m.waiting)) {
        throw new Refused('Would evict a model or interrupt work');
      }
      if (action === 'load') {
        if (loaded.length && !policy.shared) throw new Refused('Other models are resident');
        if (!saved || saved.npu) throw new Refused('Cannot verify memory for this device');
        const { sizeGb } = saved;
        const current = await node.residents();
        if (!allowed()) return;
        const limit = current.places[saved.type];
        if (limit == null || !Number.isInteger(limit)) throw new Refused('Unknown model capacity');
        const room = makeRoom(saved, current.loaded, limit);
        if (room.full || room.unloads.length || current.loaded.length !== loaded.length ||
            current.loaded.some((m) => m.busy || !loaded.some((old) => old.name === m.name)) ||
            s.models.some((m) => m.running || m.waiting)) throw new Refused('Server changed during preflight');
        const total = s.gpuMemTotal, used = s.meters.gpuMem;
        if (!sizeGb || sizeGb <= 0 || !total || used == null || used < 0 || total - used < sizeGb * 1.2 ||
            !s.specs || s.specs.sharedMemory || s.gpuCapacity?.length !== 1) {
          throw new Refused('Insufficient or uncertain dedicated GPU memory');
        }
      }
      const t = Date.now();
      const record = this.#fleet.store.startCommand({ t, node: s.id, model, action, who: AUTOMATIC });
      s.command = { action, model, who: AUTOMATIC, since: t };
      this.#fleet.changed();
      await this.#send(node, plan, policy.mode === 'pin' ? true : undefined, loaded, record, true);
    } finally { this.#fleet.busy.delete(s.id); }
  }

  async #send(node: NodeCollector, plan: Plan, pinned: boolean | undefined, before: Resident[], record: number, automatic = false): Promise<void> {
    let error: string | null = null;
    try {
      const body = { model_name: plan.model, ...(plan.options && { ...plan.options, save_options: false }), ...(plan.backend ? { [plan.recipe + '_backend']: plan.backend } : {}) };
      if (plan.action === 'load') await node.order('/v1/load', pinned === undefined ? body : { ...body, pinned }, LOAD_MS);
      else if (plan.action === 'unload') await node.order('/v1/unload', body, OTHER_MS);
      else await node.order('/internal/pin', { ...body, pinned: plan.action === 'pin' }, OTHER_MS);
      if (automatic) {
        const model = (await node.residents()).loaded.find((m) => m.name === plan.model);
        if (!model || (pinned && !model.pinned)) throw new Error('Recovery could not be verified');
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      if (plan.action === 'load') error += await this.#lost(node, before);
    }
    try {
      this.#fleet.store.endCommand(record, Date.now(), error);
    } catch (e) { console.error('A command could not be recorded:', e); }
    node.state.command = null;
    if (!automatic) this.#fleet.busy.delete(node.state.id);
    this.#fleet.readNow(node);
    this.#fleet.changed();
    if (automatic && error) throw new Error('Verification or command failed. Check the command log');
  }

  /** A failed load can have emptied the server: say what is missing, as nobody else will. */
  async #lost(node: NodeCollector, before: Resident[]): Promise<string> {
    if (!before.length) return '';
    try {
      const now = new Set((await node.residents()).loaded.map((m) => m.name));
      const gone = before.filter((m) => !now.has(m.name));
      return gone.length ? `. No longer loaded: ${names(gone)}` : '. The other models are still loaded';
    } catch { return '. The server does not say which models are still loaded'; }
  }

  #node(id: string): NodeCollector {
    const node = this.#fleet.nodes.find((n) => n.state.id === id);
    if (!node) throw new Refused('This server is no longer in the list: reload the page');
    return node;
  }

  async #look(node: NodeCollector, action: Action, model: string, backend?: string): Promise<{ plan: Plan; loaded: Resident[]; saved?: OnDisk }> {
    const s = node.state;
    const plan: Plan = { action, model, refusal: null, effects: [], warnings: [], unloads: [], confirm: s.production && action !== 'pin' ? s.name : null };
    let seen: Awaited<ReturnType<NodeCollector['residents']>>;
    try { seen = await node.residents(); } catch { return { plan: { ...plan, refusal: `${s.name} does not answer now` }, loaded: [] }; }
    const { loaded, places } = seen;
    const it = loaded.find((m) => m.name === model);
    const no = (refusal: string): { plan: Plan; loaded: Resident[] } => ({ plan: { ...plan, refusal }, loaded });
    const waits = (m: Resident[]): string => `${names(m)} ${m.length === 1 ? 'is' : 'are'} answering now. Lemonade waits for the end of it, and until then it may not answer anyone else.`;

    if (action === 'load') {
      if (it) return no(`${model} is already loaded`);
      // Asked to load a model it does not have, Lemonade downloads it.
      let disk: Awaited<ReturnType<NodeCollector['diskModels']>>;
      try { disk = await node.diskModels(); } catch { return no('Cannot verify the models on disk. Try again later'); }
      const saved = disk.find((m) => m.name === model);
      if (!saved) return no(`${model} is not on the disk of ${s.name}`);
      if (!saved.loadable) return no(`${model} is not a model that can be loaded by itself`);
      const catalog = await node.backendCatalog().catch(() => null);
      const decision = compatibility(saved, node.fresh && disk.filter(m => m.name === model).length === 1 ? catalog?.items ?? null : null);
      if (decision.state !== 'ready') return no(decision.reason);
      if (backend) {
        if (!decision.choices.includes(backend)) {
          return no('This backend is not installed and selectable for the model');
        }
        plan.recipe = saved.recipe;
        plan.backend = backend;
        saved.npu = backend === 'npu' || saved.recipe === 'flm' || saved.recipe === 'ryzenai-llm';
        plan.effects.push('Use ' + saved.recipe + ':' + backend + ' for this load only.');
      }
      const limit = places[saved.type] ?? null;
      const room = makeRoom(saved, loaded, limit);
      if (room.full) return no(`${s.name} keeps ${limit} ${word(saved.type)} model${limit === 1 ? '' : 's'} at a time, and ${names(room.full)} ${room.full.length === 1 ? 'is' : 'are'} pinned. Unpin or unload one first`);
      plan.unloads = room.unloads.map((m) => m.name);
      if (room.unloads.length) plan.effects.push(`${names(room.unloads)} will be unloaded to make room.`);
      const busy = room.unloads.filter((m) => m.busy);
      if (busy.length) plan.warnings.push(waits(busy));
      const pinned = room.unloads.filter((m) => m.pinned);
      if (pinned.length) plan.warnings.push(`${names(pinned)} ${pinned.length === 1 ? 'is' : 'are'} pinned, but cannot share the hardware with this model.`);
      const { gpuMem } = s.meters;
      const free = s.gpuMemTotal !== null && gpuMem !== null ? Math.max(0, s.gpuMemTotal - gpuMem) : null;
      if (saved.sizeGb !== null) {
        plan.effects.push(`The model is ${saved.sizeGb.toFixed(1)} GB on disk${free === null ? '' : `, and ${free.toFixed(1)} GB of GPU memory are free now`}. Its context takes memory on top.`);
        if (free !== null && saved.sizeGb > free) plan.warnings.push(room.unloads.length ? 'It fits only if the unload frees enough memory.' : 'It does not fit in the free GPU memory.');
      }
      if (s.specs?.sharedMemory) plan.effects.push('This GPU uses the RAM of the machine, which other programs use too: this console does not see how much of it they take.');
      const risk = loaded.filter((m) => m.recipe !== 'cloud' && !room.unloads.includes(m));
      if (risk.length) plan.warnings.push(`If the loading fails, Lemonade unloads everything, pinned models too, and tries once more. At risk: ${names(risk)}.`);
      return { plan, loaded, saved };
    }

    if (!it) return no(`${model} is not loaded`);
    if (action === 'unload') {
      plan.unloads = [model];
      plan.effects.push('It leaves the memory. The next request for it waits while it loads again.');
      if (it.pinned) plan.warnings.push('It is pinned: someone wanted it always ready.');
      if (it.busy) plan.warnings.push(waits([it]));
      return { plan, loaded };
    }
    if (it.pinned === (action === 'pin')) return no(`${model} is already ${it.pinned ? 'pinned' : 'not pinned'}`);
    if (action === 'pin') {
      plan.effects.push('Lemonade no longer unloads it after a pause or to make room.', 'It holds until the model is unloaded or the server restarts.');
      const limit = places[it.type] ?? -1;
      const others = loaded.filter((m) => m !== it && m.type === it.type && m.pinned && !m.helper).length;
      if (limit > 0 && others + 1 >= limit) plan.warnings.push(`Every place for ${word(it.type)} models is then taken: requests for another one will fail.`);
    } else {
      plan.effects.push(`Lemonade can unload it to make room${s.models.find((m) => m.name === model)?.unloadsWhenIdle || node.unloadsWhenIdle ? ', and after a pause without requests' : ''}.`);
      if (node.catalog.find((m) => m.name === model)?.pinned) plan.effects.push('Its saved options pin it: it is pinned again the next time it loads.');
    }
    return { plan, loaded };
  }
}
