import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrate, schemaVersion, version } from '../src/migrations.ts';

test('version zero upgrades with history, users and legacy audit entries intact, then reopens unchanged', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE change(id INTEGER PRIMARY KEY, t INTEGER, what TEXT);
    INSERT INTO change(t,what) VALUES (10,'legacy');
    CREATE TABLE setting(key TEXT PRIMARY KEY,value TEXT);
    INSERT INTO setting VALUES ('users','[]');`);
  migrate(db);
  assert.equal(version(db), schemaVersion);
  db.exec("INSERT INTO delivery(t,channel,type,event,attempt) VALUES (10,'ops','slack','test',1)");
  migrate(db);
  assert.equal(db.prepare('SELECT count(*) AS n FROM delivery').get()!['n'], 1);
  assert.equal(db.prepare('SELECT value FROM setting').get()!['value'], '[]');
  assert.deepEqual({ ...db.prepare('SELECT what, who FROM change').get() }, { what: 'legacy', who: null });
});

test('a migration conflict rolls back the entire upgrade and keeps user_version unchanged', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE delivery(legacy TEXT);');
  assert.throws(() => migrate(db), /already exists/);
  assert.equal(version(db), 0);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='sample'").get(), undefined);
  assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name='delivery'").get());
});

test('only pending migrations run and unknown future versions are refused', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrate(db);
  db.exec('DROP TABLE model_operation; DROP TABLE backend_task; DROP TABLE inventory; DROP TABLE probe; DROP INDEX request_recent; DROP TABLE delivery; PRAGMA user_version=1');
  migrate(db);
  assert.equal(version(db), schemaVersion);
  assert.ok(db.prepare("SELECT name FROM sqlite_schema WHERE name='delivery'").get());
  db.exec('PRAGMA user_version=999');
  assert.throws(() => migrate(db), /Unsupported/);
  assert.equal(db.prepare('PRAGMA user_version').get()!['user_version'], 999);
});

test('0.4 database gains backend history without changing inventory', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrate(db);
  db.exec(`DROP TABLE model_operation; DROP TABLE backend_task; PRAGMA user_version=4;
    INSERT INTO inventory(node,t,data) VALUES('alpha',42,'{}');`);
  migrate(db);
  assert.equal(version(db), schemaVersion);
  assert.equal(db.prepare('SELECT t FROM inventory').get()!['t'], 42);
  assert.equal(db.prepare('SELECT count(*) n FROM backend_task').get()!['n'], 0);
});

test('0.3 database gains inventory while retaining probe history', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrate(db);
  db.exec(`DROP TABLE model_operation; DROP TABLE backend_task; DROP TABLE inventory; PRAGMA user_version=3;
    INSERT INTO probe(t,node,model,kind,outcome,batch) VALUES(10,'alpha','chat','benchmark','passed','b');`);
  migrate(db);
  assert.equal(version(db), schemaVersion);
  assert.equal(db.prepare('SELECT outcome FROM probe').get()!['outcome'], 'passed');
  assert.equal(db.prepare('SELECT count(*) n FROM inventory').get()!['n'], 0);
});

test('0.2 database adds probe history without resetting deliveries, alerts or request metrics', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrate(db);
  db.exec(`DROP TABLE model_operation; DROP TABLE backend_task; DROP TABLE inventory; DROP TABLE probe; DROP INDEX request_recent; PRAGMA user_version=2;
    INSERT INTO delivery(t,channel,type,event,status,attempt) VALUES(10,'ops','slack','test',204,1);
    INSERT INTO request(t,node,model,tps,outputTokens) VALUES(1,'alpha','chat',42,64);
    INSERT INTO setting(key,value) VALUES ('notify','true');`);
  migrate(db);
  assert.equal(version(db), schemaVersion);
  assert.equal(db.prepare('SELECT status FROM delivery').get()!['status'], 204);
  assert.equal(db.prepare('SELECT value FROM setting').get()!['value'], 'true');
  assert.equal(db.prepare('SELECT tps FROM request INDEXED BY request_recent WHERE tps>0 AND outputTokens>=16').get()!['tps'], 42);
  assert.equal(db.prepare('SELECT count(*) n FROM probe').get()!['n'], 0);
  assert.equal(db.prepare('PRAGMA integrity_check').get()!['integrity_check'], 'ok');
});

test('schema 6 keeps existing backend tasks and starts with an empty model audit', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  migrate(db);
  db.exec("DROP TABLE model_operation; PRAGMA user_version=5; INSERT INTO backend_task(node,t,data) VALUES('alpha',1,'{}')");
  migrate(db);
  assert.equal(version(db), 6);
  assert.equal(db.prepare('SELECT count(*) n FROM backend_task').get()!['n'], 1);
  assert.equal(db.prepare('SELECT count(*) n FROM model_operation').get()!['n'], 0);
});
