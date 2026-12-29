import type { Fleet } from './collector.ts';
import { delivered } from './deliveries.ts';
import { condition, key, type Incident } from './incidents.ts';
import { accepts, destinations, parseRoute, type Destination, type Route, type Notice } from './channels.ts';

type Delivery = { t: number; ok: boolean; status: number | null };
type Change = { event: 'opened' | 'resolved'; incident: Incident };
export class Notifications {
  #fleet: Fleet;
  #queues: Queue[];
  #invalid: number;
  #retrying = new Set<number>();
  #off: () => void;
  #enabled: boolean;
  #muteUntil: number;
  #stopped = false;

  constructor(fleet: Fleet, legacy?: string, config?: string) {
    this.#fleet = fleet;
    this.#enabled = fleet.store.setting<boolean>('notify') ?? false;
    this.#muteUntil = fleet.store.setting<number>('muteUntil') ?? 0;
    const { channels, invalid } = destinations(legacy, config);
    this.#invalid = invalid;
    this.#queues = channels.map((c) => new Queue(fleet, c));
    this.#off = fleet.onChange(() => this.check());
  }

  view() {
    const channels = this.#queues.map((q) => q.view());
    return { configured: !!channels.length, enabled: this.#enabled, muteUntil: this.#muteUntil, channels, invalid: this.#invalid,
      last: channels.map((c) => c.last).sort((a, b) => (b?.t ?? 0) - (a?.t ?? 0))[0] ?? null };
  }

  configure(enabled: boolean, muteMinutes: number, who: string): void {
    const t = Date.now();
    const muteUntil = enabled && muteMinutes ? t + muteMinutes * 60_000 : 0;
    const what = !enabled ? 'off' : muteUntil ? 'paused for ' + muteMinutes + ' minutes' : 'on';
    this.#fleet.store.saveSettings({ notify: enabled, muteUntil }, t, ['Notifications ' + what], who);
    this.#enabled = enabled;
    this.#muteUntil = muteUntil;
    for (const q of this.#queues) q.resetRetries();
    this.check();
  }

  route(input: Record<string, unknown>, who: string): void {
    const q = this.#queues.find((item) => item.view().id === input['id']);
    if (!q) throw new Error('Unknown channel');
    const route = parseRoute(input, this.#fleet.nodes.map((n) => n.state.id));
    q.configure(route, who);
    this.check();
  }

  async test(id: unknown = 'default', who: string | null = null): Promise<boolean> {
    return this.#queues.find((item) => item.view().id === id)?.test(who) ?? false;
  }

  async retry(id: unknown, who: string): Promise<boolean> {
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new Error('Invalid delivery');
    const row = this.#fleet.store.deliveries.failed(id);
    if (!row || this.#stopped) throw new Error('Only the latest failed attempt can be retried');
    const queue = this.#queues.find((q) => q.view().id === row.channel && q.view().type === row.type);
    if (!queue) throw new Error('Channel no longer configured');
    if (this.#retrying.has(id)) throw new Error('Retry already in progress');
    this.#retrying.add(id);
    try {
      return row.event === 'test' ? await queue.test(who, row.attempt + 1) : await queue.retry(row.incident, row.event, who);
    } finally { this.#retrying.delete(id); }
  }

  check(): void {
    if (this.#stopped) return;
    try {
      this.#fleet.store.incidents.sync(this.#fleet);
      for (const q of this.#queues) q.check(this.#enabled, this.#muteUntil);
    } catch { console.error('Could not update incident and notification state'); }
  }

  stop(): void {
    this.#stopped = true;
    this.#off();
    for (const q of this.#queues) q.stop();
  }
}

/** Each destination owns its delivery history, retries and cooldowns. */
class Queue {
  #fleet: Fleet;
  #channel: Destination;
  #route: Route;
  #suffix: string;
  #enabled = false;
  #muteUntil = 0;
  #open = new Map<string, Incident>();
  #last: Delivery | null = null;
  #retryAt = new Map<string, { at: number; count: number }>();
  #storageRetry = 0;
  #cooldowns = new Map<string, number>();
  #busy = false;
  #pending = false;
  #stopped = false;

  constructor(fleet: Fleet, channel: Destination) {
    this.#fleet = fleet;
    this.#channel = channel;
    this.#last = fleet.store.deliveries.last(channel);
    this.#suffix = channel.id === 'default' ? '' : ':' + channel.type + ':' + channel.id;
    this.#route = fleet.store.setting<Route>('notificationRoute' + this.#suffix) ??
      { enabled: !this.#suffix, nodes: [], minimum: 'info', afterMinutes: 0 };
    for (const n of fleet.store.setting<Incident[]>('notified' + this.#suffix) ?? []) this.#open.set(key(n), n);
    this.#retryAt = new Map(fleet.store.setting<[string, { at: number; count: number }][]>('notificationRetries' + this.#suffix) ?? []);
    this.#cooldowns = new Map(fleet.store.setting<[string, number][]>('notificationCooldowns' + this.#suffix) ?? []);
  }

  view() { return { id: this.#channel.id, type: this.#channel.type, ...this.#route, last: this.#last }; }
  resetRetries(): void { this.#retryAt.clear(); this.#save(); }
  configure(route: Route, who: string): void {
    this.#fleet.store.saveSettings({ ['notificationRoute' + this.#suffix]: route }, Date.now(),
      ['Notification channel ' + this.#channel.id + ' · ' + JSON.stringify(route)], who);
    this.#route = route;
    this.resetRetries();
  }

  async #post(notice: Notice, who: string | null = null, testAttempt = 1): Promise<boolean> {
    const delayed = this.#route.afterMinutes > 0;
    let status: number | null = null;
    try {
      const res = await fetch(this.#channel.url, {
        method: 'POST', headers: this.#channel.headers,
        body: JSON.stringify(this.#channel.payload(notice, delayed)),
        redirect: 'error', signal: AbortSignal.timeout(5_000),
      });
      status = res.status;
      await res.body?.cancel();
    } catch { /* Do not log errors containing the receiver's address. */ }
    const ok = delivered(status);
    this.#last = { t: Date.now(), ok, status };
    try { this.#fleet.store.deliveries.record(this.#channel, notice, delayed, status, who, testAttempt); }
    catch { console.error('Could not record delivery outcome'); }
    return ok;
  }

  test(who: string | null, attempt = 1): Promise<boolean> { return this.#post({ event: 'test' }, who, attempt); }

  async retry(incident: number | null, event: string, who: string): Promise<boolean> {
    if (this.#busy || !this.#enabled || Date.now() < this.#muteUntil) throw new Error('Channel busy, disabled or paused');
    const change = this.#changes(true).find((c) => c.incident.id === incident &&
      (c.event === 'opened' && this.#route.afterMinutes ? 'escalated' : c.event) === event);
    if (!change || !this.#retryAt.has(key(change.incident))) throw new Error('Delivery no longer pending or eligible');
    this.#busy = true;
    try { return await this.#attempt(change, who); }
    finally { this.#finish(); }
  }

  #changes(ignoreDeadline = false): Change[] {
    const t = Date.now();
    const active = new Map<string, Incident>();
    const changes: Change[] = [];
    let removed = false;
    for (const [k, item] of this.#fleet.store.incidents.current) {
      const { status, closed: _closed, assignee: _owner, ...incident } = item;
      if (!accepts(this.#route, incident)) continue;
      const node = this.#fleet.nodes.find((n) => n.state.id === incident.node);
      if (!node?.observed || node.maintenance(t).until !== null) continue;
      if (this.#route.afterMinutes && (status !== 'open' || t < incident.opened + this.#route.afterMinutes * 60000)) continue;
      active.set(k, incident);
    }
    for (const [id, incident] of this.#open) {
      const status = condition(this.#fleet, incident, t);
      const current = this.#fleet.store.incidents.current.get(id);
      if (status === 'retired' || !accepts(this.#route, incident)) {
        this.#open.delete(id);
        removed = true;
      } else if (current && incident.id && current.id !== incident.id) {
        // A recovery and a new episode both occurred while delivery was paused.
        this.#open.delete(id);
        this.#retryAt.delete(id);
        removed = true;
      } else if (status === 'resolved' && !current) {
        changes.push({ event: 'resolved', incident });
      }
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
    return ignoreDeadline ? changes : changes.filter((c) => (this.#retryAt.get(key(c.incident))?.at ?? 0) <= t);
  }

  #save(): void {
    this.#fleet.store.saveSettings({ ['notified' + this.#suffix]: [...this.#open.values()], ['notificationRetries' + this.#suffix]: [...this.#retryAt],
      ['notificationCooldowns' + this.#suffix]: [...this.#cooldowns] }, Date.now(), []);
  }

  check(enabled = this.#enabled, muteUntil = this.#muteUntil): void {
    this.#enabled = enabled && this.#route.enabled;
    this.#muteUntil = muteUntil;
    if (this.#stopped || !this.#enabled || Date.now() < Math.max(this.#muteUntil, this.#storageRetry)) return;
    if (this.#busy) { this.#pending = true; return; }
    this.#busy = true;
    this.#fleet.track(this.#deliver().catch(() => {
      this.#storageRetry = Date.now() + 60_000;
      console.error('Could not update notification state');
    }).finally(() => this.#finish()));
  }

  #finish(): void {
    this.#busy = false;
    if (this.#pending) { this.#pending = false; this.check(); }
  }

  async #deliver(): Promise<void> {
    while (!this.#stopped && this.#enabled && Date.now() >= this.#muteUntil) {
      const change = this.#changes()[0];
      if (!change) return;
      await this.#attempt(change);
    }
  }

  async #attempt(change: Change, who: string | null = null): Promise<boolean> {
    const ok = await this.#post(change, who);
    if (this.#stopped) return ok;
    const id = key(change.incident);
    if (!ok) {
      const count = Math.min(5, (this.#retryAt.get(id)?.count ?? 0) + 1);
      this.#retryAt.set(id, { count, at: Date.now() + 60_000 * Math.min(15, 2 ** (count - 1)) });
    } else {
      this.#retryAt.delete(id);
      if (change.event === 'opened') {
        this.#open.set(id, change.incident);
        if (change.incident.severity) this.#cooldowns.set(id, Date.now());
      } else this.#open.delete(id);
    }
    this.#save();
    return ok;
  }

  stop(): void { this.#stopped = true; }
}
