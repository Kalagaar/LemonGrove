import { readFileSync } from 'node:fs';
import type { MaintenanceWindow } from './maintenance.ts';
import type { Policy } from './policy.ts';

/** What a Lemonade server runs in. Lemonade does not tell, so it is written in the configuration. */
export const MACHINES = ['bare-metal', 'vm', 'lxc', 'container'] as const;
export type Machine = (typeof MACHINES)[number];
/** Conditions that can raise a warning on a server. */
export const ALERTS = ['offline', 'unpinned', 'empty', 'outdated', 'disk'] as const;
export type Alert = (typeof ALERTS)[number];
export const defaultAlerts = (production: string | undefined): Alert[] => (production ? ['offline', 'unpinned', 'empty'] : []);
export const limits = { pollSeconds: [1, 60], historyDays: [1, 365] } as const;
export interface ServerConfig {
  id: string;
  name: string;
  url: string;
  /** What depends on this server. */
  production?: string;
  machine?: Machine;
  group?: string;
  tags?: string[];
  alerts: Alert[];
  /** Exact model names expected in memory, even when other models are loaded. */
  requiredModels?: string[];
  /** Managed by the console. Kept in settings, never exposed in public snapshots. */
  maintenance?: MaintenanceWindow[];
  policy?: Policy;
  synthetic?: { model: string; minutes: number; since: number };
  deviation?: number;
  apiKey?: string;
  /** Name of the environment variable that holds the key instead. */
  apiKeyEnv?: string;
  /** Lets the console load, unload and pin models there. Off unless someone turns it on in the page. */
  commands?: boolean;
  backendCommands?: boolean;
  modelDownloads?: boolean;
  modelPlacement?: boolean;
  modelVolume?: string;
}
export interface Config {
  host: string;
  port: number;
  allowedHosts: string[];
  /** The files with the certificate and its key: with them the console speaks HTTPS. */
  tls?: { cert: string; key: string };
  database: string;
  pollSeconds: number;
  historyDays: number;
  servers: ServerConfig[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function known(where: string, o: Obj, keys: string[]): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`${where}: unknown setting "${k}"`);
}
function text(where: string, v: unknown): string {
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`${where} must be a non-empty string`);
  return v;
}

export function parseMachine(v: unknown): Machine {
  const machine = MACHINES.find((m) => m === v);
  if (!machine) throw new Error(`machine must be one of: ${MACHINES.join(', ')}`);
  return machine;
}

export function labels(group: unknown = '', tags: unknown = []): Pick<ServerConfig, 'group' | 'tags'> {
  const valid = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && !/[,\x00-\x1f]/.test(v);
  if (!valid(group) || !Array.isArray(tags) || tags.length > 12 || tags.some((v) => !valid(v) || !v.trim())) {
    throw new Error('Use one group and up to 12 tags, each up to 40 characters without commas or line breaks');
  }
  const out: Pick<ServerConfig, 'group' | 'tags'> = {};
  if (group.trim()) out.group = group.trim();
  if (tags.length) out.tags = [...new Set(tags.map((v: string) => v.trim()))].sort();
  return out;
}

export function parseRequiredModels(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 50) throw new Error('Provide a list of up to 50 required models');
  const names = new Set<string>();
  for (const name of value) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 256 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new Error('Each required model needs a name of 1 to 256 characters on a single line');
    }
    names.add(name.trim());
  }
  return [...names];
}

/** Accepts "192.0.2.10" as well as a full address: http and Lemonade's own port are understood. */
export function serverUrl(raw: string): string {
  const full = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  let url: URL;
  try { url = new URL(full); } catch { throw new Error('The address is not valid. Example: 192.0.2.10 or http://192.0.2.10:13305'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The address must be http or https');
  if (url.username || url.password) throw new Error('The address must not hold credentials: use the API key');
  if (url.search || url.hash) throw new Error('The address must not hold a query');
  if (full !== raw && !url.port) url.port = '13305';
  return url.href.replace(/\/+$/, '');
}

export function checkAddresses(servers: ServerConfig[]) {
  const addresses = new Set<string>();
  for (const [i,server] of servers.entries()) {
    if (addresses.has(server.url)) throw new Error(`servers[${i}].url duplicates another server address`);
    addresses.add(server.url);
  }
}

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  const config = parseFile(raw, env);
  checkAddresses(config.servers);
  return config;
}

function parseFile(raw: unknown, env: NodeJS.ProcessEnv): Config {
  if (!isObj(raw)) throw new Error('The configuration must be a JSON object');
  known('configuration', raw, ['listen', 'tls', 'allowedHosts', 'database', 'pollSeconds', 'servers']);
  const listen = raw['listen'] ?? {};
  if (!isObj(listen)) throw new Error('listen must be an object');
  known('listen', listen, ['host', 'port']);
  const port = listen['port'] ?? 13400;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('listen.port must be a port number');
  const tls = raw['tls'];
  if (tls !== undefined) {
    if (!isObj(tls)) throw new Error('tls must be an object');
    known('tls', tls, ['cert', 'key']);
  }
  const pollSeconds = raw['pollSeconds'] ?? 2;
  if (typeof pollSeconds !== 'number' || !(pollSeconds >= 1 && pollSeconds <= 60)) throw new Error('pollSeconds must be between 1 and 60');
  const hosts = raw['allowedHosts'] ?? [];
  if (!Array.isArray(hosts)) throw new Error('allowedHosts must be a list');
  const given = raw['servers'] ?? [];
  if (!Array.isArray(given)) throw new Error('servers must be a list');

  const seen = new Set<string>();
  const servers = given.map((s: unknown, i): ServerConfig => {
    const where = `servers[${i}]`;
    if (!isObj(s)) throw new Error(`${where} must be an object`);
    known(where, s, ['id', 'name', 'url', 'production', 'machine', 'group', 'tags', 'apiKeyEnv', 'requiredModels']);
    const id = text(`${where}.id`, s['id']);
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`${where}.id may hold only a-z, 0-9 and "-"`);
    if (seen.has(id)) throw new Error(`${where}.id "${id}" is used twice`);
    seen.add(id);
    const checked = <T>(read: () => T): T => { try { return read(); } catch (e) { throw new Error(`${where}: ${e instanceof Error ? e.message : e}`); } };
    const url = checked(() => serverUrl(text('url', s['url'])));
    const out: ServerConfig = { id, name: s['name'] === undefined ? id : text(`${where}.name`, s['name']), url, alerts: defaultAlerts(s['production'] as string | undefined) };
    Object.assign(out, checked(() => labels(s['group'], s['tags'])));
    if (s['production'] !== undefined) out.production = text(`${where}.production`, s['production']);
    if (s['machine'] !== undefined) {
      out.machine = checked(() => parseMachine(s['machine']));
    }
    if (s['requiredModels'] !== undefined) out.requiredModels = checked(() => parseRequiredModels(s['requiredModels']));
    if (s['apiKeyEnv'] !== undefined) {
      const name = text(`${where}.apiKeyEnv`, s['apiKeyEnv']);
      if (!env[name]) throw new Error(`${where}: environment variable ${name} is not set`);
      out.apiKeyEnv = name;
    }
    return out;
  });
  return {
    host: listen['host'] === undefined ? '127.0.0.1' : text('listen.host', listen['host']),
    port,
    ...(tls && { tls: { cert: text('tls.cert', tls['cert']), key: text('tls.key', tls['key']) } }),
    allowedHosts: hosts.map((h, i) => text(`allowedHosts[${i}]`, h).toLowerCase()),
    database: raw['database'] === undefined ? 'data/fleet.db' : text('database', raw['database']),
    pollSeconds,
    historyDays: 30,
    servers,
  };
}

// The database takes precedence over the bootstrap server list. Settings checks addresses on first import.
export const loadConfig = (path: string): Config => parseFile(JSON.parse(readFileSync(path, 'utf8')),process.env);
