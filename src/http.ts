import { Setup } from './setup.ts';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { SESSION_DAYS, TooMany, type Access, type Visitor } from './access.ts';
import type { Fleet } from './collector.ts';
import { Commands } from './commands.ts';
import { Management } from './management.ts';
import { bindings } from './agent-client.ts';
import { enrollments } from './enrollment.ts';
import { signedPackage } from './service-report.ts';
import { agentPackage, previousAgentPackage, windowsAgentPackage } from './agent-package.ts';
import { Machines } from './machines.ts';
import { Models } from './models.ts';
import { NasDashboard } from './nas-dashboard.ts';
import { NasInventory, configuredNas } from './nas.ts';
import { profiles, saveRegistry, storageOverview } from './planning.ts';
import { parseRoutes } from './placement.ts';
import { Probes } from './probes.ts';
import { Snapshots } from './snapshots.ts';
import { diagnostics, ready } from './health.ts';
import { ranges as availabilityRanges } from './availability.ts';
import { ranges } from './store.ts';
import { Refused, type Settings } from './settings.ts';
import { createEncrypted, type Tls } from './tls.ts';

const web = new URL('../web/', import.meta.url);
const FILES: Record<string, [file: string, type: string]> = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/setup.js': ['setup.js', 'text/javascript; charset=utf-8'],
  '/nas-setup.js': ['nas-setup.js', 'text/javascript; charset=utf-8'],
  '/node-insights.js': ['node-insights.js', 'text/javascript; charset=utf-8'],
  '/workloads.js': ['workloads.js', 'text/javascript; charset=utf-8'],
  '/workflows.css': ['workflows.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/history.js': ['history.js', 'text/javascript; charset=utf-8'],
  '/incidents.js': ['incidents.js', 'text/javascript; charset=utf-8'],
  '/availability.js': ['availability.js', 'text/javascript; charset=utf-8'],
  '/commands.js': ['commands.js', 'text/javascript; charset=utf-8'],
  '/models.js': ['models.js', 'text/javascript; charset=utf-8'],
  '/volume-map.js': ['volume-map.js', 'text/javascript; charset=utf-8'],
  '/resources.js': ['resources.js', 'text/javascript; charset=utf-8'],
  '/comparison.js': ['comparison.js', 'text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js', 'text/javascript; charset=utf-8'],
  '/login.js': ['login.js', 'text/javascript; charset=utf-8'],
  '/settings.js': ['settings.js', 'text/javascript; charset=utf-8'],
  '/nas-dashboard.js': ['nas-dashboard.js', 'text/javascript; charset=utf-8'],
  '/nas.js': ['nas.js', 'text/javascript; charset=utf-8'],
  '/planning.js': ['planning.js', 'text/javascript; charset=utf-8'],
  '/agent-service.js': ['agent-service.js', 'text/javascript; charset=utf-8'],
  '/agent-life.js': ['agent-life.js', 'text/javascript; charset=utf-8'],
  '/machine-telemetry.js': ['machine-telemetry.js', 'text/javascript; charset=utf-8'],
  '/agent-setup.js': ['agent-setup.js', 'text/javascript; charset=utf-8'],
  '/machine-checks.js': ['machine-checks.js', 'text/javascript; charset=utf-8'],
  '/machine-onboarding.js': ['machine-onboarding.js', 'text/javascript; charset=utf-8'],
  '/machine-overview.js': ['machine-overview.js', 'text/javascript; charset=utf-8'],
  '/machine-overview.css': ['machine-overview.css', 'text/css; charset=utf-8'],
  '/storage-overview.js': ['storage-overview.js', 'text/javascript; charset=utf-8'],
  '/machines.js': ['machines.js', 'text/javascript; charset=utf-8'],
  '/management.js': ['management.js', 'text/javascript; charset=utf-8'],
  '/backends.js': ['backends.js', 'text/javascript; charset=utf-8'],
  '/monitoring.js': ['monitoring.js', 'text/javascript; charset=utf-8'],
  '/operations.js': ['operations.js', 'text/javascript; charset=utf-8'],
  '/performance.js': ['performance.js', 'text/javascript; charset=utf-8'],
  '/channels.js': ['channels.js', 'text/javascript; charset=utf-8'],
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

/** An answer other than "done": the request cannot be served to this visitor, or does not exist. */
class Denied extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const COOKIE = 'fleet_session';
const token = (req: IncomingMessage): string | undefined => (req.headers.cookie ?? '').split(/; */).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
function giveCookie(req: IncomingMessage, res: ServerResponse, value: string | null): void {
  const secure = 'encrypted' in req.socket || req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('set-cookie', `${COOKIE}=${value ?? ''}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${value ? SESSION_DAYS * 86_400 : 0}${secure}`);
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

export function createApp(fleet: Fleet, allowedHosts: string[], settings: Settings, access: Access, tls?: Tls): Server {
  const files = new Map(Object.entries(FILES).map(([path, [file, type]]) => [path, { body: readFileSync(new URL(file, web)), type }]));
  const commands = new Commands(fleet);
  const management = new Management(fleet, settings, commands);
  const probes = new Probes(fleet);
  const manifest = process.env['LEMON_GROVE_PLACEMENT'];
  const agents = process.env['LEMON_GROVE_AGENTS'];
  const bound = agents ? bindings(JSON.parse(readFileSync(agents, 'utf8'))) : undefined;
  const enrollment = process.env['LEMON_GROVE_ENROLLMENT'];
  function readCandidates() {
    if (!enrollment) return [];
    try { return enrollments(JSON.parse(readFileSync(enrollment, 'utf8'))); }
    catch { throw Error('Check LEMON_GROVE_ENROLLMENT and the enrollment TLS files'); }
  }
  const packages = [signedPackage(agentPackage(),process.env.LEMON_GROVE_AGENT_SIGNER,process.env.LEMON_GROVE_AGENT_SIGNATURE)];
  const previous = process.env.LEMON_GROVE_AGENT_PREVIOUS;
  const digest = process.env.LEMON_GROVE_AGENT_PREVIOUS_SHA256;
  if (previous || digest) {
    if (!previous || !digest) throw Error('Configure both the previous archive and its trusted SHA-256');
    packages.push(previousAgentPackage(previous,digest));
  }
  const winKey=process.env.LEMON_GROVE_WINDOWS_AGENT_SIGNER;
  const winSignature=process.env.LEMON_GROVE_WINDOWS_AGENT_SIGNATURE;
  if (winKey || winSignature) {
    try { packages.push(signedPackage(windowsAgentPackage(),winKey,winSignature)); }
    catch { console.warn('Windows agent catalog unavailable. Check Windows release key and signature.'); }
  }
  const providers = configuredNas();
  const dashboard = new NasDashboard(fleet, providers, bound);
  const nas = new NasInventory(fleet, providers, bound);
  const setup = new Setup(settings,fleet.store);
  const machines = new Machines(fleet, bound, readCandidates(), packages);
  const models = new Models(fleet, probes, manifest ? parseRoutes(JSON.parse(readFileSync(manifest, 'utf8'))) : [], bound);
  const snapshots = new Snapshots(fleet.store);
  const streams = new Map<ServerResponse, string | undefined>();
  const mayLook = (v: Visitor | null): boolean => access.openView || (v !== null && !v.mustChange);
  let queued = false;
  const off = fleet.onChange(() => {
    if (queued) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      if (fleet.stopping || !streams.size) return;
      const data = `data: ${JSON.stringify(fleet.snapshot())}\n\n`;
      // A browser that stopped reading must not make us keep its messages in memory.
      // One whose session ended meanwhile gets no more figures.
      for (const [s, t] of streams) if (!mayLook(access.visitor(t))) s.end(); else if (s.writableLength < 1_000_000) s.write(data);
    }, 250).unref();
  });

  const json = (res: ServerResponse, body: unknown, status = 200): void => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body));
  };

  const failed = (res: ServerResponse, what: string, e: unknown): void => {
    if (e instanceof Refused) { json(res, { error: e.message }, 400); return; }
    console.error(`${what} failed:`, e);
    if (!res.headersSent) json(res, { error: 'Internal error' }, 500);
    else res.end();
  };

  /** Configuration changes include recovery policies. Direct server commands use /api/commands. */
  const change = async (req: IncomingMessage, res: ServerResponse): Promise<unknown> => {
    const { method = '', url: path = '' } = req;
    const address = req.socket.remoteAddress ?? '';
    const agent = req.headers['user-agent'] ?? '';
    const ok = { ok: true };
    switch (`${method} ${path}`) {
      case 'POST /api/setup': giveCookie(req, res, await access.setup(await body(req), address, agent)); return ok;
      case 'POST /api/login': giveCookie(req, res, await access.login(await body(req), address, agent)); return ok;
    }
    const v = access.visitor(token(req));
    if (!v) throw new Denied(401, 'Log in first');
    switch (`${method} ${path}`) {
      case 'POST /api/logout': access.logout(v); giveCookie(req, res, null); return ok;
      case 'PUT /api/account/password': await access.changePassword(v, await body(req), address); return ok;
      case 'DELETE /api/account/sessions': access.logoutOthers(v); return access.account(v);
    }
    if (v.mustChange) throw new Denied(403, 'Choose your own password first');
    if (v.role !== 'admin') throw new Denied(403, 'Only an administrator can do this');
    if (method === 'POST' && path === '/api/incidents') {
      const input = await body(req);
      const admins = access.view().users.filter((u) => u.role === 'admin').map((u) => u.name);
      let updated;
      try { updated = fleet.store.incidents.update(input, v.name, admins); }
      catch (e) { throw new Refused(e instanceof Error ? e.message : 'Cannot update incident'); }
      fleet.changed();
      return { ...ok, ...updated };
    }
    const user = /^\/api\/users\/([0-9a-f-]{36})$/.exec(path)?.[1];
    switch (user ? `${method} user` : `${method} ${path}`) {
      case 'POST /api/users': await access.add(await body(req), v); return access.view();
      case 'PUT user': await access.update(user!, await body(req), v); return access.view();
      case 'DELETE user': access.remove(user!, v); return access.view();
      case 'PUT /api/access': access.setOpenView((await body(req))['openView'], v); return access.view();
    }
    if (method === 'POST' && path === '/api/commands') { await commands.run(await body(req), v.name); return ok; }
    const id = /^\/api\/settings\/servers\/([a-z0-9-]+)$/.exec(path)?.[1];
    switch (id ? `${method} server` : `${method} ${path}`) {
      case 'POST /api/settings/templates': settings.template(await body(req), v.name); return ok;
      case 'POST /api/settings/preview': return management.preview(await body(req), v.session);
      case 'POST /api/settings/apply': return management.apply(await body(req), v.session, v.name);
      case 'POST /api/settings/updates': await body(req); return management.check();
      case 'POST /api/settings/backends/control': await management.backends.control(await body(req), v.name); return ok;
      case 'PUT /api/settings/performance': settings.performance(await body(req), v.name); break;
      case 'POST /api/settings/storage': await body(req); return storageOverview(fleet, bound);
      case 'POST /api/settings/nas/dashboard': return dashboard.request(await body(req), v.session, v.name, () => {
        const now = access.visitor(token(req));
        return now?.session === v.session && now.role === 'admin' && !now.mustChange;
      });
      case 'POST /api/settings/nas': return nas.request(await body(req), v.name, () => {
        const now = access.visitor(token(req));
        return now?.session === v.session && now.role === 'admin' && !now.mustChange;
      });
      case 'POST /api/settings/setup': return setup.request(await body(req),v,() => {
        const now = access.visitor(token(req));
        return now?.session === v.session && now.role === 'admin' && !now.mustChange;
      });
      case 'POST /api/settings/machines': return machines.request(await body(req), v.session, v.name, () => {
        const now = access.visitor(token(req));
        return now?.session === v.session && now.role === 'admin' && !now.mustChange;
      });
      case 'PUT /api/settings/storage': return saveRegistry(fleet, await body(req), v.name);
      case 'POST /api/settings/models': return models.request(await body(req), v.name);
      case 'POST /api/settings/probes': return { items: await probes.run(await body(req), v.name) };
      case 'PUT /api/settings/backups': {
        const input = await body(req);
        try { snapshots.configure(input, v.name); }
        catch (e) { throw new Refused(e instanceof Error ? e.message : 'Invalid schedule'); }
        return snapshots.status();
      }
      case 'POST /api/settings/deliveries/retry': {
        const input = await body(req);
        try { return { ok: await settings.notifications.retry(input['id'], v.name) }; }
        catch (e) { throw new Refused(e instanceof Error ? e.message : 'Retry failed'); }
      }
      case 'POST /api/settings/backups': {
        const input = await body(req);
        try {
          const target = await snapshots.create(input['action'], input['name'], v.name);
          return { target, files: snapshots.list(), ...snapshots.status() };
        } catch (e) { throw new Refused(e instanceof Error ? e.message : 'Backup failed'); }
      }
      case 'POST /api/settings/servers': settings.add(await body(req), v.name); break;
      case 'PUT server': settings.update(id!, await body(req), v.name); break;
      case 'DELETE server': settings.remove(id!, v.name); break;
      case 'PUT /api/settings/order': settings.order((await body(req))['ids'], v.name); break;
      case 'PUT /api/settings/console': settings.console(await body(req), v.name); break;
      case 'PUT /api/settings/notifications': settings.notify(await body(req), v.name); break;
      case 'PUT /api/settings/policy': {
        const input = await body(req);
        settings.policy(String(input['node'] ?? ''), input, v.name);
        break;
      }
      case 'POST /api/settings/maintenance': {
        const input = await body(req);
        settings.maintenance(String(input['node'] ?? ''), input, v.name);
        break;
      }
      case 'PUT /api/settings/channels': {
        const input = await body(req);
        try { settings.notifications.route(input, v.name); }
        catch (e) { throw new Refused(e instanceof Error ? e.message : 'Invalid channel'); }
        break;
      }
      case 'POST /api/settings/notifications/test':
        if (!await settings.notifications.test((await body(req))['id'], v.name)) throw new Refused('Test delivery failed. Check the channel configuration and receiver');
        break;
      case 'POST /api/settings/test': return settings.probe(await body(req));
      default: throw new Denied(405, 'Nothing to change here');
    }
    return settings.view();
  };

  const handler = (req: IncomingMessage, res: ServerResponse): void => {
    // Keep unversioned URLs working for existing clients.
    if (req.url?.startsWith('/api/v1/')) req.url = '/api/' + req.url.slice(8);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    if (!hostAllowed(req.headers.host, allowedHosts)) return json(res, { error: 'Host not allowed: add it to allowedHosts' }, 403);
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      if (!sameOrigin(req)) return json(res, { error: 'This request comes from another site' }, 403);
      fleet.track(change(req, res).then(
        (done) => {
          const pkg=packages.find(item=>item===done);
          if (!pkg) return json(res,done);
          res.writeHead(200,{'content-type':'application/x-tar','cache-control':'no-store',
            'content-length':pkg.size,'content-disposition':'attachment; filename="'+pkg.filename+'"'}).end(pkg.bytes);
        },
        (e: unknown) => {
          const status = e instanceof Denied ? e.status : e instanceof TooMany ? 429 : e instanceof Refused ? 400 : 0;
          if (status) return json(res, { error: (e as Error).message }, status); 
          console.error('A change failed:', e);
          return json(res, { error: 'Internal error' }, 500);
        }));
      return;
    }
    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return json(res, { error: 'Bad address' }, 400); }
    const file = files.get(url.pathname);
    if (file) { res.writeHead(200, { 'content-type': file.type, 'cache-control': 'no-cache' }).end(req.method === 'HEAD' ? undefined : file.body); return; }

    const now = Date.now();
    try {
      if (url.pathname === '/live' || url.pathname === '/health') return json(res, { status: 'ok' });
      if (url.pathname === '/ready') return ready(fleet) ? json(res, { status: 'ok' }) : json(res, { status: 'unavailable' }, 503);
      const v = access.visitor(token(req));
      if (url.pathname === '/api/session') return json(res, { setup: access.setupCode !== null, openView: access.openView, user: v && { name: v.name, role: v.role, mustChange: v.mustChange } });
      if (url.pathname.startsWith('/api/') && !mayLook(v)) return json(res, { error: v ? 'Choose your own password first' : 'Log in first' }, v ? 403 : 401);
      switch (url.pathname) {
        case '/api/account': return v ? json(res, access.account(v)) : json(res, { error: 'Log in first' }, 401);
        case '/api/settings/profiles':
        case '/api/settings/machine-types':
        case '/api/settings/setup-notice':
        case '/api/settings/management':
        case '/api/settings/backends':
        case '/api/settings/health': case '/api/settings/deliveries': case '/api/settings/backups': case '/api/settings/probes': {
          if (v?.role !== 'admin' || v.mustChange) return json(res, { error: 'Only administrators manage operations' }, v ? 403 : 401);
          if (url.pathname === '/api/settings/health') return json(res, diagnostics(fleet, snapshots));
          if (url.pathname === '/api/settings/machine-types') return json(res, machines.linkedTypes());
          if (url.pathname === '/api/settings/setup-notice') {
            const {restored,duplicates}=settings.identityReview();
            return json(res,{restored,duplicates:duplicates.length});
          }
          if (url.pathname === '/api/settings/profiles') return json(res, { servers: profiles(fleet) });
          if (url.pathname === '/api/settings/management') return json(res, management.view());
          if (url.pathname === '/api/settings/backends') return json(res, management.backends.view(url.searchParams.get('node') ?? ''));
          if (url.pathname === '/api/settings/probes') return json(res, probes.view(url.searchParams.get('node') ?? ''));
          if (url.pathname === '/api/settings/backups') return json(res, { files: snapshots.list(), ...snapshots.status() });
          const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
          if (!Number.isSafeInteger(before) || before < 1) return json(res, { error: 'Invalid cursor' }, 400);
          return json(res, fleet.store.deliveries.list(before, url.searchParams.get('channel') ?? '', url.searchParams.get('failed') === '1'));
        }
        case '/api/settings': case '/api/users':
          if (v?.role !== 'admin' || v.mustChange) return json(res, { error: 'Only an administrator can see this' }, v ? 403 : 401);
          return json(res, url.pathname === '/api/users' ? access.view() : settings.view());
        case '/api/commands': return json(res, commands.view(url.searchParams.get('node') ?? ''));
        case '/api/plan':
          if (v?.role !== 'admin' || v.mustChange) return json(res, { error: 'Only an administrator can do this' }, v ? 403 : 401);
          const options = Object.fromEntries(['ctx_size', 'parallel_requests'].filter(k => url.searchParams.has(k))
            .map(k => [k, Number(url.searchParams.get(k))]));
          fleet.track(commands.plan(url.searchParams.get('node') ?? '', url.searchParams.get('action'), url.searchParams.get('model'),
            url.searchParams.get('backend'), Object.keys(options).length ? options : undefined).then((plan) => json(res, plan), (e: unknown) => failed(res, url.pathname, e)));
          return;
        case '/api/fleet': return json(res, fleet.snapshot());
        case '/api/availability': {
          const days = Number(url.searchParams.get('days') ?? 7);
          if (!availabilityRanges.includes(days) && days !== fleet.store.historyDays) return json(res, { error: 'Invalid availability period' }, 400);
          const since = now - Math.min(days, fleet.store.historyDays) * DAY;
          const rows = fleet.nodes.map((n) => ({ name: n.state.name, ...fleet.store.availability(n.state.id, since, now) }));
          return json(res, { since, now, rows });
        }
        case '/api/incidents': {
          const admin = v?.role === 'admin' && !v.mustChange;
          const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
          if (!Number.isSafeInteger(before) || before < 1) return json(res, { error: 'Invalid cursor' }, 400);
          if (url.searchParams.has('id')) {
            if (!admin) return json(res, { error: 'Only administrators can see internal notes' }, v ? 403 : 401);
            const id = Number(url.searchParams.get('id'));
            if (!Number.isSafeInteger(id) || id < 1) return json(res, { error: 'Invalid incident' }, 400);
            return json(res, { history: fleet.store.incidents.history(id, before),
              admins: access.view().users.filter((u) => u.role === 'admin').map((u) => u.name) });
          }
          const status = url.searchParams.get('status') ?? 'active';
          if (!['active', 'open', 'acknowledged', 'closed', 'all'].includes(status)) return json(res, { error: 'Invalid status' }, 400);
          return json(res, fleet.store.incidents.list(admin, url.searchParams.get('node') ?? '', status, before));
        }
        case '/api/models': return json(res, fleet.catalog());
        case '/api/trends': {
          const node = url.searchParams.get('node') ?? '';
          const range = url.searchParams.get('range') ?? '24h';
          if (!fleet.nodes.some((n) => n.state.id === node)) return json(res, { error: 'Unknown node' }, 404);
          if (!Object.hasOwn(ranges, range)) return json(res, { error: 'Unknown history range' }, 400);
          return json(res, fleet.store.trends(node, range as keyof typeof ranges, now));
        }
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
          streams.set(res, token(req));
          res.on('close', () => streams.delete(res));
          return;
        default: return json(res, { error: 'Not found' }, 404);
      }
    } catch (e) {
      failed(res, url.pathname, e);
    }
  };
  const server = tls ? createEncrypted(tls, (host) => hostAllowed(host, allowedHosts), handler) : createServer(handler);
  server.once('listening', () => {
    server.once('close', dashboard.start());
    server.once('close', machines.start());
    server.once('close', snapshots.start(fleet));
    server.once('close', probes.start());
    server.once('close', models.start());
    server.once('close', management.start());
    server.once('close', management.backends.start());
  });
  server.on('close', off);
  server.on('close', () => settings.notifications.stop());
  return server;
}
