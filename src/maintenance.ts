import { randomUUID } from 'node:crypto';

export interface MaintenanceWindow {
  id: string;
  start: number;
  minutes: number;
  repeat: 'once' | 'daily' | 'weekly';
  zone: string;
  note: string;
}
export interface Occurrence { start: number; end: number }
const DAY = 86_400_000;
const MINUTE = 60_000;
const cache = new WeakMap<MaintenanceWindow, { from: number; current: Occurrence }>();

function formatter(zone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', { timeZone: zone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
}

/** Encode local calendar fields on a neutral timeline for day arithmetic. */
function localMinute(f: Intl.DateTimeFormat, t: number): number {
  const p = Object.fromEntries(f.formatToParts(t).map(({ type, value }) => [type, Number(value)]));
  return Date.UTC(p['year']!, p['month']! - 1, p['day']!, p['hour']!, p['minute']!);
}

/** Check offsets on either side of a transition. Skip nonexistent times and take
 * the first occurrence of a repeated local time. No dependency on the host zone. */
function instant(f: Intl.DateTimeFormat, local: number): number | undefined {
  for (const probe of [local - DAY, local + DAY]) {
    const candidate = local - (localMinute(f, probe) - probe);
    if (localMinute(f, candidate) === local) return candidate;
  }
  return undefined;
}

/** The active occurrence, otherwise the next one. Intervals include start and exclude end. */
export function occurrence(w: MaintenanceWindow, now: number): Occurrence | undefined {
  const length = w.minutes * MINUTE;
  if (now < w.start + length) return { start: w.start, end: w.start + length };
  if (w.repeat === 'once') return;
  const hit = cache.get(w);
  if (hit && now >= hit.from && now < hit.current.end) return hit.current;
  const f = formatter(w.zone);
  const first = localMinute(f, w.start);
  const period = w.repeat === 'daily' ? DAY : 7 * DAY;
  const index = Math.floor((localMinute(f, now) - first) / period);
  for (let i = Math.max(1, index - 1); i <= index + 3; i++) {
    const start = instant(f, first + period * i);
    if (start === undefined || start + length <= now) continue;
    const current = { start, end: start + length };
    cache.set(w, { from: now, current });
    return current;
  }
  return undefined;
}

export function maintenanceState(windows: MaintenanceWindow[], now: number) {
  let until: number | null = null;
  let next: number | null = null;
  for (const w of windows) {
    const current = occurrence(w, now);
    if (!current) continue;
    if (current.start <= now) until = Math.max(until ?? 0, current.end);
    const boundary = current.start <= now ? current.end : current.start;
    next = Math.min(next ?? Infinity, boundary);
  }
  return { until, next };
}

export function changeWindows(windows: MaintenanceWindow[], input: Record<string, unknown>, now: number) {
  const action = input['action'];
  const kept = windows.filter((w) => occurrence(w, now));
  if (action === 'remove') {
    const target = kept.find((w) => w.id === input['id']);
    if (!target) throw new Error('This window is no longer scheduled. Refresh the list');
    return { windows: kept.filter((w) => w !== target), change: 'Cancelled maintenance ' + describe(target) };
  }
  if (action === 'end') {
    if (!maintenanceState(kept, now).until) throw new Error('No maintenance is active on this server');
    const remaining = kept.flatMap((w) => {
      const current = occurrence(w, now)!;
      if (current.start > now) return [w];
      const next = occurrence(w, current.end);
      return next ? [{ ...w, start: next.start }] : [];
    });
    return { windows: remaining, change: 'Ended current maintenance' };
  }
  if (action !== 'start' && action !== 'schedule') throw new Error('Unknown maintenance action');
  if (kept.length >= 50) throw new Error('No more than 50 maintenance windows per server');
  const start = action === 'start' ? now : input['start'];
  const repeat = action === 'start' ? 'once' : input['repeat'] ?? 'once';
  const zone = input['zone'] ?? 'UTC';
  const minutes = input['minutes'];
  const note = input['note'] ?? '';
  if (typeof start !== 'number' || !Number.isSafeInteger(start) || start < now || start > 253402300799999 ||
      (action === 'schedule' && start % MINUTE !== 0)) throw new Error('Choose a future start date and time');
  if (repeat !== 'once' && repeat !== 'daily' && repeat !== 'weekly') throw new Error('Unknown recurrence');
  const max = repeat === 'daily' ? 23 * 60 : repeat === 'weekly' ? 167 * 60 : 7 * 1440;
  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 1 || minutes > max) {
    throw new Error('Duration must be between 1 and ' + max + ' whole minutes');
  }
  if (typeof zone !== 'string' || zone.length > 100) throw new Error('Invalid time zone');
  try { formatter(zone); } catch { throw new Error('Invalid time zone'); }
  if (typeof note !== 'string' || note.length > 120 || /[\r\n]/.test(note)) throw new Error('Use a note of up to 120 characters');
  const w: MaintenanceWindow = { id: randomUUID(), start, minutes, repeat, zone, note: note.trim() };
  return { windows: [...kept, w], change: (action === 'start' ? 'Started maintenance ' : 'Scheduled maintenance ') + describe(w) };
}

function describe(w: MaintenanceWindow): string {
  return new Date(w.start).toISOString() + ' (' + w.zone + '), ' + w.minutes + ' min, ' + w.repeat + (w.note ? ' · ' + w.note : '');
}
