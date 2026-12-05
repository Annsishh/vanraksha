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

export interface FlushResult { sent: PendingCheck[]; dropped: PendingCheck[]; remaining: PendingCheck[] }

const running = new WeakMap<KV, Promise<FlushResult>>();

/**
 * Sends queued checks in order. Stops at the first retryable failure (no
 * signal, server down, not signed in) so later checks keep their order.
 * Concurrent calls share one run (the "online" event and a reconnect often fire together).
 */
export function flushOutbox(kv: KV, send: (c: PendingCheck) => Promise<SendResult>): Promise<FlushResult> {
  const current = running.get(kv);
  if (current) return current;
  const run = (async (): Promise<FlushResult> => {
    const queue = await pendingChecks(kv);
    const sent: PendingCheck[] = [], dropped: PendingCheck[] = [];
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
    // Re-read: a check may have been queued while we were sending
    const done = new Set([...sent, ...dropped].map((c) => c.clientId));
    const updated = new Map(queue.map((c) => [c.clientId, c]));
    const remaining = (await pendingChecks(kv)).filter((c) => !done.has(c.clientId)).map((c) => updated.get(c.clientId) ?? c);
    await kv.set(KEY, remaining);
    if (dropped.length) await kv.set(FAILED_KEY, [...(await failedChecks(kv)), ...dropped].slice(-20));
    return { sent, dropped, remaining };
  })();
  running.set(kv, run);
  return run.finally(() => running.delete(kv));
}
