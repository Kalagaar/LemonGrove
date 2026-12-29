import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CommandRecord, Meters, RequestRecord, Speed } from './types.ts';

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
const METERS = ['cpu', 'gpu', 'npu', 'gpuMem', 'ram', 'tps', 'read', 'requests'] as const satisfies (keyof Meters)[];
const COLS = METERS.join(', ');

/** History on disk: raw meters for two hours, one-minute averages and everything else for `historyDays`. */
export class Store {
  #db: DatabaseSync;
  historyDays = 30;
  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.#db = new DatabaseSync(path, { timeout: 3_000 });
    // It holds passwords' hashes and can hold API keys. The files SQLite puts beside it take the same permissions.
    if (path !== ':memory:') chmodSync(path, 0o600);
    this.#db.exec(`
      PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS sample (node TEXT, t INTEGER, cpu REAL, gpu REAL, npu REAL, gpuMem REAL, ram REAL, tps REAL, PRIMARY KEY (node, t)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS minute (node TEXT, t INTEGER, cpu REAL, gpu REAL, npu REAL, gpuMem REAL, ram REAL, tps REAL, PRIMARY KEY (node, t)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS span (id INTEGER PRIMARY KEY, node TEXT, model TEXT, kind TEXT, start INTEGER, "end" INTEGER);
      CREATE INDEX IF NOT EXISTS span_key ON span (node, model, kind, "end");
      CREATE INDEX IF NOT EXISTS span_end ON span ("end");
      CREATE TABLE IF NOT EXISTS event (id INTEGER PRIMARY KEY, t INTEGER, node TEXT, kind TEXT, model TEXT);
      CREATE INDEX IF NOT EXISTS event_t ON event (t);
      CREATE INDEX IF NOT EXISTS event_node_t ON event (node, t);
      CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS change (id INTEGER PRIMARY KEY, t INTEGER, what TEXT);
      CREATE TABLE IF NOT EXISTS command (id INTEGER PRIMARY KEY, t INTEGER, node TEXT, model TEXT, action TEXT, who TEXT, ended INTEGER, error TEXT);
      CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, user TEXT, created INTEGER, seen INTEGER, address TEXT, agent TEXT) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS request (id INTEGER PRIMARY KEY, t INTEGER, node TEXT, model TEXT, count INTEGER, promptTokens INTEGER, outputTokens INTEGER, tps REAL, ttft REAL);
      CREATE INDEX IF NOT EXISTS request_node ON request (node, t);`);
    // A meter added after this database was made gets its column now; its past stays empty.
    const columns = (table: string): Set<string> => new Set((this.#db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    if (!columns('change').has('who')) this.#db.exec('ALTER TABLE change ADD COLUMN who TEXT');
    for (const table of ['sample', 'minute']) {
      const have = columns(table);
      for (const m of METERS) if (!have.has(m)) this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${m} REAL`);
    }
  }

  /** Reusing an id would attach a removed server's records to its replacement. */
  hasHistory(node: string): boolean {
    return ['sample', 'minute', 'request', 'span', 'command', 'event'].some((table) =>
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

  events(since: number): FleetEvent[] {
    return this.#db.prepare(`SELECT t, node, kind, model FROM event WHERE t >= ? ORDER BY t DESC LIMIT 500`).all(since) as unknown as FleetEvent[];
  }

  countEvents(kind: string, since: number): { node: string; model: string; n: number }[] {
    return this.#db.prepare(`SELECT node, model, count(*) n FROM event WHERE kind = ? AND t >= ? GROUP BY node, model`).all(kind, since) as never;
  }

  addRequest(r: RequestRecord): void {
    this.#db.prepare(`INSERT INTO request (t, node, model, count, promptTokens, outputTokens, tps, ttft) VALUES (?,?,?,?,?,?,?,?)`).run(r.t, r.node, r.model, r.count, r.promptTokens, r.outputTokens, r.tps, r.ttft);
  }

  requests(node: string, limit: number): RequestRecord[] {
    return this.#db.prepare(`SELECT t, node, model, count, promptTokens, outputTokens, tps, ttft FROM request WHERE node = ? ORDER BY t DESC, id DESC LIMIT ?`).all(node, limit) as unknown as RequestRecord[];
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

  commands(node: string, limit: number): CommandRecord[] {
    return this.#db.prepare('SELECT t, node, model, action, who, ended, error FROM command WHERE node = ? ORDER BY id DESC LIMIT ?').all(node, limit) as unknown as CommandRecord[];
  }

  #together(work: () => void): void {
    this.#db.exec('BEGIN');
    try { work(); this.#db.exec('COMMIT'); } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
  }

  speeds(): Speed[] {
    const rows = this.#db.prepare(`SELECT node, model, tps FROM request WHERE tps > 0 AND outputTokens >= ? ORDER BY node, model, tps`).all(MIN_TOKENS_FOR_SPEED) as unknown as { node: string; model: string; tps: number }[];
    const groups = Map.groupBy(rows, (r) => JSON.stringify([r.node, r.model]));
    return [...groups.values()].map((g) => {
      const mid = g.length >> 1;
      return { node: g[0]!.node, model: g[0]!.model, typical: g.length % 2 ? g[mid]!.tps : (g[mid - 1]!.tps + g[mid]!.tps) / 2, best: g.at(-1)!.tps, answers: g.length };
    });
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
      this.#db.prepare('DELETE FROM command WHERE t < ?').run(end);
      this.#db.prepare('DELETE FROM request WHERE t < ?').run(end);
    });
  }

  close(): void { this.#db.close(); }
}
