import type { DatabaseSync } from 'node:sqlite';

export type Status = 'up' | 'down' | 'maintenance';
interface Period { start: number; end: number; status: Status; required: string[]; missing: string[] }
const DAY = 86400000;
export const ranges = [1, 7, 30, 90];

/** One row per continuous state, even with one-second polling. A new collector never
 * bridges a restart. No extrapolation across gaps or past the last observation. */
export class Observations {
  #db: DatabaseSync;
  #node: string;
  #last?: { id: number; t: number; state: string; gap: number };
  constructor(db: DatabaseSync, node: string) { this.#db = db; this.#node = node; }

  record(t: number, status: Status | null, gap: number, required: string[] = [], missing: string[] = []): void {
    const state = JSON.stringify({ status, required, missing });
    const last = this.#last;
    if (last && t >= last.t && t - last.t <= last.gap) {
      this.#db.prepare('UPDATE availability SET end=? WHERE id=?').run(t, last.id);
      if (last.state === state) { last.t = t; last.gap = gap; return; }
    }
    this.#last = undefined;
    if (!status) return;
    const id = Number(this.#db.prepare('INSERT INTO availability(node,start,end,state) VALUES(?,?,?,?)').run(this.#node, t, t, state).lastInsertRowid);
    this.#last = { id, t, state, gap };
  }
}

function counters() { return { up: 0, down: 0, maintenance: 0 }; }
function totals(c: ReturnType<typeof counters>, duration: number) {
  const known = c.up + c.down;
  return { ...c, unknown: Math.max(0, duration - known - c.maintenance), uptime: known ? c.up / known * 100 : null };
}

export function availability(db: DatabaseSync, node: string, since: number, now: number) {
  const overall = counters();
  const models = new Map<string, { up: number; down: number }>();
  const firstDay = Math.floor(since / DAY) * DAY;
  const calendar = Array.from({ length: Math.ceil((now - firstDay) / DAY) }, (_, i) =>
    ({ start: firstDay + i * DAY, ...counters() }));
  let outages = 0, repaired = 0, repairTime = 0;
  let previous: Period | undefined, downSince: number | undefined;
  const query = db.prepare('SELECT start,end,state FROM availability WHERE node=? AND end>=? AND start<? ORDER BY start,id');
  for (const row of query.iterate(node, since, now)) {
    const p: Period = { ...JSON.parse(String(row['state'])), start: Number(row['start']), end: Number(row['end']) };
    const start = Math.max(since, p.start), end = Math.min(now, p.end);
    if (p.end < p.start || (previous && p.start < previous.end)) continue;
    const continuous = previous?.end === p.start;
    if (p.status === 'down' && (!continuous || previous?.status !== 'down')) {
      if (p.start >= since) outages++;
      downSince = continuous && previous?.status === 'up' && p.start >= since ? p.start : undefined;
    }
    if (p.status === 'up' && continuous && previous?.status === 'down' && downSince !== undefined) {
      repaired++;
      repairTime += p.start - downSince;
    }
    previous = p;
    if (end <= start) continue;
    overall[p.status] += end - start;
    for (let t = start; t < end;) {
      const bucket = calendar[Math.floor((t - firstDay) / DAY)]!;
      const next = Math.min(end, bucket.start + DAY);
      bucket[p.status] += next - t;
      t = next;
    }
    if (p.status === 'maintenance') continue;
    for (const model of p.required) {
      const c = models.get(model) ?? { up: 0, down: 0 };
      if (p.status === 'down' || p.missing.includes(model)) c.down += end - start;
      else c.up += end - start;
      models.set(model, c);
    }
  }
  return { node, ...totals(overall, now - since), outages, repaired, mttr: repaired ? repairTime / repaired : null,
    models: [...models].map(([model, c]) => ({ model, ...c, uptime: 100 * c.up / (c.up + c.down) })),
    calendar: calendar.map(({ start, ...c }) => ({ start, ...totals(c, Math.min(now, start + DAY) - Math.max(start, since)) })) };
}
