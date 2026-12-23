import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer as createPlain, type RequestListener, type Server } from 'node:http';
import { createServer } from 'node:https';
import type { Socket } from 'node:net';
import { createSecureContext } from 'node:tls';

export interface Tls { cert: Buffer; key: Buffer; }

/** Reads both files, and refuses now what would otherwise fail at the first visit. */
export function readTls(files: { cert: string; key: string }): Tls & { until: Date } {
  const tls = { cert: readFileSync(files.cert), key: readFileSync(files.key) };
  try { createSecureContext(tls); } catch (e) { throw new Error(`tls: the certificate and the key do not work together (${e instanceof Error ? e.message : e})`); }
  return { ...tls, until: new Date(new X509Certificate(tls.cert).validTo) };
}

const HANDSHAKE = 22;
const PATIENCE = 10_000;

/**
 * An HTTPS server that also understands who types http:// on the same port, and sends them to https://.
 * Nothing else is served in the clear, except /live for a health check.
 */
export function createEncrypted(tls: Tls, hostAllowed: (host: string | undefined) => boolean, handler: RequestListener): Server {
  const plain = createPlain((req, res) => {
    res.setHeader('connection', 'close');
    if (req.url === '/live') { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end('{"status":"ok"}'); return; }
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (!reading || !hostAllowed(req.headers.host) || !req.url?.startsWith('/')) { res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('Use https'); return; }
    // Not a permanent redirect: browsers would remember it even after HTTPS is turned off.
    res.writeHead(307, { location: `https://${req.headers.host}${req.url}`, 'cache-control': 'no-store' }).end();
  });
  const server = createServer({ cert: tls.cert, key: tls.key }, handler);
  const encrypted = server.listeners('connection') as ((socket: Socket) => void)[];
  server.removeAllListeners('connection');
  server.on('connection', (socket: Socket) => {
    const giveUp = (): void => { socket.destroy(); };
    socket.on('error', giveUp);
    socket.setTimeout(PATIENCE, giveUp);
    socket.once('data', (first: Buffer) => {
      socket.pause();
      socket.unshift(first);
      if (first[0] !== HANDSHAKE) { plain.emit('connection', socket); socket.resume(); return; }
      socket.setTimeout(0);
      socket.off('timeout', giveUp);
      for (const listener of encrypted) listener.call(server, socket);
    });
  });
  return server;
}
