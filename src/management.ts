import { randomUUID } from 'node:crypto';
import type { Fleet } from './collector.ts';
import type { Commands, Plan } from './commands.ts';
import { Backends, type BackendPlan } from './backends.ts';
import { profile, Refused, type Settings } from './settings.ts';

type Input = Record<string, unknown>;
interface Target { id: string; name: string; plan?: Plan; backend?: BackendPlan; refusal?: string }
interface Preview { revision: number; session: string; expires: number; input: Input; targets: Target[] }
interface Release { version?: string; checked?: number; attempted?: number; error?: string }

const day = 86_400_000;
const numeric = /^v?(\d+\.\d+\.\d+)$/i;
export function updateStatus(installed: string | null, latest?: string) {
  const local = installed?.match(numeric)?.[1];
  const remote = latest?.match(numeric)?.[1];
  if (!local || !remote) return 'Unknown';
  const diff = local.localeCompare(remote, 'en', { numeric: true });
  return diff < 0 ? 'Update available' : diff > 0 ? 'Ahead of release' : 'Current';
}

export class Management {
  readonly backends: Backends;
  #fleet: Fleet;
  #settings: Settings;
  #commands: Commands;
  #pending = new Map<string, Preview>();
  #automatic = process.env['LEMON_GROVE_UPDATE_CHECKS'] === '1';
  #checking?: Promise<Release>;

  constructor(fleet: Fleet, settings: Settings, commands: Commands) {
    this.#fleet = fleet;
    this.#settings = settings;
    this.#commands = commands;
    this.backends = new Backends(fleet);
  }

  #release(): Release { return this.#fleet.store.setting<Release>('lemonadeRelease') ?? {}; }

  start() {
    if (!this.#automatic) return () => {};
    const check = () => {
      if (Date.now() - (this.#release().attempted ?? 0) >= day) {
        this.#fleet.track(this.check().then(() => {}, () => console.error('Unable to save release check')));
      }
    };
    check();
    const timer = setInterval(check, 3600_000);
    return () => clearInterval(timer);
  }

  check() {
    return this.#checking ??= this.#fetch().finally(() => { this.#checking = undefined; });
  }

  async #fetch(): Promise<Release> {
    const previous = this.#release();
    const attempted = Date.now();
    if (previous.attempted && attempted - previous.attempted < 60_000) return previous;
    let result: Release;
    try {
      const response = await fetch('https://api.github.com/repos/lemonade-sdk/lemonade/releases/latest', {
        headers: { 'User-Agent': 'LemonGrove' }, signal: AbortSignal.timeout(6000), redirect: 'error',
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const release = await response.json() as Input;
      const tag = release['tag_name'];
      if (release['draft'] || release['prerelease'] || typeof tag !== 'string' || !numeric.test(tag)) throw new Error();
      result = { attempted, checked: attempted, version: tag.replace(/^v/i, '') };
    } catch {
      result = { ...previous, attempted, error: 'Could not verify the latest stable release on GitHub' };
    }
    this.#fleet.store.saveSettings({ lemonadeRelease: result }, attempted, []);
    return result;
  }

  view() {
    const release = this.#release();
    const servers = this.#settings.view().servers.map((s, i) => {
      const { version, online } = this.#fleet.nodes[i]!.state;
      const history = this.#fleet.store.inventory(s.id);
      const installed = version ?? history[0]?.data.version ?? null;
      return {
        choices: s.choices,
        loadable: s.commands ? this.#fleet.nodes[i]!.choices().map(m => m.name).filter(name =>
          !this.#fleet.nodes[i]!.state.models.some(m => m.name === name)) : [],
        id: s.id, name: s.name, group: s.group, tags: s.tags, online, installed, history,
        update: updateStatus(installed, release.version), profile: profile(s),
        local: { commands: !!s.commands, recovery: s.policy?.recovery ?? null,
          synthetic: s.synthetic ? { model: s.synthetic.model, minutes: s.synthetic.minutes } : null },
      };
    });
    return { servers, templates: this.#settings.templates(), automatic: this.#automatic, release };
  }

  #available(id: string) {
    const node = this.#fleet.nodes.find((n) => n.state.id === id);
    if (!node || node.retired || node.maintenance(Date.now()).until) throw new Refused('Unavailable or in maintenance');
    if (this.#fleet.busy.has(id)) throw new Refused('Another operation is in progress');
  }

  async preview(input: Input, session: string) {
    const ids = input['ids'];
    const model = input['operation'] === 'model';
    const backend = input['operation'] === 'backend';
    const max = backend && input['action'] === 'compare' ? 1 : backend || model ? 10 : 50;
    if (!Array.isArray(ids) || !ids.length || ids.length > max || new Set(ids).size !== ids.length) {
      throw new Refused('Choose 1 to ' + max + ' different servers');
    }
    const revision = this.#settings.revision;
    const targets: Target[] = ids.map((id) => {
      const node = this.#fleet.nodes.find((n) => n.state.id === id);
      if (!node) throw new Refused('Unknown server');
      return { id, name: node.state.name };
    });
    const rows = backend ? await Promise.all(targets.map(async (target) => {
      const { id, name } = target;
      try {
        this.#available(id);
        const node = this.#fleet.nodes.find((n) => n.state.id === id)!;
        const plan = await this.backends.plan(node, input);
        target.backend = plan;
        return { id, name, effects: plan.effects, confirm: plan.confirm };
      } catch (e) {
        target.refusal = e instanceof Refused ? e.message : 'Cannot verify backend support or access';
        return { id, name, refusal: target.refusal, effects: [] };
      }
    })) : model ? await Promise.all(targets.map(async (target) => {
      try {
        this.#available(target.id);
        const plan = await this.#commands.plan(target.id, input['action'], input['model'], input['backend']);
        if (plan.refusal) target.refusal = plan.refusal;
        else target.plan = plan;
      } catch (e) { target.refusal = e instanceof Refused ? e.message : 'Cannot verify command'; }
      const { plan, id, name, refusal } = target;
      return { id, name, refusal, confirm: plan?.confirm, effects: plan ? [plan.action + ' · ' + plan.model, ...plan.effects, ...plan.warnings] : [] };
    })) : this.#settings.batch(ids, input);
    if (this.#settings.revision !== revision) throw new Refused('Settings changed. Preview again');
    const token = randomUUID();
    const now = Date.now();
    let expires = now + 120_000;
    if (input['operation'] === 'maintenance' && input['action'] === 'end') {
      // Do not end a different window that started after the preview.
      for (const n of this.#fleet.nodes) if (ids.includes(n.state.id)) expires = Math.min(expires, n.maintenance(now).next ?? expires);
    }
    for (const [key, p] of this.#pending) if (p.session === session || p.expires <= Date.now()) this.#pending.delete(key);
    if (this.#pending.size >= 100) throw new Refused('Too many pending changes');
    this.#pending.set(token, { revision, session, input, targets, expires });
    return { token, expires, rows };
  }

  async apply(body: Input, session: string, who: string) {
    const token = String(body['token'] ?? '');
    const p = this.#pending.get(token);
    if (!p || p.session !== session || p.expires <= Date.now() || p.revision !== this.#settings.revision) {
      throw new Refused('Preview expired or settings changed. Preview again');
    }
    const ids = p.targets.map((t) => t.id);
    const confirmations = body['confirm'];
    const confirm = (i: number) => Array.isArray(confirmations) ? confirmations[i] : undefined;
    p.targets.forEach(({ plan, backend }, i) => {
      if (backend?.confirm && confirm(i) !== backend.confirm) throw new Refused('Type ' + backend.confirm + ' to confirm');
      if (plan?.confirm && confirm(i) !== plan.confirm) throw new Refused('Type ' + plan.confirm + ' to confirm');
    });
    this.#pending.delete(token);
    if (p.input['operation'] === 'backend') {
      const batch = randomUUID();
      const rows = await Promise.all(p.targets.map(async ({ id, name, backend, refusal }) => {
        if (!backend) return { name, result: 'Skipped · ' + refusal };
        try {
          this.#available(id);
          const node = this.#fleet.nodes.find((n) => n.state.id === id)!;
          await this.backends.submit(node, backend, p.input, who, batch, () => this.#settings.revision === p.revision);
          return { name, result: 'Submitted · check backend history for completion' };
        } catch (e) { return { name, result: 'Skipped · ' + (e instanceof Refused ? e.message : 'Cannot submit') }; }
      }));
      return { rows };
    }
    if (p.input['operation'] !== 'model') {
      return { rows: this.#settings.batch(ids, p.input, who).map((r) => ({ name: r.name, result: r.effects.length ? 'Saved' : 'Unchanged' })) };
    }
    const rows = await Promise.all(p.targets.map(async ({ id, name, plan, refusal }, i) => {
      if (!plan) return { name, result: 'Skipped · ' + refusal };
      try {
        this.#available(id);
        await this.#commands.run({ ...plan, node: id, confirm: confirm(i) }, who, () =>
          this.#settings.revision === p.revision && !this.#fleet.nodes.find((n) => n.state.id === id)?.maintenance(Date.now()).until);
        return { name, result: 'Submitted · check command history for completion' };
      } catch (e) { return { name, result: 'Skipped · ' + (e instanceof Refused ? e.message : 'Cannot submit') }; }
    }));
    return { rows };
  }
}
