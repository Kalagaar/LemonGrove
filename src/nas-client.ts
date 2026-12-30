import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import https from 'node:https';
import { parseStatus } from './nas-status.ts';
import type { NasStatus } from './companion-status.ts';
import { createSecureContext, type TLSSocket } from 'node:tls';
import { exact, identifier, maxRepositories, mountLabels, type NasReport } from './nas-companion.ts';

export { nasRepoId, type NasPool, type NasRepository, type NasRoot, type NasReport } from './nas-companion.ts';
export type NasProvider = { applianceId:string; fetch:() => Promise<NasReport>; status?:() => Promise<NasStatus>; portal?:string };

export function nasFresh(report:NasReport, now = Date.now()) {
  const age = now-report.at;
  return Number.isSafeInteger(report.at) && report.at > 0 && age >= -30000 && age <= 300000;
}

function natural(n:unknown):n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}

function validate(raw:unknown, applianceId:string):NasReport {
  exact(raw,'applianceId protocol version at partial pools roots');
  const { roots, pools, version } = raw;
  if (raw.applianceId !== applianceId || raw.protocol !== 1 || typeof version !== 'string' ||
      !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version) || !natural(raw.at) || !raw.at || raw.at > 8640000000000000 ||
      !Array.isArray(roots) || !roots.length || roots.length > 16 ||
      !Array.isArray(pools) || !pools.length || pools.length > roots.length) throw Error();
  const ids = new Set<string>(), seen = new Set<string>(), datasets = new Map<string,string>();
  for (const pool of pools as unknown[]) {
    exact(pool,'poolId total free');
    if (!identifier(pool.poolId) || ids.has(pool.poolId) || pool.total !== null || pool.free !== null) throw Error();
    ids.add(pool.poolId);
  }
  let count = 0, partial = false;
  for (const entry of roots as unknown[]) {
    exact(entry,'rootId poolId datasetId protocols total free repositories skippedLinks partial error');
    const { rootId, poolId } = mountLabels(entry,datasets);
    const { total, free, repositories, skippedLinks, error } = entry;
    if (seen.has(rootId) || !ids.has(poolId) || !natural(skippedLinks) || skippedLinks > 2048+64*maxRepositories ||
        !Array.isArray(repositories) || (count += repositories.length) > maxRepositories ||
        !(error === null || error === 'unsafe' || error === 'unavailable' || error === 'limit' || error === 'incomplete') ||
        entry.partial !== (error !== null) || (skippedLinks && !entry.partial) ||
        !(total === null && free === null && entry.partial || natural(total) && total > 0 && natural(free) && free <= total) ||
        ((error === 'unsafe' || error === 'unavailable') && (total !== null || repositories.length))) throw Error();
    seen.add(rootId);
    partial ||= error !== null;
    const repos = new Set<string>();
    for (const item of repositories as unknown[]) {
      exact(item,'repoId revision');
      if (typeof item.repoId !== 'string' || !/^[a-f0-9]{64}$/.test(item.repoId) || repos.has(item.repoId) ||
          !(item.revision === null || typeof item.revision === 'string' && /^[a-f0-9]{40}$/.test(item.revision))) throw Error();
      repos.add(item.repoId);
    }
  }
  if (partial !== raw.partial || new Set(datasets.values()).size !== ids.size) throw Error();
  return raw as unknown as NasReport;
}

function provider(value:unknown, origins:Set<string>):NasProvider {
  const enabled = value != null && typeof value === 'object' && Object.hasOwn(value,'telemetry');
  const link = value != null && typeof value === 'object' && Object.hasOwn(value,'portal');
  exact(value, 'applianceId endpoint ca cert key' + (enabled ? ' telemetry' : '') + (link ? ' portal' : ''));
  if (enabled && typeof value.telemetry !== 'boolean') throw Error();
  const { applianceId, endpoint, ca, cert, key, portal } = value;
  if (link && (value.telemetry !== true || typeof portal !== 'string' ||
      !/^https:\/\/[a-zA-Z0-9.\[\]:-]+\/?$/.test(portal) || new URL(portal).port === '0')) throw Error();
  if (!identifier(applianceId) || typeof endpoint !== 'string' || typeof ca !== 'string' ||
      typeof cert !== 'string' || typeof key !== 'string' ||
      !/^https:\/\/[a-zA-Z0-9.\[\]:-]+\/?$/.test(endpoint)) throw Error();
  const url = new URL(endpoint);
  if (!url.hostname || url.port === '0' || origins.has(url.origin)) throw Error();
  origins.add(url.origin);
  const tls = { ca:readFileSync(ca), cert:readFileSync(cert), key:readFileSync(key) };
  new X509Certificate(tls.ca);
  new X509Certificate(tls.cert);
  createSecureContext(tls);

  const read = async (path:'/v1/inventory'|'/v1/status'):Promise<unknown> => {
    try {
      const body = await new Promise<Buffer>((resolve,reject) => {
        const request = https.request(new URL(path,url),{ ...tls, agent:false, rejectUnauthorized:true, minVersion:'TLSv1.2',
          method:'GET', signal:AbortSignal.timeout(10000) }, response => {
          response.on('error',reject);
          const limit = path === '/v1/inventory' ? 512000 : 32768;
          if (!(response.socket as TLSSocket).authorized || response.statusCode !== 200 ||
              response.headers['content-type']?.split(';')[0]?.trim() !== 'application/json' ||
              response.headers['content-encoding'] || Number(response.headers['content-length']) > limit) {
            reject();
            response.destroy();
            return;
          }
          let size = 0;
          const chunks:Buffer[] = [];
          response.on('data',(chunk:Buffer) => {
            if ((size += chunk.length) > limit) { reject(); response.destroy(); }
            else chunks.push(chunk);
          });
          response.on('end',() => response.complete ? resolve(Buffer.concat(chunks)) : reject());
        });
        request.on('error',reject);
        request.end();
      });
      return JSON.parse(new TextDecoder('utf-8',{ fatal:true }).decode(body));
    } catch { throw Error('NAS inventory unavailable or invalid'); }
  };
  const fetch = async () => {
    try { return validate(await read('/v1/inventory'),applianceId); }
    catch { throw Error('NAS inventory unavailable or invalid'); }
  };
  if (!value.telemetry) return Object.freeze({ applianceId, fetch });
  const status = async () => {
    try { return parseStatus(await read('/v1/status'),applianceId); }
    catch { throw Error('NAS status unavailable or invalid'); }
  };
  const origin = typeof portal === 'string' ? new URL(portal).origin : undefined;
  if (origin === url.origin) throw Error();
  return Object.freeze({ applianceId, fetch, status, ...(origin ? {portal:origin} : {}) });
}

export function nasProviders(raw: unknown):NasProvider[] {
  if (raw === undefined) return [];
  try {
    if (!Array.isArray(raw) || raw.length > 16) throw Error();
    const origins = new Set<string>();
    const providers = raw.map(entry => provider(entry,origins));
    if (new Set(providers.map(p => p.applianceId)).size !== providers.length) throw Error();
    return providers;
  } catch { throw Error('Invalid NAS provider configuration'); }
}
