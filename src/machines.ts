import { randomUUID } from 'node:crypto';
import type { Fleet, NodeCollector } from './collector.ts';
import { inspectAgent, type Binding } from './agent-client.ts';
import type { Candidate, Evidence } from './enrollment.ts';
import { timely } from './intelligence.ts';
import { Refused } from './settings.ts';

type Input = Record<string, unknown>;
type Link = { node: string; endpoint: string };
type Proof = Extract<Evidence, { ok: true }>;
type Pair = { node: string; fingerprint: string; version: string; pairedAt: number };
type Machine = {
  id: string; name: string; kind: string; os: string; parent: string;
  links: Link[]; pair?: Pair;
};
type Registry = { revision: number; rows: Machine[] };
type Review = { id: string; machine: string; revision: number; node: string; proof: Proof; until: number };
const key = 'machineRegistry';

function text(value: unknown, pattern: RegExp, field: string) {
  if (typeof value !== 'string' || value !== value.trim() || !pattern.test(value)) throw new Refused('Check ' + field);
  return value;
}
function requireRow(rows: Machine[], id: unknown) {
  const row = rows.find(m => m.id === id);
  if (!row) throw new Refused('Select a registered machine');
  return row;
}
function current(n: NodeCollector, link: Link) {
  return !n.retired && n.state.id === link.node && n.endpointId === link.endpoint;
}
function validate(fleet: Fleet, rows: Machine[], input: Input): Machine {
  const id = text(input.id,/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,63}$/,'the machine ID');
  const name = text(input.name,/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,63}$/u,'the machine name');
  const os = text(input.os,/^(Linux|Windows|Other)$/,'the operating system');
  const kind = text(input.kind,/^(bare-metal|lxc|container|vm)$/,'the machine type');
  const parent = input.parent ?? '';
  if (typeof parent !== 'string') throw new Refused('Check the parent host');
  if (parent && (parent === id || kind === 'bare-metal' || requireRow(rows,parent).kind !== 'bare-metal')) {
    throw new Refused('Select a different physical host');
  }
  if (kind === 'lxc' && os !== 'Linux') throw new Refused('LXC requires Linux');
  if (rows.some(m => m.id !== id && m.name.toLowerCase() === name.toLowerCase())) throw new Refused('Duplicate machine name');
  if (kind !== 'bare-metal' && rows.some(m => m.parent === id)) throw new Refused('Detach this host’s guests first');
  if (!Array.isArray(input.links) || input.links.length > 100) throw new Refused('Invalid instance list');
  const used = new Set(rows.filter(r => r.id !== id).flatMap(r => r.links.map(l => l.node)));
  const endpoints = new Set(rows.filter(r => r.id !== id).flatMap(r => r.links.map(l => l.endpoint)));
  const links = input.links.map((item: Link) => {
    if (!item || !fleet.nodes.some(n => current(n,item))) throw new Refused('Instance changed. Refresh machines');
    if (used.has(item.node) || endpoints.has(item.endpoint)) throw new Refused('Instance or endpoint already linked');
    used.add(item.node);
    endpoints.add(item.endpoint);
    return { node: item.node, endpoint: item.endpoint };
  });
  return { id,name,os,kind,parent,links };
}

// This registry grants no model operations. Static bindings stay entirely outside the pairing lifecycle.
export class Machines {
  #fleet: Fleet;
  #static: Binding[];
  #candidates: Candidate[];
  #reviews = new Map<string, Review>();
  #busy = new Set<string>();

  constructor(fleet: Fleet, bindings: Binding[] = [], candidates: Candidate[] = []) {
    this.#fleet = fleet;
    this.#static = bindings;
    this.#candidates = candidates;
  }

  #read(): Registry { return this.#fleet.store.setting<Registry>(key) ?? {revision:0, rows:[]}; }

  #snapshot() {
    const {revision,rows} = this.#read();
    const instances = this.#fleet.nodes.map(n => {
      const node = n.state.id;
      const binding = this.#static.find(b => b.node === node);
      const candidate = this.#candidates.find(c => c.node === node && n.matches(c.url));
      return { node, endpoint:n.endpointId, name:n.state.name, kind:n.state.machine, online:n.fresh,
        production:!!n.state.production, reserved:!!binding,
        legacy:!!binding?.call && n.matches(binding.url), candidate:binding ? null : candidate?.machine ?? null };
    });
    const changes = this.#fleet.store.changes(200).filter(c => c.what.startsWith('Machine registry ')).slice(0,30);
    return {revision,rows,instances,changes};
  }

  #save(state: Registry, what: string, who: string) {
    if (state.rows.length > 100 || Buffer.byteLength(JSON.stringify(state.rows)) > 60000) throw new Refused('Machine registry full');
    state.revision++;
    this.#fleet.store.saveSettings({[key]:state},Date.now(),[`Machine registry ${state.revision} · ${what}`],who);
    this.#reviews.clear();
    return this.#snapshot();
  }

  #target(row: Machine, node: unknown) {
    const link = row.links.find(l => l.node === node);
    const n = link && this.#fleet.nodes.find(n => current(n,link));
    if (!n) throw new Refused('Refresh the linked instance');
    if (this.#static.some(b => b.node === node || n.matches(b.url))) throw new Refused('Existing bindings are managed outside this registry');
    if (n.state.production) throw new Refused('Production instance protected');
    const candidate = this.#candidates.find(c => c.node === node && n.matches(c.url) && c.machine === row.id);
    if (!candidate) throw new Refused('No matching enrollment configuration. Check machine ID and server address');
    return {candidate,n};
  }

  async #exclusive<T>(node: string, run: () => Promise<T>) {
    if (this.#busy.has(node)) throw new Refused('A check is already running');
    this.#busy.add(node);
    try { return await run(); }
    finally { this.#busy.delete(node); }
  }

  async #legacy(input: Input) {
    const n = this.#fleet.nodes.find(n => n.state.id === input.node && n.endpointId === input.endpoint);
    const call = n && this.#static.find(b => b.node === input.node && n.matches(b.url))?.call;
    if (!n || !call) throw new Refused('No matching static agent');
    return this.#exclusive(n.state.id, async () => {
      const report = await inspectAgent(call,n.state.id).catch(() => null);
      if (!this.#fleet.nodes.includes(n) || n.retired || input.endpoint !== n.endpointId) throw new Refused('Instance changed');
      if (!report) throw new Refused('Inventory unavailable');
      if (!timely(report) || report.truncated || report.kind === 'unknown') throw new Refused('Stale or incomplete inventory');
      return {at:report.at, scope:report.memory.scope, volume:report.volume, count:report.entries.length};
    });
  }

  async request(input: Input, session: string, who: string, authorized = () => true) {
    if (!authorized()) throw new Refused('Administrator session ended');
    if (input.action === 'list') return this.#snapshot();
    if (input.action === 'legacy') return this.#legacy(input);
    const state = this.#read();
    if (input.revision !== state.revision) throw new Refused('Machine registry changed. Refresh machines');
    if (input.action === 'add' || input.action === 'edit') {
      const record = validate(this.#fleet,state.rows,input);
      const existing = state.rows.find(m => m.id === record.id);
      if (input.action === 'edit') {
        if (!existing || existing.pair) throw new Refused('Select an unpaired machine to edit');
        Object.assign(existing,record);
      } else {
        if (existing) throw new Refused('Machine ID already registered');
        state.rows.push(record);
      }
      return this.#save(state,`${input.action} ${record.id}`,who);
    }
    const row = requireRow(state.rows,input.id);
    if (input.action === 'remove') {
      if (row.pair || state.rows.some(m => m.parent === row.id)) throw new Refused('Detach agent or guests first');
      state.rows = state.rows.filter(m => m !== row);
      return this.#save(state,'remove '+row.id,who);
    }
    if (input.action === 'unpair' && row.pair) {
      delete row.pair;
      return this.#save(state,'forget pairing '+row.id,who);
    }
    const action = input.action;
    if (action !== 'inspect' && action !== 'verify' && action !== 'confirm') throw new Refused('Invalid machine action');
    if (action === 'inspect' ? !row.pair || row.pair.node !== input.node : row.pair) throw new Refused('Check pairing status');
    const {candidate,n} = this.#target(row,input.node);
    const review = this.#reviews.get(session);
    if (action !== 'inspect') this.#reviews.delete(session);
    if (action === 'confirm' && (!review || input.ticket !== review.id || review.node !== input.node ||
        review.machine !== row.id || review.revision !== state.revision || review.until <= Date.now() ||
        input.inventoryOnly !== true)) throw new Refused('Verify again and confirm inventory only');
    return this.#exclusive(candidate.node,async () => {
      const proof = await candidate.verify().catch(() => { throw new Refused('Agent unavailable'); });
      if (!proof.ok) throw new Refused(proof.reason);
      if (!authorized() || this.#read().revision !== state.revision || this.#target(row,input.node).n !== n) {
        throw new Refused('Machine or session changed. Verify again');
      }
      if (row.pair && (row.pair.fingerprint !== proof.fingerprint || row.pair.version !== proof.version)) {
        throw new Refused('Paired identity changed. Check the certificate and protocol');
      }
      if (state.rows.some(r => r !== row && r.pair?.fingerprint === proof.fingerprint)) {
        throw new Refused('Certificate already paired to another machine');
      }
      if (action === 'inspect') return proof;
      if (action === 'verify') {
        const until = Math.min(Date.now()+120000,proof.expires);
        const ticket = randomUUID();
        for (const [k,v] of this.#reviews) if (v.until <= Date.now()) this.#reviews.delete(k);
        this.#reviews.set(session,{id:ticket,machine:row.id,revision:state.revision,node:candidate.node,proof,until});
        return {ticket,until,proof};
      }
      if (!review || review.until <= Date.now() || review.proof.fingerprint !== proof.fingerprint ||
          review.proof.version !== proof.version || review.proof.scope !== proof.scope || review.proof.volume !== proof.volume) {
        throw new Refused('Evidence changed. Verify again');
      }
      row.pair = {node:candidate.node,fingerprint:proof.fingerprint,version:proof.version,pairedAt:Date.now()};
      return this.#save(state,`pair ${row.id} with ${candidate.node} for inventory only`,who);
    });
  }
}
