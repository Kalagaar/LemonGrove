import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Fleet } from './collector.ts';
import { Refused, type Settings } from './settings.ts';

const web = new URL('../web/', import.meta.url);
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/theme.js': ['theme.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const DAY = 86_400_000;

/** Accepts addresses, localhost and the configured names; anything else may be a page that rebinds its DNS name to us. */
export function hostAllowed(header: string | undefined, allowed: string[]): boolean {
  if (!header) return false;
  const host = header.toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  return host === 'localhost' || isIP(host) !== 0 || allowed.includes(host);
}

/** A page from elsewhere, open in the same browser, must not be able to change anything here. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return req.headers['sec-fetch-site'] === undefined || req.headers['sec-fetch-site'] === 'same-origin';
  try { return new URL(origin).host === req.headers.host?.toLowerCase(); } catch { return false; }
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new Refused('Send JSON');
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    if ((size += part.length) > 64_000) throw new Refused('Too much data');
    parts.push(part);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(parts).toString('utf8')); } catch { throw new Refused('This is not JSON'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Refused('Send a JSON object');
  return value as Record<string, unknown>;
}

export function createApp(fleet: Fleet, allowedHosts: string[], settings: Settings): Server {
  const files = new Map(Object.entries(FILES).map(([path, [file, type]]) => [path, { body: readFileSync(new URL(file, web)), type }]));
  const streams = new Set<ServerResponse>();
  let queued = false;
  const off = fleet.onChange(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      const data = `data: ${JSON.stringify(fleet.snapshot())}\n\n`;
      // A browser that stopped reading must not make us keep its messages in memory.
      for (const s of streams) if (s.writableLength < 1_000_000) s.write(data);
    }, 250).unref();
  });

  const json = (res: ServerResponse, body: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  };

  /** The only requests that change something, and only in the console's own settings. Never on a Lemonade server. */
  const change = async (method: string, path: string, req: IncomingMessage): Promise<unknown> => {
    const id = /^\/api\/settings\/servers\/([a-z0-9-]+)$/.exec(path)?.[1];
    switch (id ? `${method} server` : `${method} ${path}`) {
      case 'POST /api/settings/servers': settings.add(await body(req)); break;
      case 'PUT server': settings.update(id!, await body(req)); break;
      case 'DELETE server': settings.remove(id!); break;
      case 'PUT /api/settings/order': settings.order((await body(req))['ids']); break;
      case 'PUT /api/settings/console': settings.console(await body(req)); break;
      case 'POST /api/settings/test': return settings.probe(await body(req));
      default: return undefined;
    }
    return settings.view();
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (!hostAllowed(req.headers.host, allowedHosts)) return json(res, { error: 'Host not allowed: add it to allowedHosts' }, 403);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!sameOrigin(req)) return json(res, { error: 'This request comes from another site' }, 403);
      change(req.method ?? '', req.url ?? '', req).then(
        (done) => (done === undefined ? json(res, { error: 'Nothing to change here' }, 405) : json(res, done)),
        (e: unknown) => { if (e instanceof Refused) return json(res, { error: e.message }, 400); console.error('A change failed:', e); return json(res, { error: 'Internal error' }, 500); });
      return;
    }
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return json(res, { error: 'Bad address' }, 400); }
    const file = files.get(url.pathname);
    if (file) { res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-cache' }).end(req.method === 'HEAD' ? undefined : file.body); return; }

    const now = Date.now();
    try {
      switch (url.pathname) {
        case '/live': return json(res, { status: 'ok' });
        case '/api/fleet': return json(res, fleet.snapshot());
        case '/api/models': return json(res, fleet.catalog());
        case '/api/history': {
          const since = now - 3_600_000;
          return json(res, { since, now, spans: fleet.store.spans(since), events: fleet.store.events(now - DAY), idleUnloads: fleet.store.countEvents('unloaded-idle', now - DAY) });
        }
        case '/api/meters': return json(res, Object.fromEntries(fleet.nodes.map((n) => [n.state.id, fleet.store.meters(n.state.id, now - 120_000)])));
        case '/api/settings': return json(res, settings.view());
        case '/api/speeds': return json(res, fleet.store.speeds());
        case '/api/requests': {
          const node = url.searchParams.get('node') ?? '';
          if (!fleet.nodes.some((n) => n.state.id === node)) return json(res, { error: 'Unknown node' }, 404);
          return json(res, fleet.store.requests(node, 20));
        }
        case '/api/stream':
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
          if (req.method === 'HEAD') { res.end(); return; }
          res.write(`data: ${JSON.stringify(fleet.snapshot())}\n\n`);
          streams.add(res);
          res.on('close', () => streams.delete(res));
          return;
        default: return json(res, { error: 'Not found' }, 404);
      }
    } catch (e) {
      console.error(`${url.pathname} failed:`, e);
      if (!res.headersSent) json(res, { error: 'Internal error' }, 500);
      else res.end();
    }
  });
  server.on('close', off);
  return server;
}
