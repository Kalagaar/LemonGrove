import { createHash, randomBytes, randomInt, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import { Refused } from './settings.ts';
import type { Store } from './store.ts';

export const ROLES = ['admin', 'viewer'] as const;
export type Role = (typeof ROLES)[number];
interface User { id: string; name: string; role: Role; hash: string; created: number; /** The password was chosen by somebody else. */ mustChange: boolean }
export interface Visitor { id: string; name: string; role: Role; mustChange: boolean; session: string }
type Obj = Record<string, unknown>;

/** Too many attempts: the answer says to wait. */
export class TooMany extends Error {}

export const SESSION_DAYS = 30;
const SESSION_MS = SESSION_DAYS * 86_400_000;
const FREE_TRIES = 5;
const MAX_USERS = 100;
const COST = { N: 32_768, r: 8, p: 1 };
/** Without the letters and digits that look alike. */
const LETTERS = 'abcdefghjkmnpqrstuvwxyz23456789';

export const randomWord = (length: number): string => Array.from({ length }, () => LETTERS[randomInt(LETTERS.length)]).join('');
const digest = (token: string): string => createHash('sha256').update(token).digest('hex');
const same = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));

function derive(password: string, salt: Buffer, options: ScryptOptions): Promise<Buffer> {
  return new Promise((done, fail) => scrypt(password.normalize('NFKC'), salt, 32, { ...options, maxmem: 64 * 1024 * 1024 }, (e, key) => (e ? fail(e) : done(key))));
}
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), (await derive(password, salt, COST)).toString('base64')].join('$');
}
async function matches(password: string, hash: string): Promise<boolean> {
  const [, N, r, p, salt, key] = hash.split('$');
  const want = Buffer.from(key!, 'base64');
  return timingSafeEqual(await derive(password, Buffer.from(salt!, 'base64'), { N: Number(N), r: Number(r), p: Number(p) }), want);
}

function newPassword(v: unknown): string {
  if (typeof v !== 'string' || v.length < 10 || v.length > 200) throw new Refused('The password must have from 10 to 200 characters');
  return v;
}
const typed = (v: unknown): string => (typeof v === 'string' && v.length <= 200 ? v : '');
function role(v: unknown): Role {
  const r = ROLES.find((x) => x === v);
  if (!r) throw new Refused('Choose what this user can do');
  return r;
}

/** Who may open the console. Users and sessions are read from the database every time, so that a change holds at once. */
export class Access {
  #store: Store;
  #now: () => number;
  #tries = new Map<string, { n: number; until: number; last: number }>();
  #work: Promise<unknown> = Promise.resolve();
  #waiting = 0;
  #nobody: Promise<string> | undefined;
  /** Proves that whoever creates the first user can read the console's log. Null once there is one. */
  setupCode: string | null;

  constructor(store: Store, now: () => number = Date.now) {
    this.#store = store;
    this.#now = now;
    this.setupCode = this.#users().length ? null : `${randomWord(4)}-${randomWord(4)}`;
  }

  get openView(): boolean { return this.#store.setting<boolean>('openView') ?? false; }

  visitor(token: string | undefined): Visitor | null {
    if (!token) return null;
    const now = this.#now();
    const s = this.#store.session(digest(token));
    if (!s || now - s.created > SESSION_MS) return null;
    const u = this.#users().find((x) => x.id === s.user);
    if (!u) return null;
    if (now - s.seen > 60_000) this.#store.touchSession(s.id, now);
    return { id: u.id, name: u.name, role: u.role, mustChange: u.mustChange, session: s.id };
  }

  async setup(input: Obj, address: string, agent: string): Promise<string> {
    if (!this.setupCode) throw new Refused('The first user already exists: log in');
    const done = this.#try(`${address} setup`);
    if (!same(typed(input['code']).trim().toLowerCase(), this.setupCode)) throw new Refused('This is not the code in the console\'s log');
    done();
    const name = this.#name(input['name'], []);
    const hash = await this.#queue(() => hashPassword(newPassword(input['password'])));
    if (this.#users().length) throw new Refused('The first user already exists: log in');
    const u: User = { id: randomUUID(), name, role: 'admin', hash, created: this.#now(), mustChange: false };
    this.#save([u], name, `Created the first user, ${name}`);
    this.setupCode = null;
    return this.#open(u, address, agent);
  }

  async login(input: Obj, address: string, agent: string): Promise<string> {
    const name = typed(input['name']).trim().toLowerCase().slice(0, 40);
    const done = this.#try(`${address} ${name}`);
    const u = this.#users().find((x) => x.name.toLowerCase() === name);
    // An unknown name costs the same time as a wrong password, so that the two cannot be told apart.
    const hash = u?.hash ?? await (this.#nobody ??= hashPassword(randomWord(20)));
    const right = await this.#queue(() => matches(typed(input['password']), hash));
    const still = this.#users().find((x) => x.id === u?.id);
    if (!right || !still || still.hash !== hash) throw new Refused('Wrong name or password');
    done();
    return this.#open(still, address, agent);
  }

  logout(v: Visitor): void { this.#store.endSessions(v.id, { only: v.session }); }
  logoutOthers(v: Visitor): void { this.#store.endSessions(v.id, { except: v.session }); }

  async changePassword(v: Visitor, input: Obj, address: string): Promise<void> {
    const done = this.#try(`${address} ${v.name.toLowerCase()}`);
    const { hash } = this.#find(v.id);
    const password = newPassword(input['password']);
    if (!await this.#queue(() => matches(typed(input['current']), hash))) throw new Refused('The current password is wrong');
    done();
    if (password === input['current']) throw new Refused('Choose a password different from the current one');
    const next = await this.#queue(() => hashPassword(password));
    if (this.#find(v.id).hash !== hash) throw new Refused('The password was changed meanwhile: log in again');
    this.#save(this.#users().map((u) => (u.id === v.id ? { ...u, hash: next, mustChange: false } : u)), v.name, 'Changed their own password');
    this.logoutOthers(v);
  }

  account(v: Visitor): { created: number; seen: number; address: string; agent: string; current: boolean }[] {
    return this.#live().filter((s) => s.user === v.id).map(({ created, seen, address, agent, id }) => ({ created, seen, address, agent, current: id === v.session }));
  }

  view(): { openView: boolean; users: { id: string; name: string; role: Role; mustChange: boolean; seen: number | null }[] } {
    const live = this.#live();
    return { openView: this.openView, users: this.#users().map(({ id, name, role, mustChange }) => ({ id, name, role, mustChange, seen: live.filter((s) => s.user === id).reduce<number | null>((a, s) => Math.max(a ?? 0, s.seen), null) })) };
  }

  async add(input: Obj, by: Visitor): Promise<void> {
    if (this.#users().length >= MAX_USERS) throw new Refused(`No more than ${MAX_USERS} users`);
    const r = role(input['role']);
    this.#name(input['name'], this.#users());
    const hash = await this.#queue(() => hashPassword(newPassword(input['password'])));
    const name = this.#name(input['name'], this.#users());
    this.#stillAdmin(by);
    this.#save([...this.#users(), { id: randomUUID(), name, role: r, hash, created: this.#now(), mustChange: true }], by.name, `Added the user ${name} (${r})`);
  }

  /** Changes what a user can do, or gives them a new password that they must replace at the next login. */
  async update(id: string, input: Obj, by: Visitor): Promise<void> {
    const r = role(input['role']);
    const fresh = input['password'] ? newPassword(input['password']) : null;
    if (fresh && id === by.id) throw new Refused('Change your own password under Account');
    const hash = fresh ? await this.#queue(() => hashPassword(fresh)) : null;
    this.#stillAdmin(by);
    const old = this.#find(id);
    const what = [...(old.role === r ? [] : [`role from ${old.role} to ${r}`]), ...(hash ? ['new password'] : [])];
    if (!what.length) return;
    this.#save(this.#users().map((u) => (u.id === id ? { ...u, role: r, ...(hash ? { hash, mustChange: true } : {}) } : u)), by.name, `Changed the user ${old.name}: ${what.join('; ')}`);
    if (hash) this.#store.endSessions(id);
  }

  remove(id: string, by: Visitor): void {
    if (id === by.id) throw new Refused('You cannot remove yourself: ask another administrator');
    const old = this.#find(id);
    this.#save(this.#users().filter((u) => u.id !== id), by.name, `Removed the user ${old.name}`);
    this.#store.endSessions(id);
  }

  setOpenView(v: unknown, by: Visitor): void {
    if (typeof v !== 'boolean') throw new Refused('Say yes or no');
    if (v !== this.openView) this.#store.saveSettings({ openView: v }, this.#now(), [v ? 'Let anyone look without logging in' : 'Asked for a login to look'], by.name);
  }

  /** For who can run commands beside the console and lost the password. */
  async recover(name: string): Promise<string> {
    const u = this.#users().find((x) => x.name.toLowerCase() === name.toLowerCase());
    if (!u) throw new Refused(`No user is called ${name}. Users: ${this.#users().map((x) => `${x.name} (${x.role})`).join(', ') || 'none'}`);
    const password = randomWord(16);
    const hash = await hashPassword(password);
    this.#save(this.#users().map((x) => (x.id === u.id ? { ...x, hash, mustChange: true } : x)), null, `Gave ${u.name} a temporary password from the command line`);
    this.#store.endSessions(u.id);
    return password;
  }

  #users(): User[] { return this.#store.setting<User[]>('users') ?? []; }
  #live(): ReturnType<Store['sessions']> { return this.#store.sessions(this.#now() - SESSION_MS); }

  #find(id: string): User {
    const u = this.#users().find((x) => x.id === id);
    if (!u) throw new Refused('This user is no longer in the list: reload the page');
    return u;
  }

  /** Hashing takes a moment, and the one who asked may have lost the right meanwhile. */
  #stillAdmin(by: Visitor): void {
    if (this.#users().find((u) => u.id === by.id)?.role !== 'admin') throw new Refused('Only an administrator can do this');
  }

  #name(v: unknown, others: User[]): string {
    const name = typeof v === 'string' ? v.trim().normalize('NFC') : '';
    if (!/^[\p{L}\p{N}][\p{L}\p{N}._@-]{0,39}$/u.test(name)) throw new Refused('The name must have from 1 to 40 letters, digits, dots, dashes or @, without spaces');
    if (others.some((u) => u.name.toLowerCase() === name.toLowerCase())) throw new Refused(`There is already a user called ${name}`);
    return name;
  }

  #save(users: User[], who: string | null, what: string): void {
    if (!users.some((u) => u.role === 'admin')) throw new Refused('At least one administrator must remain');
    this.#store.saveSettings({ users }, this.#now(), [what], who);
  }

  #open(u: User, address: string, agent: string): string {
    const token = randomBytes(32).toString('base64url');
    const now = this.#now();
    this.#store.addSession({ id: digest(token), user: u.id, created: now, seen: now, address, agent: agent.slice(0, 300) }, now - SESSION_MS);
    return token;
  }

  /** Counts an attempt before it is judged, so that many at once do not slip through; the answer clears the count. */
  #try(key: string): () => void {
    const now = this.#now();
    if (this.#tries.size > 5_000) for (const [k, t] of this.#tries) if (now - t.last > 3_600_000 || this.#tries.size > 5_000) this.#tries.delete(k);
    const t = this.#tries.get(key) ?? { n: 0, until: 0, last: now };
    if (t.until > now) throw new TooMany(`Too many attempts. Try again in ${Math.ceil((t.until - now) / 1000)} seconds`);
    t.n++;
    t.last = now;
    if (t.n >= FREE_TRIES) t.until = now + Math.min(60_000, 5_000 * 2 ** (t.n - FREE_TRIES));
    if (t.n === FREE_TRIES) console.warn(`${FREE_TRIES} failed logins in a row from ${key.split(' ')[0]}`);
    this.#tries.set(key, t);
    return () => this.#tries.delete(key);
  }

  /** One at a time: each takes 32 MB and a tenth of a second on purpose. */
  #queue<T>(work: () => Promise<T>): Promise<T> {
    if (this.#waiting >= 20) throw new TooMany('Too many logins at once. Try again in a few seconds');
    this.#waiting++;
    const run = this.#work.then(work).finally(() => { this.#waiting--; });
    this.#work = run.catch(() => undefined);
    return run;
  }
}
