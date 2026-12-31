import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { constants, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import https from 'node:https';
import type { TLSSocket } from 'node:tls';
import { exact, nasInventory, type Config, type NasReport } from './nas-companion.ts';
import { asStatus, sampler, type Observation } from './companion-status.ts';
import { portalPage } from './companion-web.ts';

type Selection = { name:string; primary:string; roots:string[] };
const random = () => randomBytes(32).toString('hex');
const hash = (value:unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function selection(config:Config, raw:unknown):Selection {
  exact(raw,'name primary roots');
  const { name,primary,roots } = raw;
  if (typeof name !== 'string' || name.trim() !== name || !/^[ -~]{1,64}$/.test(name) ||
      typeof primary !== 'string' || !Array.isArray(roots) || !roots.includes(primary) ||
      roots.length > config.roots.length || new Set(roots).size !== roots.length ||
      !roots.every(id => config.roots.some(r => r.rootId === id))) throw Error('Invalid selection');
  return { name,primary,roots:[primary,...roots.filter(id => id !== primary)] };
}

async function storage(config:Config) {
  const dir = config.portal!.state, file = dir + '/selection.json';
  const info = await fs.lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) || await fs.realpath(dir) !== dir) {
    throw Error('Private state directory required');
  }
  const key = hash([config.applianceId,config.roots]);
  async function load() {
    const handle = await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
      .catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (!handle) return;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.uid !== info.uid || stat.mode & 0o077 || stat.size > 4096) throw Error();
      const raw = JSON.parse(await handle.readFile('utf8'));
      exact(raw,'key value');
      if (raw.key !== key) throw Error('Review changed mount configuration');
      return selection(config,raw.value);
    } finally { await handle.close(); }
  }
  async function save(value:Selection) {
    const temp = file + '.' + random();
    const handle = await fs.open(temp,'wx',0o600);
    try {
      try {
        await handle.writeFile(JSON.stringify({ key,value }));
        await handle.sync();
      } finally { await handle.close(); }
      await fs.rename(temp,file);
    } catch (error) { await fs.unlink(temp).catch(() => {}); throw error; }
  }
  return { load,save };
}

function choices(config:Config, report:NasReport, obs:Observation) {
  const paths = [...obs.shares.keys()].sort((a,b) => b.length-a.length);
  const used = new Set<string>();
  const shares = config.roots.map(root => {
    const { rootId,source,dataset,datasetId } = root;
    const match = paths.find(p => source === p || source?.startsWith(p + '/'));
    if (match) used.add(match);
    const share = match ? obs.shares.get(match) : undefined;
    const scan = report.roots.find(r => r.rootId === rootId)!;
    const locked = share?.locked || obs.datasets.some(d => d.locked === true && typeof d.id === 'string' &&
      (d.id === dataset || source?.startsWith('/mnt/' + d.id + '/') || source === '/mnt/' + d.id));
    const issue = locked ? 'Locked' : scan.error === 'unsafe' ? 'Check mount' : scan.error === 'unavailable'
      ? 'Unavailable' : scan.partial ? 'Partial' : !scan.repositories.length ? 'No repositories' : '';
    return { rootId,datasetId,poolId:root.poolId,group:match?.slice(5) ?? datasetId,folder:source?.slice(5) ?? rootId,
      protocols:share?.protocols ?? root.protocols,count:scan.repositories.length,issue };
  });
  for (const path of paths) {
    if (used.has(path)) continue;
    const share = obs.shares.get(path)!;
    shares.push({ rootId:'',datasetId:'',poolId:'',group:path.slice(5),folder:path.slice(5),protocols:share.protocols,
      count:0,issue:share.locked ? 'Locked' : 'Unmounted' });
  }
  return shares;
}

export async function companion(config:Config, sample = sampler(config.truenas,config.roots), inventory = nasInventory) {
  const portal = config.portal;
  const store = portal && await storage(config);
  const initial = portal?.initial ?? config.roots.map(r => r.rootId);
  let current = await store?.load() ?? selection(config,{ name:config.applianceId,primary:initial[0],roots:initial });
  const selected = () => ({ ...config,roots:current.roots.map(id => config.roots.find(r => r.rootId === id)!) });
  const status = async () => {
    const obs = await sample();
    return asStatus(selected(),current.name,current.primary,obs);
  };
  const csrf = random();
  let active:ReturnType<typeof inspect>|undefined;
  async function inspect(force:boolean) {
    const identities = new Map<string,string>();
    const [report,obs] = await Promise.all([inventory(config,identities),sample(force)]);
    return { identities,obs,shares:choices(config,report,obs) };
  }
  let pending:{ token:string; value:Selection; fingerprint:string; client:string; expires:number }|undefined;
  let busy = false;
  async function view() {
    active ??= inspect(false).finally(() => { active = undefined; });
    const { shares,obs } = await active;
    return { ...current,csrf,shares,permissions:obs.permissions,configured:!!config.truenas,
      status:asStatus(selected(),current.name,current.primary,obs) };
  }
  async function change(action:string, raw:unknown, client:string) {
    if (!store || busy) throw Error();
    busy = true;
    try {
      const previous = pending;
      pending = undefined;
      const apply = action === '/api/apply';
      if (apply) {
        exact(raw,'token');
        if (!previous || previous.token !== raw.token || previous.client !== client || previous.expires < performance.now()) throw Error();
      } else if (action !== '/api/preview') throw Error();
      const value = apply ? previous!.value : selection(config,raw);
      const { shares,identities,obs } = await inspect(true);
      const fingerprint = hash([obs.permissions,value.roots.map(id => {
        const item = shares.find(s => s.rootId === id);
        if (!item || item.issue || !identities.has(id)) throw Error();
        return [item,identities.get(id)];
      })]);
      if (!apply) {
        pending = { value,client,fingerprint,token:random(),expires:performance.now()+60000 };
        return { token:pending.token,...value };
      }
      if (previous!.fingerprint !== fingerprint || previous!.expires < performance.now()) throw Error();
      await store.save(value);
      current = value;
      return { ok:true };
    } finally { busy = false; }
  }

  function server() {
    if (!portal) throw Error();
    const { origin } = portal;
    const ca = readFileSync(portal.ca);
    const authority = (pem:Buffer) => {
      const certs = pem.toString().match(/-----BEGIN CERTIFICATE-----[^]*?-----END CERTIFICATE-----/g);
      if (certs?.length !== 1) throw Error('One dedicated CA required');
      return new X509Certificate(certs[0]!).publicKey.export({ type:'spki',format:'der' });
    };
    if (authority(ca).equals(authority(readFileSync(config.ca)))) throw Error('Separate portal CA required');
    const app = https.createServer({ ca,cert:readFileSync(portal.cert),key:readFileSync(portal.key),
      requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.2',requestTimeout:10000,headersTimeout:5000,handshakeTimeout:5000
    },async (req,res) => {
      const tls = req.socket as TLSSocket;
      res.setHeader('Cache-Control','no-store');
      res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Referrer-Policy','no-referrer');
      res.setHeader('Connection','close');
      const fail = (code:number) => res.writeHead(code).end();
      const json = (body:unknown) => res.writeHead(200,{ 'Content-Type':'application/json' }).end(JSON.stringify(body));
      const landing = req.method === 'GET' && req.url === '/' &&
        req.headers['sec-fetch-mode'] === 'navigate' && req.headers['sec-fetch-dest'] === 'document';
      if (!tls.authorized || req.headers.host !== new URL(origin).host ||
          (req.headers['sec-fetch-site'] === 'cross-site' && !landing) || req.headers['transfer-encoding']) { fail(403); return; }
      try {
        if (req.method === 'GET' && !Number(req.headers['content-length'] ?? 0)) {
          if (req.url === '/') {
            const nonce = random();
            res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'nonce-"+nonce+"'; style-src 'nonce-"+nonce+"'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
            res.writeHead(200,{ 'Content-Type':'text/html; charset=utf-8' }).end(portalPage(nonce));
          } else if (req.url === '/api/view') json(await view());
          else fail(404);
          return;
        }
        if (req.method !== 'POST' || !(req.url === '/api/preview' || req.url === '/api/apply')) { fail(404); return; }
        if (req.headers.origin !== origin || req.headers['x-csrf-token'] !== csrf ||
            req.headers['content-type'] !== 'application/json') { fail(403); return; }
        const length = Number(req.headers['content-length']);
        if (!(length > 0 && length <= 4096)) { fail(413); return; }
        const chunks:Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = JSON.parse(new TextDecoder('utf8',{ fatal:true }).decode(Buffer.concat(chunks)));
        json(await change(req.url,body,tls.getPeerCertificate().fingerprint256));
      } catch { fail(409); }
    });
    app.maxConnections = 16;
    app.maxRequestsPerSocket = 1;
    app.setTimeout(15000);
    return app;
  }
  return { selected,status,server,view,change };
}
