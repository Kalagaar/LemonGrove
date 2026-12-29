import { statfsSync, statSync } from 'node:fs';
import { schemaVersion } from './migrations.ts';
import type { Fleet } from './collector.ts';
import type { Snapshots } from './snapshots.ts';

export function ready(fleet: Fleet, database = fleet.store.ready()): boolean {
  return fleet.running && !fleet.stopping && database;
}

function storage(path: string) {
  if (path === ':memory:') return null;
  try {
    const disk = statfsSync(path);
    let bytes = statSync(path).size;
    bytes += statSync(path + '-wal', { throwIfNoEntry: false })?.size ?? 0;
    return { bytes, free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize };
  } catch { return null; }
}

export function diagnostics(fleet: Fleet, snapshots: Snapshots) {
  const { rss, heapUsed } = process.memoryUsage();
  const database = fleet.store.ready();
  return {
    database, schemaVersion, storage: storage(fleet.store.path), memoryOnly: fleet.store.path === ':memory:',
    uptime: Math.floor(process.uptime()), rss, heapUsed, node: process.version,
    running: fleet.running, ready: ready(fleet, database), backups: database ? snapshots.status() : null,
    collectors: fleet.nodes.map((n) => ({
      id: n.state.id, name: n.state.name, lastSuccess: n.state.lastSeen, ...n.readings,
    })),
  };
}
