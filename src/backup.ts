import { backup, DatabaseSync } from 'node:sqlite';
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { labels, parseRequiredModels, serverUrl, type ServerConfig } from './config.ts';
import { parsePolicy } from './policy.ts';
import { migrate, version } from './migrations.ts';

function verify(db: DatabaseSync): ServerConfig[] {
  db.exec('PRAGMA trusted_schema = OFF');
  const schema = version(db);
  const check = db.prepare('PRAGMA integrity_check').all();
  if (check.length !== 1 || check[0]!['integrity_check'] !== 'ok') throw new Error('Database integrity check failed');
  const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map((r) => r['name']));
  const required = ['setting', 'change', 'session', 'sample', 'minute', 'request', 'command', 'event', 'span'];
  if (schema >= 1) required.push('availability', 'incident', 'incident_log');
  if (schema >= 2) required.push('delivery');
  if (schema >= 3) required.push('probe');
  if (schema >= 4) required.push('inventory');
  if (schema >= 5) required.push('backend_task');
  if (schema >= 6) required.push('model_operation');
  for (const name of required) {
    if (!tables.has(name)) throw new Error('Not a Lemon Grove database');
  }
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get()) throw new Error('Unexpected database objects');
  const settings = new Map(db.prepare('SELECT key,value FROM setting').all().map((r) => [r['key'], JSON.parse(String(r['value']))]));
  const servers = settings.get('servers');
  if (!Array.isArray(servers)) throw new Error('Missing server list');
  const ids = new Set<string>();
  for (const s of servers as ServerConfig[]) {
    if (typeof s.id !== 'string' || !/^[a-z0-9-]+$/.test(s.id) || ids.has(s.id) || typeof s.name !== 'string' ||
      typeof s.url !== 'string' || !Array.isArray(s.alerts)) throw new Error('Invalid server list');
    ids.add(s.id);
    serverUrl(s.url);
    labels(s.group, s.tags);
    if (s.policy) parsePolicy(s.policy);
    if (s.requiredModels) parseRequiredModels(s.requiredModels);
  }
  const users = settings.get('users');
  if (users !== undefined && (!Array.isArray(users) || !users.some((u) => u.role === 'admin'))) throw new Error('Invalid user list');
  return servers;
}

/** Stage on the destination volume. A hard link publishes a complete file exclusively, never replacing an existing database. */
export async function copyDatabase(action: 'backup' | 'restore', source: string, destination: string): Promise<void> {
  const target = resolve(destination);
  const taken = () => ['', '-wal', '-shm', '-journal'].some((suffix) => existsSync(target + suffix));
  if (taken()) throw new Error('Choose a new file without SQLite sidecars');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(dirname(target), '.grove-'));
  const temp = join(dir, 'snapshot.db');
  try {
    writeFileSync(temp, '', { mode: 0o600, flag: 'wx' });
    const from = new DatabaseSync(resolve(source), { readOnly: true, timeout: 5000 });
    try { await backup(from, temp); } finally { from.close(); }
    const db = new DatabaseSync(temp);
    try {
      const servers = verify(db);
      if (action === 'restore') migrate(db);
      db.exec('PRAGMA journal_mode=DELETE; PRAGMA secure_delete=ON; BEGIN; DELETE FROM session;');
      // Onboarding progress belongs to the current console, not a future restored installation.
      db.exec("DELETE FROM setting WHERE key IN ('setupDrafts','nasSetupDrafts')");
      if (action === 'restore') {
        db.prepare("INSERT OR REPLACE INTO setting VALUES ('restoreReview', ?)").run(JSON.stringify(Date.now()));
        db.exec("DELETE FROM setting WHERE key IN ('backupSchedule','backupOwner','backupRun','lastBackup')");
        // A restored console must not start polling previously trusted peers.
        const registry = db.prepare("SELECT value FROM setting WHERE key='machineRegistry'").get();
        if (registry) {
          const state = JSON.parse(String(registry['value']));
          let changed = false;
          for (const machine of state.rows) {
            if (machine.pair?.node === '@machine' && !machine.pair.suspended) {
              machine.pair.suspended = true;
              changed = true;
            }
          }
          if (changed) {
            state.revision++;
            db.prepare("UPDATE setting SET value=? WHERE key='machineRegistry'").run(JSON.stringify(state));
            db.prepare('INSERT INTO change(t, what, who) VALUES(?, ?, NULL)').run(Date.now(),
              'Restored machine telemetry suspended pending identity review');
          }
        }
        for (const server of servers) {
          delete server.commands;
          delete server.backendCommands;
          delete server.modelDownloads;
          delete server.modelPlacement;
          delete server.synthetic;
          if (server.policy) delete server.policy.recovery;
        }
        db.prepare("UPDATE setting SET value=? WHERE key='servers'").run(JSON.stringify(servers));
        db.exec("DELETE FROM setting WHERE key IN ('openView','notify','notificationRetries','notificationCooldowns','notified','muteUntil')");
        db.exec("DELETE FROM setting WHERE key GLOB 'notificationRetries:*' OR key GLOB 'notificationCooldowns:*' OR key GLOB 'notified:*'");
        db.prepare('INSERT INTO change(t, what, who) VALUES(?, ?, NULL)').run(Date.now(),
          'Restored snapshot. Sessions cleared, public access, commands, recovery and webhooks disabled');
      }
      db.exec('COMMIT');
      verify(db);
    } finally { db.close(); }
    if (taken()) throw new Error('Destination already exists');
    linkSync(temp, target);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [action, source, target] = process.argv.slice(2);
  if ((action !== 'backup' && action !== 'restore') || !source || !target || process.argv.length !== 5) {
    console.error('Usage: node src/backup.ts <backup|restore> <source.db> <new.db>');
    process.exitCode = 1;
  } else {
    try {
      await copyDatabase(action, source, target);
      console.log('Verified', action, resolve(target));
    } catch (e) { console.error(e instanceof Error ? e.message : 'Copy failed'); process.exitCode = 1; }
  }
}
