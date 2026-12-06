import type { KV } from './kv';
import type { LatLng } from './geo';

// Field checks made without signal wait here (IndexedDB) and are sent when
// the phone is back online. Sending again is safe: the server keeps one
// verification per alert (last write wins), so a retry after a lost response
// cannot create a duplicate.

export type Verdict = 'confirmed' | 'false_alarm' | 'unsure';

export interface PendingCheck {
  clientId: string;
  alertId: string;
  verdict: Verdict;
  note?: string;
  by?: string;
  location?: LatLng;
  accuracyM?: number;
  /** One small photo from the spot (base64 JPEG). */
  photo?: string;
  createdAt: string;
  attempts: number;
  lastError?: string;
}

/** Outcome of one send attempt. retry=false → the server rejected it for good; drop it. */
export type SendResult = { ok: true } | { ok: false; retry: boolean; error: string };

const KEY = 'outbox';
const FAILED_KEY = 'outbox:failed';

const newClientId = () => `chk_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;

export async function pendingChecks(kv: KV): Promise<PendingCheck[]> {
  return (await kv.get<PendingCheck[]>(KEY)) ?? [];
}

export async function failedChecks(kv: KV): Promise<PendingCheck[]> {
  return (await kv.get<PendingCheck[]>(FAILED_KEY)) ?? [];
}

/** Queues a check. A newer check for the same alert replaces the older one (the ranger changed their mind). */
export async function enqueueCheck(
  kv: KV,
  check: Omit<PendingCheck, 'clientId' | 'attempts' | 'createdAt'> & { createdAt?: string },
): Promise<PendingCheck> {
  const item: PendingCheck = { ...check, clientId: newClientId(), attempts: 0, createdAt: check.createdAt ?? new Date().toISOString() };
  const rest = (await pendingChecks(kv)).filter((c) => c.alertId !== check.alertId);
  await kv.set(KEY, [...rest, item]);
  return item;
}

/** Maps an HTTP status to send/retry/drop. */
export function classifyStatus(status: number, error = `HTTP ${status}`): SendResult {
  if (status >= 200 && status < 300) return { ok: true };
  if (status === 401 || status === 403) return { ok: false, retry: true, error: 'Officer sign-in needed — sign in and it will be sent' };
  if (status === 408 || status === 429 || status >= 500) return { ok: false, retry: true, error };
  return { ok: false, retry: false, error }; // 400 bad input, 404 alert gone
}

/** What one flush did. `remaining` is the queue as it stands afterwards. */
export interface QueueFlush<T> { sent: T[]; dropped: T[]; remaining: T[] }
export type FlushResult = QueueFlush<PendingCheck>;

/** Anything waiting in a phone outbox. */
export interface Queued { attempts: number; lastError?: string }

export interface QueueKeys<T> {
  /** Where the queue is kept. */
  key: string;
  /** Where items the server refused for good are kept for review (last 20). */
  failedKey: string;
  idOf: (item: T) => string;
}

/** One run per store and queue: the "online" event and a reconnect often fire together. */
const running = new WeakMap<KV, Map<string, Promise<QueueFlush<any>>>>();

/**
 * Sends a queue in order. Stops at the first retryable failure (no signal,
 * server down, not signed in) so later items keep their order. Concurrent
 * calls share one run. When a caller's await returns, the run is over, so
 * calling again starts a new one (that run sees items queued meanwhile).
 */
export function flushQueue<T extends Queued>(kv: KV, keys: QueueKeys<T>, send: (item: T) => Promise<SendResult>): Promise<QueueFlush<T>> {
  let runs = running.get(kv);
  if (!runs) { runs = new Map(); running.set(kv, runs); }
  const current = runs.get(keys.key);
  if (current) return current as Promise<QueueFlush<T>>;
  const mine = runs;
  let run: Promise<QueueFlush<T>> | undefined;
  run = (async (): Promise<QueueFlush<T>> => {
    try {
      const queue = (await kv.get<T[]>(keys.key)) ?? [];
      const sent: T[] = [], dropped: T[] = [];
      let i = 0;
      for (; i < queue.length; i++) {
        const c = queue[i];
        let r: SendResult;
        try { r = await send(c); } catch (e) {
          // fetch() throws "Failed to fetch" / "NetworkError…" / a timeout when there is no connection
          const msg = (e as Error).message || '';
          r = { ok: false, retry: true, error: !msg || /fetch|network|abort|timeout/i.test(msg) ? 'no connection' : msg };
        }
        if (r.ok === true) { sent.push(c); continue; }
        if (!r.retry) { dropped.push({ ...c, lastError: r.error }); continue; }
        queue[i] = { ...c, attempts: c.attempts + 1, lastError: r.error };
        break;
      }
      // Re-read: an item may have been queued while we were sending
      const done = new Set([...sent, ...dropped].map(keys.idOf));
      const updated = new Map(queue.map((c) => [keys.idOf(c), c]));
      const remaining = ((await kv.get<T[]>(keys.key)) ?? []).filter((c) => !done.has(keys.idOf(c))).map((c) => updated.get(keys.idOf(c)) ?? c);
      await kv.set(keys.key, remaining);
      if (dropped.length) await kv.set(keys.failedKey, [...((await kv.get<T[]>(keys.failedKey)) ?? []), ...dropped].slice(-20));
      return { sent, dropped, remaining };
    } finally {
      if (mine.get(keys.key) === run) mine.delete(keys.key);
    }
  })();
  mine.set(keys.key, run);
  return run;
}

/**
 * Sends queued checks in order. Stops at the first retryable failure (no
 * signal, server down, not signed in) so later checks keep their order.
 * Concurrent calls share one run (the "online" event and a reconnect often fire together).
 */
export function flushOutbox(kv: KV, send: (c: PendingCheck) => Promise<SendResult>): Promise<FlushResult> {
  return flushQueue<PendingCheck>(kv, { key: KEY, failedKey: FAILED_KEY, idOf: (c) => c.clientId }, send);
}
