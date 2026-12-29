import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from './store.ts';
import type { Fleet } from './collector.ts';

const run = promisify(execFile);
const filename = /^grove-\d{13}\.db$/;

const DAY = 86400_000;
interface Schedule { frequency: 'off' | 'daily' | 'weekly'; time: string; weekday: number; keep: number }
interface Plan extends Schedule { next: number | null }
interface Outcome { t: number; ok: boolean; rotationFailed: boolean }

export function nextBackup(plan: Schedule, now: number): number | null {
  if (plan.frequency === 'off') return null;
  let next = Date.parse(new Date(now).toISOString().slice(0, 10) + 'T' + plan.time + ':00Z');
  if (next <= now) next += DAY;
  if (plan.frequency === 'weekly') next += ((plan.weekday - new Date(next).getUTCDay() + 7) % 7) * DAY;
  return next;
}

/** Administrators select a managed snapshot by name. No HTTP file paths, uploads or downloads. */
export class Snapshots {
  #store: Store;
  #dir: string;
  #busy = false;
  #plan: Plan;
  #owner: string;
  get #prefix() { return 'auto-' + this.#owner + '-'; }
  #rotationFailed = false;
  #last: Outcome | null;
  constructor(store: Store) {
    this.#store = store;
    this.#plan = store.setting<Plan>('backupSchedule') ??
      { frequency: 'off', time: '02:00', weekday: 0, keep: 7, next: null };
    this.#last = store.setting<Outcome>('backupRun');
    this.#owner = store.setting<string>('backupOwner') ?? randomUUID();
    if (!/^[a-f0-9-]{36}$/.test(this.#owner)) throw new Error('Invalid automatic backup owner');
    this.#dir = join(dirname(resolve(store.path)), 'backups');
  }

  status() {
    return { schedule: this.#plan, lastRun: this.#last, busy: this.#busy,
      lastBackup: this.#store.setting<number>('lastBackup') };
  }

  configure(input: Record<string, unknown>, who: string, now = Date.now()): void {
    if (this.#store.path === ':memory:' || this.#busy) throw new Error('Backup storage unavailable or busy');
    const { frequency, time, weekday, keep } = input;
    if ((frequency !== 'off' && frequency !== 'daily' && frequency !== 'weekly') ||
        typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
        typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6 ||
        typeof keep !== 'number' || !Number.isInteger(keep) || keep < 1 || keep > 30) {
      throw new Error('Choose a frequency, UTC time, weekday and 1–30 copies');
    }
    const plan: Schedule = { frequency, time, weekday, keep };
    const configured = { ...plan, next: nextBackup(plan, now) };
    this.#store.saveSettings({ backupSchedule: configured, backupOwner: this.#owner, backupRun: null },
      now, ['Scheduled backups · ' + frequency + ' · ' + time + ' UTC · keep ' + keep], who);
    this.#plan = configured;
    this.#last = null;
  }

  start(fleet: Fleet): () => void {
    const check = () => {
      if (!fleet.stopping) fleet.track(this.tick().catch(() => console.error('Could not update backup schedule')));
    };
    check();
    const timer = setInterval(check, 30000).unref();
    return () => clearInterval(timer);
  }

  // A missed slot produces just one catch-up copy. Failed jobs retry after 15 minutes.
  async tick(now = Date.now()): Promise<void> {
    if (this.#busy || this.#plan.next === null || now < this.#plan.next ||
        (this.#last && !this.#last.ok && now < this.#last.t + 900000)) return;
    let ok = false;
    this.#rotationFailed = false;
    try {
      await this.#copy('backup', null, null, now);
      ok = true;
    } catch { console.error('Scheduled backup failed. Check free space, permissions and database integrity.'); }
    const plan = ok ? { ...this.#plan, next: nextBackup(this.#plan, now) } : this.#plan;
    this.#last = { t: now, ok, rotationFailed: this.#rotationFailed };
    this.#plan = plan;
    const changes = this.#rotationFailed ? ['Could not rotate one or more automatic backups'] : [];
    if (!ok) changes.push('Scheduled backup failed');
    this.#store.saveSettings({ backupSchedule: plan, backupRun: this.#last }, now, changes);
  }

  list(): string[] | null {
    if (this.#store.path === ':memory:') return null;
    if (!existsSync(this.#dir)) return [];
    if (!lstatSync(this.#dir).isDirectory()) throw new Error('Invalid backup directory');
    return readdirSync(this.#dir, { withFileTypes: true })
      .filter((f) => f.isFile() && (filename.test(f.name) ||
        (f.name.startsWith(this.#prefix) && /^auto-[a-f0-9-]{36}-\d{13}\.db$/.test(f.name))))
      .map((f) => f.name).sort((a, b) => b.slice(-16).localeCompare(a.slice(-16)));
  }

  async create(action: unknown, name: unknown, who: string): Promise<string> {
    return this.#copy(action, name, who, Date.now());
  }

  async #copy(action: unknown, name: unknown, who: string | null, now: number): Promise<string> {
    const scheduled = who === null;
    if (this.#busy) throw new Error('A database copy is already running');
    const files = this.list();
    if (!files) throw new Error('In-memory demo. Use a disk database to enable backups');
    const db = resolve(this.#store.path);
    let source: string, target: string;
    if (action === 'backup') {
      if (!scheduled && files.filter((f) => filename.test(f)).length >= 10) throw new Error('Archive older copies outside the backups directory first');
      source = db;
      target = join(this.#dir, (scheduled ? this.#prefix : 'grove-') + now + '.db');
    } else if (action === 'restore' && typeof name === 'string' && files.includes(name)) {
      source = join(this.#dir, name);
      target = join(dirname(db), 'restored-' + name);
    } else throw new Error('Choose a managed backup');
    if (existsSync(target)) throw new Error('A copy already exists at the destination');
    this.#busy = true;
    try {
      // Run integrity checks outside the HTTP and polling event loop.
      await run(process.execPath, [fileURLToPath(new URL('./backup.ts', import.meta.url)), action, source, target],
        { windowsHide: true, timeout: 600_000 });
      this.#store.saveSettings(action === 'backup' ? { lastBackup: now } : {}, now,
        ['Verified ' + (scheduled ? 'scheduled ' : '') + action + ' · ' + target], who);
      if (scheduled) {
        // Only rotate this database's own automatic copies after a verified replacement exists.
        const old = files.filter((f) => f.startsWith(this.#prefix)).slice(this.#plan.keep - 1);
        for (const file of old) {
          // A cleanup error must not trigger extra full copies every 15 minutes.
          try { unlinkSync(join(this.#dir, file)); }
          catch { this.#rotationFailed = true; }
        }
      }
      return target;
    } catch { throw new Error('Copy failed. Check database integrity, available space and directory permissions'); }
    finally { this.#busy = false; }
  }
}
