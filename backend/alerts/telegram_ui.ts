import type { AlertAck, Verification } from '../store';
import type { Coords } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Telegram inline keyboards. Every alert (and citizen report) posted to the
// rangers' group carries buttons, so a ranger answers from the chat itself:
//   ✅ Confirmed · ❌ False alarm · ❔ Unsure   → field verification (precision)
//   🚶 On my way                               → acknowledgement (stops escalation)
//   🗺 Directions · 📄 Full report              → links
// callback_data is "cw|<a|r>|<action>|<id>" (Telegram allows 64 bytes).
// ---------------------------------------------------------------------------

export type CallbackKind = 'alert' | 'report';
export type CallbackAction = 'confirmed' | 'false_alarm' | 'unsure' | 'on_my_way' | 'noop';

const ACTION_CODE: Record<CallbackAction, string> = { confirmed: 'c', false_alarm: 'f', unsure: 'u', on_my_way: 'w', noop: 'n' };
const CODE_ACTION = Object.fromEntries(Object.entries(ACTION_CODE).map(([k, v]) => [v, k])) as Record<string, CallbackAction>;
const ID = /^[A-Za-z0-9_-]{1,48}$/;

export interface InlineButton { text: string; callback_data?: string; url?: string }
export type InlineKeyboard = InlineButton[][];

export function callbackData(kind: CallbackKind, action: CallbackAction, id: string): string {
  return `cw|${kind === 'alert' ? 'a' : 'r'}|${ACTION_CODE[action]}|${id}`;
}

export function parseCallback(data: unknown): { kind: CallbackKind; action: CallbackAction; id: string } | null {
  if (typeof data !== 'string') return null;
  const [p, k, a, id] = data.split('|');
  if (p !== 'cw' || (k !== 'a' && k !== 'r') || !CODE_ACTION[a] || !ID.test(id ?? '')) return null;
  return { kind: k === 'a' ? 'alert' : 'report', action: CODE_ACTION[a], id };
}

/** Telegram rejects URL buttons that point at localhost / private hosts. */
export function publicBase(raw = process.env.PUBLIC_URL): string | null {
  const v = raw?.trim().replace(/\/+$/, '');
  if (!v || /^your_|_here$/.test(v) || !/^https?:\/\//.test(v)) return null;
  const host = v.replace(/^https?:\/\//, '').split(/[/:]/)[0];
  if (host === 'localhost' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || !host.includes('.')) return null;
  return v;
}

export const directionsUrl = (c: Coords) =>
  `https://www.google.com/maps/dir/?api=1&destination=${c.lat.toFixed(5)},${c.lng.toFixed(5)}`;

/** Indian time for chat messages: "10:31". */
export const istTime = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

const VERDICT_LINE: Record<Verification['verdict'], string> = {
  confirmed: '✅ Confirmed on the ground', false_alarm: '❌ False alarm', unsure: '❔ Could not tell',
};

/** Buttons for one alert or report, reflecting what has happened so far. */
export function actionKeyboard(target: { kind: CallbackKind; id: string; coords: Coords; aoi_id?: string },
  state: { ack?: AlertAck; verification?: Verification } = {}, base = publicBase()): InlineKeyboard {
  const rows: InlineKeyboard = [];
  const { kind, id } = target;
  if (state.verification) {
    const v = state.verification;
    rows.push([{ text: `${VERDICT_LINE[v.verdict]}${v.by ? ` · ${v.by}` : ''} · ${istTime(v.at)}`.slice(0, 60), callback_data: callbackData(kind, 'noop', id) }]);
  } else {
    rows.push([
      { text: '✅ Confirmed', callback_data: callbackData(kind, 'confirmed', id) },
      { text: '❌ False alarm', callback_data: callbackData(kind, 'false_alarm', id) },
      { text: '❔ Unsure', callback_data: callbackData(kind, 'unsure', id) },
    ]);
    if (kind === 'alert') {
      rows.push([state.ack
        ? { text: `🚶 ${state.ack.by} on the way · ${istTime(state.ack.at)}`.slice(0, 60), callback_data: callbackData(kind, 'noop', id) }
        : { text: '🚶 On my way', callback_data: callbackData(kind, 'on_my_way', id) }]);
    }
  }
  const links: InlineButton[] = [{ text: '🗺 Directions', url: directionsUrl(target.coords) }];
  if (base && target.aoi_id) links.push({ text: '📄 Full report', url: `${base}/#/app/area/${target.aoi_id}` });
  rows.push(links);
  return rows;
}

/** "Ravi (@ravi_k)" from a Telegram user. */
export function displayName(from: { first_name?: string; last_name?: string; username?: string } | undefined): string {
  if (!from) return 'Telegram user';
  const name = [from.first_name, from.last_name].filter(Boolean).join(' ').trim() || from.username || 'Telegram user';
  return (from.username && name !== from.username ? `${name} (@${from.username})` : name).slice(0, 60);
}

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
