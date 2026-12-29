import type { DatabaseSync } from 'node:sqlite';
import type { Destination, Notice } from './channels.ts';

interface Delivery {
  id: number;
  t: number;
  channel: string;
  type: string;
  event: 'test' | 'opened' | 'escalated' | 'resolved';
  incident: number | null;
  node: string | null;
  rule: string | null;
  model: string | null;
  status: number | null;
  attempt: number;
  who: string | null;
}

export const delivered = (status: number | null) => status !== null && status >= 200 && status < 300;
const latestFailure = `(d.status IS NULL OR d.status NOT BETWEEN 200 AND 299)
  AND NOT EXISTS (SELECT 1 FROM delivery WHERE id>d.id AND channel=d.channel AND type=d.type
    AND incident IS d.incident AND event=d.event)`;

/** Store only routing identifiers and outcomes, never credentials, messages or response bodies. */
export class DeliveryLog {
  #db: DatabaseSync;
  constructor(db: DatabaseSync) { this.#db = db; }

  record(channel: Destination, notice: Notice, delayed: boolean, status: number | null, who: string | null, testAttempt: number): void {
    const incident = notice.event === 'test' ? null : notice.incident;
    const event = delayed && notice.event === 'opened' ? 'escalated' : notice.event;
    const previous = incident?.id ? this.#db.prepare(
      'SELECT attempt FROM delivery WHERE incident=? AND channel=? AND type=? AND event=? ORDER BY id DESC LIMIT 1'
    ).get(incident.id, channel.id, channel.type, event) : null;
    this.#db.prepare(`INSERT INTO delivery(t,channel,type,event,incident,node,rule,model,status,attempt,who)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), channel.id, channel.type, event, incident?.id ?? null,
      incident?.node ?? null, incident?.rule ?? null, incident?.model ?? null, status,
      incident ? Number(previous?.['attempt'] ?? 0) + 1 : testAttempt, who);
  }

  last(channel: Destination) {
    const row = this.#db.prepare('SELECT t,status FROM delivery WHERE channel=? AND type=? ORDER BY id DESC LIMIT 1')
      .get(channel.id, channel.type) as { t: number; status: number | null } | undefined;
    return row ? { ...row, ok: delivered(row.status) } : null;
  }

  failed(id: number) {
    return this.#db.prepare(`SELECT * FROM delivery AS d WHERE id=? AND ${latestFailure}`).get(id) as unknown as Delivery | undefined;
  }

  list(before: number, channel = '', failures = false) {
    const rows = this.#db.prepare(`SELECT *, (${latestFailure}) AS latestFailure FROM delivery AS d WHERE id<? AND (?='' OR channel=?)
      AND (?=0 OR status IS NULL OR status NOT BETWEEN 200 AND 299) ORDER BY id DESC LIMIT 51`)
      .all(before, channel, channel, Number(failures)) as unknown as (Delivery & { latestFailure: number })[];
    return { items: rows.slice(0, 50).map((r) => ({ ...r, ok: delivered(r.status) })), more: rows.length > 50 };
  }
}
