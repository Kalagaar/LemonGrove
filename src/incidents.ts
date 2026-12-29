import type { DatabaseSync } from 'node:sqlite';
import type { Fleet } from './collector.ts';
import type { Warning } from './alerts.ts';

export interface Incident extends Warning { node: string; name: string; opened: number; id?: number }
export const key = (n: Incident): string => JSON.stringify([n.node, n.rule, n.model]);
export const level = (n: Incident) => n.severity ?? (n.rule === 'offline' ? 'critical' : 'warning');
interface Entry extends Incident {
  id: number;
  status: 'open' | 'acknowledged' | 'resolved' | 'retired';
  assignee: string | null;
  closed: number | null;
}
interface Log { t: number; who: string | null; text: string }

export function condition(fleet: Fleet, incident: Incident, t: number): 'retired' | 'resolved' | 'unknown' {
  const node = fleet.nodes.find((n) => n.state.id === incident.node);
  if (!node?.tracks(incident)) return 'retired';
  if (node.maintenance(t).until !== null || !node.observed || (!node.state.online && incident.rule !== 'offline')) return 'unknown';
  if (incident.rule === 'disk' && (node.state.specs?.diskFree == null || !node.state.specs.diskTotal)) return 'unknown';
  if (incident.rule === 'outdated' && (!node.state.version || fleet.nodes.some((n) => !n.state.version))) return 'unknown';
  return node.canResolve(incident) ? 'resolved' : 'unknown';
}

/** The incident log exists independently of webhooks. Only confirmed recovery closes a fault. */
export class IncidentCenter {
  #db: DatabaseSync;
  #open = new Map<string, Entry>();
  current = new Map<string, Entry>();
  constructor(db: DatabaseSync) {
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS incident(id INTEGER PRIMARY KEY AUTOINCREMENT, node TEXT, closed INTEGER, data TEXT);
      CREATE INDEX IF NOT EXISTS incident_closed ON incident(closed);
      CREATE TABLE IF NOT EXISTS incident_log(id INTEGER PRIMARY KEY, incident INTEGER, t INTEGER, who TEXT, text TEXT);
      CREATE INDEX IF NOT EXISTS incident_log_issue ON incident_log(incident,id);`);
    for (const row of db.prepare('SELECT data FROM incident WHERE closed IS NULL').all()) {
      const entry: Entry = JSON.parse(String(row['data']));
      this.#open.set(key(entry), entry);
    }
  }

  #save(item: Entry, t: number, who: string | null, text: string): void {
    this.#db.exec('BEGIN');
    try {
      if (!item.id) item.id = Number(this.#db.prepare('INSERT INTO incident(node) VALUES(?)').run(item.node).lastInsertRowid);
      this.#db.prepare('UPDATE incident SET closed=?, data=? WHERE id=?').run(item.closed, JSON.stringify(item), item.id);
      this.#db.prepare('INSERT INTO incident_log(incident,t,who,text) VALUES(?,?,?,?)').run(item.id, t, who, text);
      this.#db.exec('COMMIT');
    } catch (e) { this.#db.exec('ROLLBACK'); throw e; }
    const k = key(item);
    if (item.closed === null) {
      this.#open.set(k, item);
      if (this.current.has(k)) this.current.set(k, item);
    } else this.#open.delete(k);
  }

  sync(fleet: Fleet): void {
    const { t, nodes } = fleet.snapshot();
    const active = new Map<string, Entry>();
    for (const n of nodes) for (const warning of n.warnings) {
      const item: Entry = { ...warning, node: n.id, name: n.name, opened: t, id: 0, closed: null, status: 'open', assignee: null };
      const k = key(item);
      let old = this.#open.get(k);
      if (!old) this.#save(item, t, null, 'Opened');
      else if (level(old) !== level(item) || old.name !== item.name) {
        old = { ...old, ...warning, name: item.name, severity: level(item) };
        this.#save(old, t, null, 'Updated · ' + old.name + ' · ' + level(old));
      }
      active.set(k, old ?? item);
    }
    for (const [k, item] of this.#open) if (!active.has(k)) {
      const status = condition(fleet, item, t);
      if (status !== 'unknown') this.#save({ ...item, closed: t, status }, t, null,
        status === 'resolved' ? 'Recovery confirmed' : 'Server or rule removed');
    }
    this.current = active;
  }

  list(admin: boolean, node: string, status: string, before: number) {
    if (!['active', 'open', 'acknowledged', 'closed', 'all'].includes(status)) throw new Error('Invalid status');
    const where = status === 'active' ? 'closed IS NULL' : status === 'closed' ? 'closed IS NOT NULL' :
      status === 'all' ? '1' : `json_extract(data, '$.status') = '${status}'`;
    const rows = this.#db.prepare(`SELECT data FROM incident WHERE ${where} AND (?='' OR node=?) AND id<? ORDER BY id DESC LIMIT 51`)
      .all(node, node, before);
    const items = rows.slice(0, 50).map((r) => {
      const item: Entry = JSON.parse(String(r['data']));
      return { ...item, severity: level(item), assignee: admin ? item.assignee : undefined };
    });
    return { items, more: rows.length > 50, active: this.#open.size,
      unacknowledged: [...this.#open.values()].filter((item) => item.status === 'open').length };
  }

  history(id: number, before = Number.MAX_SAFE_INTEGER) {
    return this.#db.prepare('SELECT id,t,who,text FROM incident_log WHERE incident=? AND id<? ORDER BY id DESC LIMIT 100')
      .all(id, before) as unknown as (Log & { id: number })[];
  }

  update(input: Record<string, unknown>, who: string, admins: string[]) {
    const row = [...this.#open.values()].find((item) => item.id === input['id']);
    if (!row) throw new Error('Incident is no longer active');
    const item = { ...row };
    let text: string;
    if (input['action'] === 'acknowledge' && item.status === 'open') {
      item.status = 'acknowledged';
      item.assignee ??= who;
      text = 'Acknowledged';
    } else if (input['action'] === 'assign') {
      const name = input['assignee'];
      if (name !== null && (typeof name !== 'string' || !admins.includes(name))) throw new Error('Choose an administrator');
      item.assignee = name;
      text = name ? 'Assigned to ' + name : 'Unassigned';
    } else if (input['action'] === 'comment') {
      const note = input['text'];
      if (typeof note !== 'string' || !note.trim() || note.length > 1000) throw new Error('Write a note of 1–1000 characters');
      text = 'Note · ' + note.trim();
    } else throw new Error('Invalid action for this incident');
    this.#save(item, Date.now(), who, text);
    return { status: item.status, assignee: item.assignee };
  }
}
