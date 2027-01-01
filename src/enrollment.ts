import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { createSecureContext, type TLSSocket } from 'node:tls';
import { parseInventory } from './agent-client.ts';
import { validAgentId, metrics, emptyMetrics, type Metrics } from './agent-inventory.ts';
import { serverUrl } from './config.ts';

export type LocalTLS = { clientExpires: number; clientFingerprint: string; caExpires: number };
export type Evidence = { ok: false; reason: string } | {
  ok: true; fingerprint: string; version: string; expires: number; at: number;
  scope: string; volume: string; count: number; memoryTotal?: number;
  protocol?:2; target?:'win32-x64'; networkConfigured?:boolean; agentId?:string; metrics?:Metrics;
  clientExpires?: number; clientFingerprint?: string; caExpires?: number;
};
export type Candidate = {
  node: string; url: string; machine: string; agentId?:string; tls?: LocalTLS; verify: () => Promise<Evidence>;
};

const failed = (reason: string): Evidence => ({ ok: false, reason });
const invalid = 'Invalid agent inventory';
const identity = /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/;
function current(cert: X509Certificate, now: number) {
  return cert.validFromDate.getTime() <= now && now < cert.validToDate.getTime();
}

// The generic storage client masks unavailable grants. Pairing needs an explicit denial
// on the wire, even when the reported storage layout would prevent using a grant.
function evidence(raw: unknown, node: string, machine: string, leaf: X509Certificate): Evidence {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return failed(invalid);
  const r = raw as Record<string, unknown>;
  if (r.node !== node) return failed('Agent node mismatch');
  if (r.machine === undefined) return failed('Legacy agent has no machine identity');
  if (r.machine !== machine) return failed('Agent machine mismatch');
  if (r.protocol !== 1) return failed('Unsupported agent protocol');
  if (typeof r.version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(r.version)) return failed('Invalid agent version');
  if (r.inventoryOnly !== true || r.moves !== false || r.reads !== false ||
      !Array.isArray(r.models) || r.models.length) return failed('Inventory-only permissions required');
  if (['grants','repositories','downloads','modelDownloads','modelPlacement'].some(key => Object.hasOwn(r,key))) {
    return failed('Unexpected permissions in agent inventory');
  }
  if (!r.memory || typeof r.memory !== 'object' || Array.isArray(r.memory) ||
      !['host','container','unknown'].includes((r.memory as { scope: string }).scope)) return failed(invalid);
  if (r.truncated === true) return failed('Agent inventory truncated');
  const now = Date.now();
  if (!current(leaf, now)) return failed('Agent certificate expired or not yet valid');
  if (typeof r.at !== 'number' || !Number.isSafeInteger(r.at) || r.at < 0) return failed(invalid);
  if (now - r.at > 300000) return failed('Stale agent inventory');
  if (r.at - now > 30000) return failed('Agent clock ahead of console');
  try {
    const report = parseInventory(raw as Parameters<typeof parseInventory>[0], node);
    if (!identity.test(report.volume) || report.volume === node || report.kind === 'unknown' ||
        new Set(report.entries.map(e => e.repo.toLowerCase())).size !== report.entries.length) {
      return failed('Incomplete or ambiguous storage inventory');
    }
    return { ok: true, fingerprint: leaf.fingerprint256.replaceAll(':','').toLowerCase(),
      expires: leaf.validToDate.getTime(), version: r.version, at: report.at, scope: report.memory.scope,
      volume: report.volume, count: report.entries.length,
      ...(report.memory.scope === 'host' && report.memory.total && report.memory.free !== null &&
        report.memory.free <= report.memory.total ? {memoryTotal: report.memory.total} : {}) };
  } catch { return failed(invalid); }
}

function transportFailure(error: unknown): Evidence {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
  if (code === 'ABORT_ERR' || code === 'ETIMEDOUT') return failed('Agent verification timed out');
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return failed('Agent certificate name mismatch');
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return failed('Agent certificate expired or not yet valid');
  if (/CERT|TLS|SSL|ISSUER|SIGNATURE/.test(code)) return failed('Agent TLS authentication failed');
  return failed('Agent unavailable');
}

// Deliberately separate from Call and Binding. A candidate has no general RPC method,
// follows no redirects and can send only this node's inventory request.
function candidate(node: string, url: string, machine: string, origin: string,
    credentials: { ca: Buffer; cert: Buffer; key: Buffer }, agentId?:string): Candidate {
  createSecureContext(credentials);
  const client = new X509Certificate(credentials.cert);
  // Fail at startup on unreadable CA material as well as an invalid key pair.
  const roots = credentials.ca.toString('utf8').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  const certificates = roots ? roots.map(pem => new X509Certificate(pem)) : [new X509Certificate(credentials.ca)];
  // Earliest expiry in the configured trust bundle, independent of the selected chain.
  const tls = Object.freeze({ clientExpires: client.validToDate.getTime(),
    clientFingerprint: client.fingerprint256.replaceAll(':','').toLowerCase(),
    caExpires: Math.min(...certificates.map(c => c.validToDate.getTime())) });
  const destination = new URL('/v1/storage', origin);
  const body = JSON.stringify(agentId ? {machine,action:'telemetry'} : { node, action: 'inventory' });
  async function verify(): Promise<Evidence> {
    if (!current(client, Date.now())) return failed('Client certificate expired or not yet valid');
    return new Promise<Evidence>((resolve, reject) => {
      const req = https.request(destination, { ...credentials, method: 'POST', agent: false, rejectUnauthorized: true,
        signal: AbortSignal.timeout(10000), headers: { 'content-type': 'application/json' } }, res => {
        res.on('error', reject);
        const socket = res.socket as TLSSocket;
        const leaf = socket?.authorized && socket.getPeerX509Certificate();
        if (!leaf || res.statusCode !== 200) {
          resolve(failed(!leaf ? 'Agent TLS authentication failed' :
            agentId ? 'Agent refused telemetry. Check protocol and machine ID' : res.statusCode === 409 ? 'Agent refused inventory. Check node identity and storage' : 'Agent refused inventory'));
          res.destroy();
          return;
        }
        let bytes = 0;
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > (agentId?8192:512000)) {
            resolve(failed('Agent inventory too large'));
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const json = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
            const proof = agentId ? telemetry(JSON.parse(json),machine,agentId,leaf) : evidence(JSON.parse(json), node, machine, leaf);
            resolve(proof.ok ? { ...proof, ...tls } : proof);
          } catch { resolve(failed(invalid)); }
        });
      });
      req.on('error', reject);
      req.end(body);
    }).catch(transportFailure);
  }
  return Object.freeze({ node, url, machine, ...(agentId?{agentId}:{}), tls, verify });
}

export function enrollments(raw: unknown): Candidate[] {
  if (!Array.isArray(raw)) throw Error('Expected an enrollment list');
  const seen = new Set<string>();
  const endpoints = new Map<string,boolean>();
  return raw.map((entry, index) => {
    try {
      const standalone=entry && Object.hasOwn(entry,'agentId');
      const fields=[...(standalone?['agentId']:['node','url']),'machine','endpoint','ca','cert','key'];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
          Object.keys(entry).length !== fields.length ||
          fields.some(k => !Object.hasOwn(entry,k) || typeof entry[k] !== 'string' || !entry[k].trim())) throw Error();
      const { node, url, machine, endpoint, ca, cert, key } = entry;
      const origin = new URL(endpoint);
      if (!identity.test(machine) || origin.protocol!=='https:' || origin.port==='0' ||
          (endpoint!==origin.origin && endpoint!==origin.origin+'/') ||
          (endpoints.has(origin.origin) && (standalone || endpoints.get(origin.origin)))) throw Error();
      endpoints.set(origin.origin,standalone);
      if (standalone) {
        if (!validAgentId(entry.agentId) || seen.has('@'+machine) || seen.has('id:'+entry.agentId)) throw Error();
        seen.add('@'+machine);
        seen.add('id:'+entry.agentId);
      } else {
        if (!/^[a-z0-9-]{1,64}$/.test(node) || seen.has(node) || serverUrl(url)!==url || /[?#]/.test(url)) throw Error();
        seen.add(node);
      }
      return candidate(standalone?standaloneNode:node, standalone?'':url, machine, origin.origin, {
        ca: readFileSync(ca), cert: readFileSync(cert), key: readFileSync(key),
      },standalone?entry.agentId:undefined);
    } catch { throw Error('Invalid enrollment configuration or TLS files at index ' + index); }
  });
}

export const standaloneNode='@machine';
function telemetry(raw:unknown,machine:string,id:string,leaf:X509Certificate):Evidence {
  if (!raw || typeof raw!=='object' || Array.isArray(raw)) return failed(invalid);
  const r=raw as Record<string,unknown>, now=Date.now();
  if (!current(leaf,now)) return failed('Agent certificate expired or not yet valid');
  if (r.protocol!==2) return failed('Machine telemetry protocol required');
  if (r.machine!==machine || r.agentId!==id) return failed('Agent identity mismatch');
  if (typeof r.version!=='string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(r.version)) return failed(invalid);
  if (typeof r.scope!=='string' || !['host','vm','container','unknown'].includes(r.scope)) return failed('Invalid telemetry scope');
  if (r.inventoryOnly!==true || r.moves!==false || r.reads!==false || !Array.isArray(r.models) ||
      r.models.length || ['grants','downloads','repositories','modelDownloads','modelPlacement'].some(k=>Object.hasOwn(r,k)))
    return failed('Inventory-only permissions required');
  const windows=r.target==='win32-x64';
  if (Object.keys(r).length!==(windows?13:11) ||
      (windows && (typeof r.networkConfigured!=='boolean' || !['vm','host'].includes(r.scope)))) return failed(invalid);
  if (typeof r.at!=='number'|| !Number.isSafeInteger(r.at)||now-r.at>90000||r.at-now>30000)
    return failed('Stale telemetry or clock skew');
  const data=r.metrics as Record<string,unknown>;
  if (!data || typeof data!=='object' || Array.isArray(data) || Object.keys(data).length!==metrics.length) return failed(invalid);
  const values=emptyMetrics();
  for (const k of metrics) {
    const v=data[k];
    if (v===null) continue;
    if (r.scope==='unknown' || typeof v!=='number' || !Number.isFinite(v) || v<0 ||
        (['cpu','gpu','npu'].includes(k)?v>100:!Number.isSafeInteger(v)) ||
        ((windows || r.scope==='container') && ['gpu','gpuUsed','gpuTotal','npu','read','write'].includes(k))) return failed(invalid);
    values[k]=v;
  }
  if (windows && !r.networkConfigured && (values.rx!==null || values.tx!==null)) return failed(invalid);
  for (const [u,t] of [['ramUsed','ramTotal'],['gpuUsed','gpuTotal'],['diskUsed','diskTotal']] as const) {
    const used=values[u], total=values[t];
    if (total===0 || (used!==null && (total===null || used>total))) return failed(invalid);
  }
  return {ok:true,protocol:2,...(windows?{target:'win32-x64' as const,networkConfigured:r.networkConfigured as boolean}:{}),agentId:id,scope:r.scope,at:r.at,metrics:values,volume:'',count:0,
    fingerprint:leaf.fingerprint256.replaceAll(':','').toLowerCase(),expires:leaf.validToDate.getTime(),version:r.version};
}
