import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { migrate, version, schemaVersion } from './migrations.ts';
import { DeliveryLog } from './deliveries.ts';
import { ProbeLog, compare } from './performance.ts';
import { BackendLog } from './backend-log.ts';
import { IncidentCenter } from './incidents.ts';
import { availability, Observations } from './availability.ts';
import type { CommandRecord, Inventory, Meters, RequestRecord, Speed } from './types.ts';

export type SpanKind = 'loaded' | 'busy';
export interface Span { node: string; model: string; kind: SpanKind; start: number; end: number }
export interface FleetEvent { t: number; node: string; kind: string; model: string | null }
export interface Session { id: string; user: string; created: number; seen: number; address: string; agent: string }
export type MeterRow = Meters & { t: number };

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const ranges = {
  '1h': { duration: HOUR, step: 10_000 },
  '24h': { duration: DAY, step: 120_000 },
  '7d': { duration: 7 * DAY, step: 15 * 60_000 },
  '30d': { duration: 30 * DAY, step: HOUR },
};
/** Over two or three tokens a speed means nothing: shorter answers do not count for it. */
const MIN_TOKENS_FOR_SPEED = 16;
const pair = (node: string, model: string): string => JSON.stringify([node, model]);
const METERS = ['cpu', 'gpu', 'npu', 'gpuMem', 'ram', 'tps', 'read', 'requests'] as const satisfies (keyof Meters)[];
const COLS = METERS.join(', ');

/** History on disk: raw meters for two hours, one-minute averages and everything else for `historyDays`. */
export class Store {
  readonly deliveries: DeliveryLog;
  readonly probes: ProbeLog;
  readonly backends: BackendLog;
  readonly incidents: IncidentCenter;
  observe(node: string) { return new Observations(this.#db, node); }
  availability(node: string, since: number, now: number) { return availability(this.#db, node, since, now); }
  readonly path: string;
  #db: DatabaseSync;
  #speeds = new Map<string, Speed>();
  #dirty: Map<string, { node: string; model: string }> | undefined;
  historyDays = 30;
  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path, { timeout: 3_000 });
    // It holds passwords' hashes and can hold API keys. The files SQLite puts beside it take the same permissions.
    if (path !== ':memory:') chmodSync(path, 0o600);
    try {
      migrate(this.#db);
      this.#db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
      this.incidents = new IncidentCenter(this.#db);
      this.deliveries = new DeliveryLog(this.#db);
      this.probes = new ProbeLog(this.#db);
      this.backends = new BackendLog(this.#db);
    } catch (e) { this.#db.close(); throw e; }
  }

  ready(): boolean {
    try {
      return version(this.#db) === schemaVersion && !!this.#db.prepare('SELECT EXISTS(SELECT 1 FROM setting)').get();
    } catch { return false; }
  }

  /** Reusing an id would attach a removed server's records to its replacement. */
  hasHistory(node: string): boolean {
    return ['sample', 'minute', 'request', 'span', 'command', 'event', 'availability', 'incident', 'probe', 'inventory', 'backend_task', 'model_operation'].some((table) =>
      this.#db.prepare(`SELECT 1 FROM ${table} WHERE node = ? LIMIT 1`).get(node) !== undefined);
  }

  addMeters(node: string, t: number, m: Meters): void {
    this.#db.prepare(`INSERT OR REPLACE INTO sample (node, t, ${COLS}) VALUES (?,?${',?'.repeat(METERS.length)})`).run(node, t, ...METERS.map((k) => m[k]));
  }

  meters(node: string, since: number): MeterRow[] {
    return this.#db.prepare(`SELECT t, ${COLS} FROM sample WHERE node = ? AND t >= ? ORDER BY t`).all(node, since) as unknown as MeterRow[];
  }

  minutes(node: string, since: number): MeterRow[] {
    return this.#db.prepare(`SELECT t, ${COLS} FROM minute WHERE node = ? AND t >= ? ORDER BY t`).all(node, since) as unknown as MeterRow[];
  }

  /** Bound the number of points before crossing the SQLite boundary. Missing values stay null. */
  trends(node: string, range: keyof typeof ranges, now: number) {
    const { duration, step } = ranges[range];
    const since = now - Math.min(duration, this.historyDays * DAY);
    const avg = METERS.map((m) => `avg(${m}) AS ${m}`).join(', ');
    // For longer views, append the minutes that compact() has not processed yet.
    const source = range === '1h'
      ? 'SELECT * FROM sample WHERE node = $node AND t BETWEEN $since AND $now'
      : `SELECT t, ${COLS} FROM minute WHERE node = $node AND t BETWEEN $since AND $now
         UNION ALL
         SELECT t / 60000 * 60000 AS minuteStart, ${avg} FROM sample
         WHERE node = $node AND t BETWEEN $since AND $now
           AND t >= coalesce((SELECT max(t) + 60000 FROM minute WHERE node = $node AND t <= $now), $since)
         GROUP BY minuteStart`;
    const rows = this.#db.prepare(`SELECT CAST(t / $step AS INTEGER) * $step AS bucket, ${avg}
      FROM (${source}) GROUP BY bucket ORDER BY bucket`).all({ $step: step, $node: node, $since: since, $now: now }) as unknown as (Meters & { bucket: number })[];
    const points = rows.map(({ bucket, ...values }) => ({ t: Math.max(since, bucket), ...values }));
    const events = this.#db.prepare('SELECT t, kind, model FROM event WHERE node = ? AND t BETWEEN ? AND ? ORDER BY t DESC, id DESC LIMIT 101')
      .all(node, since, now);
    return { node, since, now, step, points, events: events.slice(0, 100), moreEvents: events.length > 100 };
  }

  /** Extends the model's last span to `t`, or opens one from `from` when more than `gap` ms went by without it. */
  touchSpan(node: string, model: string, kind: SpanKind, from: number, t: number, gap: number): void {
    const last = this.#db.prepare(`SELECT id, "end" FROM span WHERE node = ? AND model = ? AND kind = ? ORDER BY "end" DESC LIMIT 1`).get(node, model, kind) as { id: number; end: number } | undefined;
    if (last && from - last.end <= gap) this.#db.prepare(`UPDATE span SET "end" = ? WHERE id = ?`).run(t, last.id);
    else this.#db.prepare(`INSERT INTO span (node, model, kind, start, "end") VALUES (?,?,?,?,?)`).run(node, model, kind, from, t);
  }

  spans(since: number): Span[] {
    return this.#db.prepare(`SELECT node, model, kind, start, "end" FROM span WHERE "end" >= ? ORDER BY node, model, start`).all(since) as unknown as Span[];
  }

  addEvent(t: number, node: string, kind: string, model: string | null = null): void {
    this.#db.prepare(`INSERT INTO event (t, node, kind, model) VALUES (?,?,?,?)`).run(t, node, kind, model);
  }

  /** Remember the planned end so a restart neither repeats a start nor loses an expiry. */
  recordMaintenance(node: string, now: number, until: number | null): void {
    const key = 'maintenance:' + node;
    const previous = this.setting<number>(key);
    if (previous === until) return;
    this.#together(() => {
      if (previous && (!until || previous < now)) this.addEvent(Math.min(previous, now), node, 'maintenance-end');
      if (until && (!previous || previous < now)) this.addEvent(now, node, 'maintenance-start');
      if (until) this.#db.prepare('INSERT OR REPLACE INTO setting VALUES (?,?)').run(key, JSON.stringify(until));
      else this.#db.prepare('DELETE FROM setting WHERE key = ?').run(key);
    });
  }

  events(since: number): FleetEvent[] {
    return this.#db.prepare(`SELECT t, node, kind, model FROM event WHERE t >= ? ORDER BY t DESC LIMIT 500`).all(since) as unknown as FleetEvent[];
  }

  countEvents(kind: string, since: number): { node: string; model: string; n: number }[] {
    return this.#db.prepare(`SELECT node, model, count(*) n FROM event WHERE kind = ? AND t >= ? GROUP BY node, model`).all(kind, since) as never;
  }

  addRequest(r: RequestRecord): void {
    this.#db.prepare(`INSERT INTO request (t, node, model, count, promptTokens, outputTokens, tps, ttft) VALUES (?,?,?,?,?,?,?,?)`).run(r.t, r.node, r.model, r.count, r.promptTokens, r.outputTokens, r.tps, r.ttft);
    if ((r.tps ?? 0) > 0 && (r.outputTokens ?? 0) >= MIN_TOKENS_FOR_SPEED) {
      this.#dirty?.set(pair(r.node, r.model), { node: r.node, model: r.model });
    }
  }

  requests(node: string, limit: number): RequestRecord[] {
    return this.#db.prepare(`SELECT t, node, model, count, promptTokens, outputTokens, tps, ttft FROM request WHERE node = ? ORDER BY t DESC, id DESC LIMIT ?`).all(node, limit) as unknown as RequestRecord[];
  }

  recordInventory(node: string, t: number, data: Inventory): void {
    const last = this.inventory(node, 1)[0]?.data;
    // On a pooled filesystem such as ZFS the total moves with every write elsewhere in the pool. That is not new hardware.
    const steady = last?.diskTotal && data.diskTotal && Math.abs(data.diskTotal - last.diskTotal) <= last.diskTotal * 0.05;
    const encoded = JSON.stringify(steady ? { ...data, diskTotal: last.diskTotal } : data);
    if (JSON.stringify(last) !== encoded) this.#db.prepare('INSERT INTO inventory(node,t,data) VALUES(?,?,?)').run(node, t, encoded);
  }

  inventory(node: string, limit = 10) {
    return this.#db.prepare('SELECT t,data FROM inventory WHERE node=? ORDER BY id DESC LIMIT ?').all(node, limit)
      .map((r) => ({ t: Number(r['t']), data: JSON.parse(String(r['data'])) as Inventory }));
  }

  modelOperation(node: string, action: string, model: string, who: string, data: object) {
    this.#db.prepare('INSERT INTO model_operation(node,t,action,model,who,data) VALUES(?,?,?,?,?,?)')
      .run(node, Date.now(), action, model, who, JSON.stringify(data));
  }

  modelOperations(node: string) {
    return this.#db.prepare('SELECT * FROM model_operation WHERE node=? ORDER BY id DESC LIMIT 500').all(node)
      .map(row => ({ t: Number(row['t']), model: String(row['model']), action: String(row['action']),
        who: String(row['who']), data: JSON.parse(String(row['data'])) as Record<string, unknown> }));
  }

  setting<T>(key: string): T | null {
    const row = this.#db.prepare('SELECT value FROM setting WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? JSON.parse(row.value) as T : null;
  }

  saveSettings(values: Record<string, unknown>, t: number, what: string[], who: string | null = null): void {
    this.#together(() => {
      for (const [k, v] of Object.entries(values)) this.#db.prepare('INSERT OR REPLACE INTO setting VALUES (?,?)').run(k, JSON.stringify(v));
      for (const w of what) this.#db.prepare('INSERT INTO change (t, what, who) VALUES (?,?,?)').run(t, w, who);
    });
  }

  changes(limit: number): { t: number; what: string; who: string | null }[] {
    return this.#db.prepare('SELECT t, what, who FROM change ORDER BY id DESC LIMIT ?').all(limit) as never;
  }

  session(id: string): Session | undefined {
    return this.#db.prepare('SELECT * FROM session WHERE id = ?').get(id) as Session | undefined;
  }

  sessions(since: number): Session[] {
    return this.#db.prepare('SELECT * FROM session WHERE created >= ? ORDER BY seen DESC').all(since) as unknown as Session[];
  }

  addSession(s: Session, expired: number): void {
    this.#db.prepare('DELETE FROM session WHERE created < ?').run(expired);
    this.#db.prepare('INSERT INTO session (id, user, created, seen, address, agent) VALUES (?,?,?,?,?,?)').run(s.id, s.user, s.created, s.seen, s.address, s.agent);
  }

  touchSession(id: string, t: number): void { this.#db.prepare('UPDATE session SET seen = ? WHERE id = ?').run(t, id); }

  endSessions(user: string, which: { only?: string; except?: string } = {}): void {
    this.#db.prepare('DELETE FROM session WHERE user = ? AND id = coalesce(?, id) AND id IS NOT ?').run(user, which.only ?? null, which.except ?? null);
  }

  startCommand(c: Omit<CommandRecord, 'ended' | 'error'>): number {
    return Number(this.#db.prepare('INSERT INTO command (t, node, model, action, who) VALUES (?,?,?,?,?)').run(c.t, c.node, c.model, c.action, c.who).lastInsertRowid);
  }

  endCommand(id: number, ended: number, error: string | null): void { this.#db.prepare('UPDATE command SET ended = ?, error = ? WHERE id = ?').run(ended, error, id); }

  /** At the start: nobody waits any more for the answers to the commands of the previous run. */
  interruptCommands(t: number): void { this.#db.prepare(`UPDATE command SET ended = ?, error = 'The console stopped before the answer' WHERE ended IS NULL`).run(t); }

  recentAttempts(node: string, model: string, who: string, since: number): number[] {
    return this.#db.prepare('SELECT t FROM command WHERE node = ? AND model = ? AND who = ? AND t > ? ORDER BY t DESC LIMIT 5')
      .all(node, model, who, since).map((r) => Number(r['t']));
  }

  commands(node: string, limit: number): CommandRecord[] {
    return this.#db.prepare('SELECT t, node, model, action, who, ended, error FROM command WHERE node = ? ORDER BY id DESC LIMIT ?').all(node, limit) as unknown as CommandRecord[];
  }

  #together(work: () => void): void {
    this.#db.exec('BEGIN');
    try { work(); this.#db.exec('COMMIT'); } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }

  performance(node: string, model: string) {
    const rows = this.#db.prepare(`SELECT tps, ttft FROM request INDEXED BY request_recent
      WHERE node=? AND model=? AND tps>0 AND outputTokens>=16 ORDER BY t DESC,id DESC LIMIT 25`)
      .all(node, model) as { tps: number; ttft: number | null }[];
    return { speed: compare(rows.map((r) => r.tps)), latency: compare(rows.map((r) => r.ttft)) };
  }

  speeds(): Speed[] {
    // All dashboards share the same summaries. Revisit only pairs with new measurements.
    const filter = `tps > 0 AND outputTokens >= ${MIN_TOKENS_FOR_SPEED}`;
    if (!this.#dirty) {
      const pairs = this.#db.prepare(`SELECT DISTINCT node, model FROM request WHERE ${filter} ORDER BY node, model`).all() as { node: string; model: string }[];
      this.#dirty = new Map(pairs.map((p) => [pair(p.node, p.model), p]));
      this.#speeds.clear();
    }
    if (this.#dirty.size) {
      // Fetch only the selected ranks from the partial indexes, counting from the nearer end.
      const where = `WHERE node = ? AND model = ? AND ${filter}`;
      const base = 'FROM request ' + where;
      const summary = this.#db.prepare(`SELECT count(*) n, max(tps) best, max(t) last ${base}`);
      // The planner can pick the rate index here and look up every row just to check ttft.
      const timed = this.#db.prepare(`SELECT count(*) n FROM request INDEXED BY request_ttft ${where} AND ttft >= 0`);
      const ranks = (column: 'tps' | 'ttft') => {
        const index = column === 'ttft' ? 'request_ttft' : 'request_speed_time';
        const query = this.#db.prepare(`SELECT avg(v) value FROM (SELECT ${column} v FROM request INDEXED BY ${index} ${where}
          ${column === 'ttft' ? 'AND ttft >= 0' : ''} ORDER BY ${column} DESC LIMIT ? OFFSET ?)`);
        return (node: string, model: string, count: number, percentile?: number) =>
          Number(query.get(node, model, percentile ? 1 : 2 - count % 2,
            percentile ? count - Math.ceil(count * percentile / 100) : Math.floor((count - 1) / 2))!['value']);
      };
      const rate = ranks('tps'), latency = ranks('ttft');
      for (const [id, { node, model }] of this.#dirty) {
        const result = summary.get(node, model)!;
        const answers = Number(result['n']);
        if (!answers) { this.#speeds.delete(id); continue; }
        const ttftAnswers = Number(timed.get(node, model)!['n']);
        this.#speeds.set(id, { node, model, typical: rate(node, model, answers), best: Number(result['best']),
          tpsP95: rate(node, model, answers, 95), tpsP99: rate(node, model, answers, 99),
          ttftP95: ttftAnswers ? latency(node, model, ttftAnswers, 95) : null,
          ttftP99: ttftAnswers ? latency(node, model, ttftAnswers, 99) : null, trend: this.performance(node, model),
          answers, ttft: ttftAnswers ? latency(node, model, ttftAnswers) : null, ttftAnswers, last: Number(result['last']) });
      }
      this.#dirty.clear();
    }
    return [...this.#speeds.values()];
  }

  /** Averages finished minutes, then drops what is past its keeping time. */
  compact(now: number): void {
    const minute = Math.floor(now / 60_000) * 60_000;
    const end = now - this.historyDays * DAY;
    this.#together(() => {
      // A poll can start in one minute and finish in the next. Rebuild recent
      // buckets only, never a partial bucket at the raw retention boundary.
      this.#db.prepare('DELETE FROM minute WHERE t >= ? AND t < ?').run(minute - 120_000, minute);
      this.#db.prepare(`INSERT OR IGNORE INTO minute (node, t, ${COLS}) SELECT node, t / 60000 * 60000 AS m, ${METERS.map((k) => `avg(${k})`).join(', ')} FROM sample WHERE t < ? GROUP BY node, m`).run(minute);
      this.#db.prepare('DELETE FROM sample WHERE t < ?').run(now - 2 * HOUR);
      this.#db.prepare('DELETE FROM minute WHERE t < ?').run(end);
      this.#db.prepare('DELETE FROM span WHERE "end" < ?').run(end);
      this.#db.prepare('DELETE FROM event WHERE t < ?').run(end);
      this.#db.prepare('DELETE FROM delivery WHERE t < ?').run(end);
      this.#db.prepare('DELETE FROM model_operation WHERE t < ?').run(end);
      this.#db.prepare('DELETE FROM probe WHERE t < ?').run(end);
      this.#db.prepare('DELETE FROM backend_task WHERE ended < ?').run(end);
      this.#db.prepare(`DELETE FROM inventory WHERE t < ? AND id NOT IN
        (SELECT max(id) FROM inventory WHERE node IN
          (SELECT json_extract(value,'$.id') FROM json_each((SELECT value FROM setting WHERE key='servers'))) GROUP BY node)`).run(end);
      this.#db.prepare('DELETE FROM availability WHERE end < ?').run(end);
      this.#db.prepare('DELETE FROM incident_log WHERE incident IN (SELECT id FROM incident WHERE closed < ?)').run(end);
      this.#db.prepare('DELETE FROM incident WHERE closed < ?').run(end);
      this.#db.prepare('DELETE FROM command WHERE t < ?').run(end);
      if (this.#dirty) for (const row of this.#db.prepare('SELECT DISTINCT node, model FROM request WHERE t < ?').iterate(end)) {
        const node = String(row['node']), model = String(row['model']);
        this.#dirty.set(pair(node, model), { node, model });
      }
      this.#db.prepare('DELETE FROM request WHERE t < ?').run(end);
    });
  }

  close(): void { this.#db.close(); }
}
