import type { DatabaseSync } from 'node:sqlite';

// Append migrations only. Version zero includes both new and pre-0.2 databases.
const steps: ((db: DatabaseSync) => void)[] = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS availability(id INTEGER PRIMARY KEY, node TEXT, start INTEGER, end INTEGER, state TEXT);
      CREATE INDEX IF NOT EXISTS availability_node ON availability(node,end);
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
      CREATE INDEX IF NOT EXISTS request_node ON request (node, t);
      CREATE INDEX IF NOT EXISTS request_expiry ON request(t);
      CREATE INDEX IF NOT EXISTS request_ttft ON request(node, model, ttft)
        WHERE tps > 0 AND outputTokens >= 16 AND ttft >= 0;
      CREATE INDEX IF NOT EXISTS request_speed_time ON request (node, model, tps, t)
        WHERE tps > 0 AND outputTokens >= 16;
      DROP INDEX IF EXISTS request_speed;`);
    db.exec(`CREATE TABLE IF NOT EXISTS incident(id INTEGER PRIMARY KEY AUTOINCREMENT, node TEXT, closed INTEGER, data TEXT);
      CREATE INDEX IF NOT EXISTS incident_closed ON incident(closed);
      CREATE TABLE IF NOT EXISTS incident_log(id INTEGER PRIMARY KEY, incident INTEGER, t INTEGER, who TEXT, text TEXT);
      CREATE INDEX IF NOT EXISTS incident_log_issue ON incident_log(incident,id);`);
    // A meter added after this database was made gets its column now; its past stays empty.
    const columns = (table: string): Set<string> => new Set((db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
    if (!columns('change').has('who')) db.exec('ALTER TABLE change ADD COLUMN who TEXT');
    for (const table of ['sample', 'minute']) {
      const have = columns(table);
      for (const m of ['cpu', 'gpu', 'npu', 'gpuMem', 'ram', 'tps', 'read', 'requests']) if (!have.has(m)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${m} REAL`);
    }
  },
  (db) => {
    db.exec(`CREATE TABLE delivery (
      id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, channel TEXT NOT NULL, type TEXT NOT NULL,
      event TEXT NOT NULL, incident INTEGER, node TEXT, rule TEXT, model TEXT, status INTEGER, attempt INTEGER NOT NULL, who TEXT
    );
    CREATE INDEX delivery_time ON delivery(t);
    CREATE INDEX delivery_channel ON delivery(channel, id);
    CREATE INDEX delivery_episode ON delivery(incident, channel, type, event, id);`);
  },
  (db) => {
    db.exec(`CREATE TABLE probe(
      id INTEGER PRIMARY KEY AUTOINCREMENT, t INTEGER NOT NULL, node TEXT NOT NULL, model TEXT NOT NULL,
      kind TEXT NOT NULL, outcome TEXT NOT NULL, reason TEXT, duration REAL, ttft REAL, tokens INTEGER,
      who TEXT, batch TEXT NOT NULL);
      CREATE INDEX probe_history ON probe(node, kind, model, t);
      CREATE INDEX probe_time ON probe(t);
      CREATE INDEX request_recent ON request(node, model, t DESC, id DESC)
        WHERE tps > 0 AND outputTokens >= 16;`);
  },
  (db) => {
    db.exec(`CREATE TABLE inventory(id INTEGER PRIMARY KEY, node TEXT NOT NULL, t INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX inventory_node ON inventory(node, id DESC);`);
  },
  (db) => {
    db.exec(`CREATE TABLE backend_task(id INTEGER PRIMARY KEY AUTOINCREMENT, node TEXT NOT NULL,
      t INTEGER NOT NULL, ended INTEGER, data TEXT NOT NULL);
      CREATE INDEX backend_history ON backend_task(node, id DESC);
      CREATE INDEX backend_pending ON backend_task(node) WHERE ended IS NULL;`);
  },
  (db) => {
    db.exec(`CREATE TABLE model_operation(id INTEGER PRIMARY KEY, node TEXT NOT NULL, t INTEGER NOT NULL,
      action TEXT NOT NULL, model TEXT NOT NULL, who TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX model_operations ON model_operation(node, id DESC);`);
  },
];

export const schemaVersion = steps.length;

export function version(db: DatabaseSync): number {
  const v = Number(db.prepare('PRAGMA user_version').get()!['user_version']);
  if (v < 0 || v > schemaVersion) throw new Error('Unsupported Lemon Grove database version ' + v);
  return v;
}

export function migrate(db: DatabaseSync): void {
  if (version(db) === schemaVersion) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = version(db); i < steps.length; i++) {
      steps[i]!(db);
      db.exec('PRAGMA user_version = ' + (i + 1));
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
