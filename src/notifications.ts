import type { Fleet } from './collector.ts';
import type { Warning } from './alerts.ts';

interface Incident extends Warning { node: string; name: string; opened: number }
type Delivery = { t: number; ok: boolean; status: number | null };
type Change = { event: 'opened' | 'resolved'; incident: Incident };
type Notice = Change | { event: 'test' };
const key = (n: Incident): string => JSON.stringify([n.node, n.rule, n.model]);

/** The destination can contain a secret. It never goes to the database, page or logs. */
function endpoint(raw?: string): URL | undefined {
  if (!raw) return;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.hash) return;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return url;
}

/** Reconcile current conditions with successfully delivered openings. No browser is needed.
 * A slow or unreachable receiver cannot build up a queue of old readings. */
export class Notifications {
  #fleet: Fleet;
  #url: URL | undefined;
  #enabled: boolean;
  #muteUntil: number;
  #open = new Map<string, Incident>();
  #last: Delivery | null = null;
  #retryAt = new Map<string, { at: number; count: number }>();
  #storageRetry = 0;
  #cooldowns = new Map<string, number>();
  #busy = false;
  #pending = false;
  #stopped = false;
  #off: () => void;

  constructor(fleet: Fleet, raw?: string) {
    this.#fleet = fleet;
    this.#url = endpoint(raw);
    this.#enabled = fleet.store.setting<boolean>('notify') ?? false;
    this.#muteUntil = fleet.store.setting<number>('muteUntil') ?? 0;
    for (const n of fleet.store.setting<Incident[]>('notified') ?? []) this.#open.set(key(n), n);
    this.#retryAt = new Map(fleet.store.setting<[string, { at: number; count: number }][]>('notificationRetries') ?? []);
    this.#cooldowns = new Map(fleet.store.setting<[string, number][]>('notificationCooldowns') ?? []);
    this.#off = fleet.onChange(() => this.check());
  }

  view() {
    return { configured: !!this.#url, enabled: this.#enabled, muteUntil: this.#muteUntil, last: this.#last };
  }

  configure(enabled: boolean, muteMinutes: number, who: string): void {
    const t = Date.now();
    const muteUntil = enabled && muteMinutes ? t + muteMinutes * 60_000 : 0;
    const what = !enabled ? 'off' : muteUntil ? 'paused for ' + muteMinutes + ' minutes' : 'on';
    this.#fleet.store.saveSettings({ notify: enabled, muteUntil, notificationRetries: [] }, t, ['Webhook notifications ' + what], who);
    this.#enabled = enabled;
    this.#muteUntil = muteUntil;
    this.#retryAt.clear();
    this.check();
  }

  async #post(notice: Notice): Promise<boolean> {
    if (!this.#url) return false;
    let status: number | null = null;
    try {
      const res = await fetch(this.#url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'Lemon Grove', t: Date.now(), ...notice }),
        redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch { /* Do not log errors containing the receiver's address. */ }
    const ok = status !== null && status >= 200 && status < 300;
    this.#last = { t: Date.now(), ok, status };
    return ok;
  }

  test(): Promise<boolean> { return this.#post({ event: 'test' }); }

  #changes(): Change[] {
    const { nodes, t } = this.#fleet.snapshot();
    const active = new Map<string, Incident>();
    const changes: Change[] = [];
    let removed = false;
    for (const n of nodes) for (const w of n.warnings) {
      const incident = { ...w, node: n.id, name: n.name, opened: t };
      active.set(key(incident), incident);
    }
    for (const [id, incident] of this.#open) {
      const node = this.#fleet.nodes.find((n) => n.state.id === incident.node);
      if (!node?.tracks(incident)) {
        this.#open.delete(id);
        removed = true;
        continue;
      }
      // An unreachable server cannot tell us whether the disk or a model recovered.
      if (node.maintenance(t).until !== null || !node.observed || (!node.state.online && incident.rule !== 'offline')) continue;
      if (incident.rule === 'disk' && (node.state.specs?.diskFree == null || !node.state.specs.diskTotal)) continue;
      if (incident.rule === 'outdated' && (!node.state.version || this.#fleet.nodes.some((n) => !n.state.version))) continue;
      if (!active.has(id) && node.canResolve(incident)) changes.push({ event: 'resolved', incident });
    }
    if (removed) this.#save();
    for (const [id, at] of this.#cooldowns) if (at + 86_400_000 <= t) this.#cooldowns.delete(id);
    for (const [id, incident] of active) if (!this.#open.has(id)) {
      const last = this.#cooldowns.get(id);
      const seconds = this.#fleet.nodes.find((n) => n.state.id === incident.node)?.cooldown(incident.rule) ?? 0;
      if (last == null || t - last >= seconds * 1000) changes.push({ event: 'opened', incident });
    }
    let trimmed = false;
    for (const id of this.#retryAt.keys()) if (!this.#open.has(id) && !active.has(id)) {
      const [nodeId] = JSON.parse(id) as string[];
      const node = this.#fleet.nodes.find((n) => n.state.id === nodeId);
      if (node && (!node.observed || !node.state.online || node.maintenance(t).until)) continue;
      this.#retryAt.delete(id);
      trimmed = true;
    }
    if (trimmed) this.#save();
    return changes.filter((c) => (this.#retryAt.get(key(c.incident))?.at ?? 0) <= t);
  }

  #save(): void {
    this.#fleet.store.saveSettings({ notified: [...this.#open.values()], notificationRetries: [...this.#retryAt],
      notificationCooldowns: [...this.#cooldowns] }, Date.now(), []);
  }

  check(): void {
    if (this.#stopped || !this.#enabled || !this.#url || Date.now() < Math.max(this.#muteUntil, this.#storageRetry)) return;
    if (this.#busy) { this.#pending = true; return; }
    this.#busy = true;
    this.#fleet.track(this.#deliver().catch(() => {
      this.#storageRetry = Date.now() + 60_000;
      console.error('Could not update notification state');
    }).finally(() => {
      this.#busy = false;
      if (this.#pending) { this.#pending = false; this.check(); }
    }));
  }

  async #deliver(): Promise<void> {
    while (!this.#stopped && this.#enabled && Date.now() >= this.#muteUntil) {
      const change = this.#changes()[0];
      if (!change) return;
      const ok = await this.#post(change);
      if (this.#stopped) return;
      const id = key(change.incident);
      if (!ok) {
        const count = Math.min(5, (this.#retryAt.get(id)?.count ?? 0) + 1);
        this.#retryAt.set(id, { count, at: Date.now() + 60_000 * Math.min(15, 2 ** (count - 1)) });
        this.#save();
        continue;
      }
      this.#retryAt.delete(id);
      if (change.event === 'opened') {
        this.#open.set(id, change.incident);
        if (change.incident.severity) this.#cooldowns.set(id, Date.now());
      } else this.#open.delete(id);
      this.#save();
    }
  }

  stop(): void { this.#stopped = true; this.#off(); }
}
