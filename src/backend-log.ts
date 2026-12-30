import type { DatabaseSync } from 'node:sqlite';
import type { Measurement } from './performance.ts';

export interface BackendTask {
  id: number;
  t: number;
  ended: number | null;
  node: string;
  who: string;
  batch: string;
  action: 'install' | 'update' | 'uninstall' | 'compare';
  recipe: string;
  backend: string;
  version: string | null;
  after?: string | null;
  status: 'starting' | 'downloading' | 'paused' | 'cancelled' | 'failed' | 'completed' | 'testing' | 'interrupted' | 'manual';
  detail?: string;
  job?: string;
  percent?: number;
  received?: number;
  total?: number;
  control?: string;
  model?: string;
  results?: (Measurement & { backend: string; version: string | null })[];
}

/** Keep progress and the final outcome in one row. No URLs, access tokens or raw responses. */
export class BackendLog {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; }

  begin(input: Omit<BackendTask, 'id' | 't' | 'ended' | 'status'>): BackendTask {
    const t = Date.now();
    const data = { ...input, status: 'starting' as const };
    const row = this.#db.prepare('INSERT INTO backend_task(node,t,data) VALUES(?,?,?)').run(input.node, t, JSON.stringify(data));
    return { ...data, id: Number(row.lastInsertRowid), t, ended: null };
  }

  save(task: BackendTask) {
    const { id, t, node, ended, ...data } = task;
    this.#db.prepare('UPDATE backend_task SET ended=?, data=? WHERE id=?').run(ended, JSON.stringify(data), id);
  }

  list(node = '', active = false): BackendTask[] {
    const query = active ? 'WHERE ended IS NULL' : "WHERE (?='' OR node=?) ORDER BY id DESC LIMIT 100";
    return this.#db.prepare('SELECT * FROM backend_task ' + query).all(...(active ? [] : [node, node]))
      .map((r) => ({ ...JSON.parse(String(r['data'])), id: r['id'], node: r['node'], t: r['t'], ended: r['ended'] }));
  }
}
