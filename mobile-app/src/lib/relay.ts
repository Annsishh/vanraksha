import type { KV } from './kv';
import type { FieldAlert } from './alerts';
import type { PendingCheck } from './outbox';
import { alertPayload, checkPayload, makeEnvelope, type AlertPayload, type CheckPayload, type Envelope } from './transfer';

// ---------------------------------------------------------------------------
// Phone side of airplane-mode transfer.
//  · packets from what the phone has (an alert, or a check waiting for signal)
//  · a received alert joins the feed, marked "via airplane transfer"
//  · a received check waits in the relay outbox and is uploaded to
//    /api/field/transfer when this phone has signal (like the check outbox)
// ---------------------------------------------------------------------------

/** Shorter frames than the 700-character maximum: easier to read off a screen with a phone camera. */
export const PHONE_FRAME_CHARS = 360;

/** The ranger's name typed in the field-check form (same key as AlertDetail). */
export const NAME_KEY = 'canopywatch.field.name';
/** How this phone signs the packets it passes on: "Phone of Ravi". */
export function deviceLabel(): string {
  try {
    const n = localStorage.getItem(NAME_KEY)?.trim();
    return n ? `Phone of ${n}` : 'Ranger phone';
  } catch { return 'Ranger phone'; }
}

/**
 * Demo only: while on, this phone changes one character of every check it
 * uploads for another phone, to show the control room refusing a packet
 * altered in transit. Off by default; the header shows a red chip while on.
 */
const DEMO_CORRUPT_KEY = 'canopywatch.field.demoCorrupt';
export function demoCorruptOn(): boolean {
  try { return localStorage.getItem(DEMO_CORRUPT_KEY) === '1'; } catch { return false; }
}
export function setDemoCorrupt(on: boolean) {
  try { if (on) localStorage.setItem(DEMO_CORRUPT_KEY, '1'); else localStorage.removeItem(DEMO_CORRUPT_KEY); } catch { /* private mode */ }
}

const RELAY_KEY = 'relay';
const RELAY_FAILED_KEY = 'relay:failed';
const VIA_KEY = 'viaTransfer';

/** An alert as a packet, with small before/after thumbnails when the phone has them. */
export function alertEnvelope(a: FieldAlert, from: string, now = new Date(), images?: { before?: string | null; after?: string | null }): Envelope<AlertPayload> {
  return makeEnvelope('alert', alertPayload(a, images), from, now);
}

/**
 * A check waiting for signal, sealed as a packet. The transfer id is the
 * check's own id, so passing it on twice (or to two phones) still uploads once.
 */
export function checkEnvelope(c: PendingCheck, from: string): Envelope<CheckPayload> {
  const payload = checkPayload({
    alertId: c.alertId, verdict: c.verdict, note: c.note, by: c.by,
    lat: c.location?.lat, lng: c.location?.lng, accuracyM: c.accuracyM, at: c.createdAt, photo: c.photo,
  });
  return makeEnvelope('check', payload, from, new Date(c.createdAt), c.clientId);
}

/** The alert from a received packet, ready to merge into the phone's feed. */
export function receivedAlert(env: Envelope<AlertPayload>): FieldAlert {
  const a = env.payload.alert;
  return { ...a, dedupKey: `transfer:${a.id}` };
}

export async function markViaTransfer(kv: KV, alertId: string) {
  const ids = (await kv.get<string[]>(VIA_KEY)) ?? [];
  if (!ids.includes(alertId)) await kv.set(VIA_KEY, [...ids, alertId].slice(-200));
}
export const viaTransferIds = async (kv: KV) => (await kv.get<string[]>(VIA_KEY)) ?? [];

// ── relay outbox ─────────────────────────────────────────────────────────────

export interface RelayItem {
  envelope: Envelope<CheckPayload>;
  receivedAt: string;
  attempts: number;
  lastError?: string;
}

export type RelayResult = { ok: true; duplicate?: boolean } | { ok: false; retry: boolean; error: string };

export const pendingRelays = async (kv: KV) => (await kv.get<RelayItem[]>(RELAY_KEY)) ?? [];
export const failedRelays = async (kv: KV) => (await kv.get<RelayItem[]>(RELAY_FAILED_KEY)) ?? [];

/** Queues a received check (once per transfer id). */
export async function enqueueRelay(kv: KV, envelope: Envelope<CheckPayload>, now = new Date()): Promise<RelayItem[]> {
  const list = await pendingRelays(kv);
  if (list.some((r) => r.envelope.id === envelope.id)) return list;
  const next = [...list, { envelope, receivedAt: now.toISOString(), attempts: 0 }];
  await kv.set(RELAY_KEY, next);
  return next;
}

/** 409 = someone already uploaded this transfer: done. 422 = altered: drop. */
export function classifyRelayStatus(status: number, error = `HTTP ${status}`): RelayResult {
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 409) return { ok: true, duplicate: true };
  if (status === 401 || status === 403) return { ok: false, retry: true, error: 'Officer sign-in needed — sign in and it will be sent' };
  if (status === 408 || status === 429 || status >= 500) return { ok: false, retry: true, error };
  return { ok: false, retry: false, error };
}

export interface RelayFlushResult { sent: RelayItem[]; dropped: RelayItem[]; remaining: RelayItem[] }

const relayRuns = new WeakMap<KV, Promise<unknown>>();

/**
 * Uploads queued checks in order; stops at the first retryable failure (no signal, server down).
 * Calls run one after another, never side by side: a packet received while a reconnect is
 * flushing must not be uploaded twice (a refused one would be logged twice), and each run
 * re-reads the queue, so a check that arrived meanwhile is picked up by the next run.
 */
export function flushRelays(kv: KV, send: (r: RelayItem) => Promise<RelayResult>): Promise<RelayFlushResult> {
  const run = (relayRuns.get(kv) ?? Promise.resolve()).catch(() => {}).then(() => flushRelaysOnce(kv, send));
  relayRuns.set(kv, run);
  return run;
}

async function flushRelaysOnce(kv: KV, send: (r: RelayItem) => Promise<RelayResult>): Promise<RelayFlushResult> {
  const queue = await pendingRelays(kv);
  const sent: RelayItem[] = [], dropped: RelayItem[] = [];
  let k = 0;
  for (; k < queue.length; k++) {
    const item = queue[k];
    let r: RelayResult;
    try { r = await send(item); } catch (e) {
      const msg = (e as Error).message || '';
      r = { ok: false, retry: true, error: !msg || /fetch|network|abort|timeout/i.test(msg) ? 'no connection' : msg };
    }
    if (r.ok === true) { sent.push(item); continue; }
    if (!r.retry) { dropped.push({ ...item, lastError: r.error }); continue; }
    queue[k] = { ...item, attempts: item.attempts + 1, lastError: r.error };
    break;
  }
  const done = new Set([...sent, ...dropped].map((r) => r.envelope.id));
  const updated = new Map(queue.map((r) => [r.envelope.id, r]));
  // Re-read: a check may have been received while we were sending
  const remaining = (await pendingRelays(kv)).filter((r) => !done.has(r.envelope.id)).map((r) => updated.get(r.envelope.id) ?? r);
  await kv.set(RELAY_KEY, remaining);
  if (dropped.length) await kv.set(RELAY_FAILED_KEY, [...(await failedRelays(kv)), ...dropped].slice(-20));
  return { sent, dropped, remaining };
}
