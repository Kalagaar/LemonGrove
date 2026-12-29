import { level, type Incident } from './incidents.ts';

export interface Route { enabled: boolean; nodes: string[]; minimum: 'info' | 'warning' | 'critical'; afterMinutes: number }
export type Notice = { event: 'opened' | 'resolved'; incident: Incident } | { event: 'test' };
export interface Destination {
  id: string;
  type: string;
  url: URL;
  headers: Record<string, string>;
  payload: (notice: Notice, escalated: boolean) => unknown;
}
export function parseRoute(input: Record<string, unknown>, known: string[]): Route {
  const { enabled, nodes, minimum, afterMinutes } = input;
  if (typeof enabled !== 'boolean' || !Array.isArray(nodes) || !nodes.every((id) => typeof id === 'string' && known.includes(id)) ||
      !['info', 'warning', 'critical'].includes(String(minimum)) || typeof minimum !== 'string' ||
      typeof afterMinutes !== 'number' || !Number.isInteger(afterMinutes) || afterMinutes < 0 || afterMinutes > 10080) {
    throw new Error('Choose a severity, valid servers and a delay of 0–10080 minutes');
  }
  return { enabled, nodes: [...new Set<string>(nodes)], minimum: minimum as Route['minimum'], afterMinutes };
}

export function accepts(route: Route, incident: Incident): boolean {
  const ranks = { info: 0, warning: 1, critical: 2 };
  return route.enabled && (!route.nodes.length || route.nodes.includes(incident.node)) && ranks[level(incident)] >= ranks[route.minimum];
}

function endpoint(raw: unknown): URL | undefined {
  if (typeof raw !== 'string') return;
  const url = URL.parse(raw);
  if (!url || url.username || url.password || url.hash) return;
  if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return url;
}

function destination(config: Record<string, unknown>): Destination {
  const { id, type, token, chatId, from, to, apiKey } = config;
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,40}$/.test(id) || typeof type !== 'string') throw new Error();
  let url = endpoint(config['url']);
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (type === 'telegram') {
    if (typeof token !== 'string' || !/^\d+:[a-zA-Z0-9_-]+$/.test(token) || typeof chatId !== 'string' || !chatId.trim()) throw new Error();
    url = new URL('https://api.telegram.org/bot' + token + '/sendMessage');
  } else if (type === 'email') {
    if (![from, to, apiKey].every((v) => typeof v === 'string' && v.trim() && !/[\r\n]/.test(v))) throw new Error();
    url = new URL('https://api.resend.com/emails');
    headers['authorization'] = 'Bearer ' + apiKey;
  } else if (!['webhook', 'slack', 'discord', 'teams'].includes(type)) throw new Error();
  if (!url) throw new Error();

  return { id, type, url, headers, payload: (notice, escalated) => {
    const event = escalated && notice.event === 'opened' ? 'escalated' : notice.event;
    if (type === 'webhook') return { source: 'Lemon Grove', t: Date.now(), ...notice, event };
    const title = 'Lemon Grove · ' + event.toUpperCase();
    const text = notice.event === 'test' ? title : (title + ' · ' + level(notice.incident).toUpperCase() +
      ' · ' + notice.incident.name + '\n' + notice.incident.message + '\nOpened ' +
      new Date(notice.incident.opened).toISOString()).slice(0, 1900);
    switch (type) {
      case 'email': return { from, to: [to], subject: title, text };
      case 'telegram': return { chat_id: chatId, text, link_preview_options: { is_disabled: true } };
      case 'discord': return { content: text, allowed_mentions: { parse: [] } };
      case 'slack': return { text: text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'), mrkdwn: false, unfurl_links: false };
      case 'teams': return { type: 'message', attachments: [{ contentType: 'application/vnd.microsoft.card.adaptive', content: {
        type: 'AdaptiveCard', version: '1.2', body: [{ type: 'TextBlock', wrap: true, text }] } }] };
      default: throw new Error('Unsupported channel');
    }
  } };
}

export function destinations(legacy?: string, raw?: string) {
  const channels: Destination[] = [];
  if (endpoint(legacy)) channels.push(destination({ id: 'default', type: 'webhook', url: legacy }));
  let invalid = 0;
  if (raw) {
    try {
      const entries: unknown = JSON.parse(raw);
      if (!Array.isArray(entries) || entries.length > 12) throw new Error();
      for (const entry of entries) {
        try {
          const channel = destination(entry);
          if (channel.id === 'default' || channels.some((c) => c.id === channel.id)) throw new Error();
          channels.push(channel);
        } catch { invalid++; }
      }
    } catch { invalid++; }
  }
  return { channels, invalid };
}
