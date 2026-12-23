import { readFileSync } from 'node:fs';

/** What a Lemonade server runs in. Lemonade does not tell, so it is written in the configuration. */
export const MACHINES = ['bare-metal', 'vm', 'lxc', 'container'] as const;
export type Machine = (typeof MACHINES)[number];
export interface ServerConfig {
  id: string;
  name: string;
  url: string;
  /** What depends on this server; shown as a warning. */
  production?: string;
  machine?: Machine;
  apiKey?: string;
}
export interface Config {
  host: string;
  port: number;
  allowedHosts: string[];
  database: string;
  pollSeconds: number;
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

export function parseConfig(raw: unknown, env: NodeJS.ProcessEnv = process.env): Config {
  if (!isObj(raw)) throw new Error('The configuration must be a JSON object');
  known('configuration', raw, ['listen', 'allowedHosts', 'database', 'pollSeconds', 'servers']);
  const listen = raw['listen'] ?? {};
  if (!isObj(listen)) throw new Error('listen must be an object');
  known('listen', listen, ['host', 'port']);
  const port = listen['port'] ?? 13400;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('listen.port must be a port number');
  const pollSeconds = raw['pollSeconds'] ?? 2;
  if (typeof pollSeconds !== 'number' || !(pollSeconds >= 1 && pollSeconds <= 60)) throw new Error('pollSeconds must be between 1 and 60');
  const hosts = raw['allowedHosts'] ?? [];
  if (!Array.isArray(hosts)) throw new Error('allowedHosts must be a list');
  if (!Array.isArray(raw['servers']) || raw['servers'].length === 0) throw new Error('servers must list at least one server');

  const seen = new Set<string>();
  const servers = raw['servers'].map((s: unknown, i): ServerConfig => {
    const where = `servers[${i}]`;
    if (!isObj(s)) throw new Error(`${where} must be an object`);
    known(where, s, ['id', 'name', 'url', 'production', 'machine', 'apiKeyEnv']);
    const id = text(`${where}.id`, s['id']);
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`${where}.id may hold only a-z, 0-9 and "-"`);
    if (seen.has(id)) throw new Error(`${where}.id "${id}" is used twice`);
    seen.add(id);
    const url = new URL(text(`${where}.url`, s['url']));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${where}.url must be http or https`);
    if (url.username || url.password) throw new Error(`${where}.url must not hold credentials: use apiKeyEnv`);
    const out: ServerConfig = { id, name: s['name'] === undefined ? id : text(`${where}.name`, s['name']), url: url.href.replace(/\/+$/, '') };
    if (s['production'] !== undefined) out.production = text(`${where}.production`, s['production']);
    if (s['machine'] !== undefined) {
      const machine = MACHINES.find((m) => m === s['machine']);
      if (!machine) throw new Error(`${where}.machine must be one of: ${MACHINES.join(', ')}`);
      out.machine = machine;
    }
    if (s['apiKeyEnv'] !== undefined) {
      const name = text(`${where}.apiKeyEnv`, s['apiKeyEnv']);
      const key = env[name];
      if (!key) throw new Error(`${where}: environment variable ${name} is not set`);
      out.apiKey = key;
    }
    return out;
  });
  return {
    host: listen['host'] === undefined ? '127.0.0.1' : text('listen.host', listen['host']),
    port,
    allowedHosts: hosts.map((h, i) => text(`allowedHosts[${i}]`, h).toLowerCase()),
    database: raw['database'] === undefined ? 'data/fleet.db' : text('database', raw['database']),
    pollSeconds,
    servers,
  };
}

export const loadConfig = (path: string): Config => parseConfig(JSON.parse(readFileSync(path, 'utf8')));
