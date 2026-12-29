import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Store } from './store.ts';

const run = promisify(execFile);
const filename = /^grove-\d{13}\.db$/;

/** Administrators select a managed snapshot by name. No HTTP file paths, uploads or downloads. */
export class Snapshots {
  #store: Store;
  #dir: string;
  #busy = false;
  constructor(store: Store) {
    this.#store = store;
    this.#dir = join(dirname(resolve(store.path)), 'backups');
  }

  list(): string[] | null {
    if (this.#store.path === ':memory:') return null;
    if (!existsSync(this.#dir)) return [];
    if (!lstatSync(this.#dir).isDirectory()) throw new Error('Invalid backup directory');
    return readdirSync(this.#dir, { withFileTypes: true })
      .filter((f) => f.isFile() && filename.test(f.name)).map((f) => f.name).sort().reverse();
  }

  async create(action: unknown, name: unknown, who: string): Promise<string> {
    if (this.#busy) throw new Error('A database copy is already running');
    const files = this.list();
    if (!files) throw new Error('In-memory demo. Use a disk database to enable backups');
    const db = resolve(this.#store.path);
    let source: string, target: string;
    if (action === 'backup') {
      if (files.length >= 10) throw new Error('Archive older copies outside the backups directory first');
      source = db;
      target = join(this.#dir, 'grove-' + Date.now() + '.db');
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
      this.#store.saveSettings({}, Date.now(), ['Verified ' + action + ' · ' + target], who);
      return target;
    } catch { throw new Error('Copy failed. Check database integrity, available space and directory permissions'); }
    finally { this.#busy = false; }
  }
}
