import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import type { Fleet } from './collector.ts';

const web = new URL('../web/', import.meta.url);
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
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

export function createApp(fleet: Fleet, allowedHosts: string[]): Server {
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

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (!hostAllowed(req.headers.host, allowedHosts)) return json(res, { error: 'Host not allowed: add it to allowedHosts' }, 403);
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, { error: 'This version only reads' }, 405);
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
