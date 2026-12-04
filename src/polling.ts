// Decides what the dashboard should do with each /api/history poll response.
// Every path ends in a terminal state, so the spinner can't run forever.

export const POLL_INTERVAL_MS = 3000;
/** Give up after this long without a 'done'/'failed' record. */
export const POLL_TIMEOUT_MS = 3 * 60 * 1000;

export type PollDecision =
  | { kind: 'continue'; status: 'queued' | 'processing' | 'unknown' }
  | { kind: 'done'; record: any }
  | { kind: 'failed'; error: string };

export function interpretPoll(
  response: { status: number; data: any } | { networkError: string },
  startedAt: number,
  now: number
): PollDecision {
  const timedOut = now - startedAt > POLL_TIMEOUT_MS;
  const timeoutError = {
    kind: 'failed' as const,
    error: `No result after ${Math.round(POLL_TIMEOUT_MS / 60000)} minutes. Check the server logs.`,
  };

  if ('networkError' in response) {
    return timedOut ? timeoutError : { kind: 'continue', status: 'unknown' };
  }

  const data = response.data;
  if (response.status === 200 && data?.status === 'done') return { kind: 'done', record: data };
  if (response.status === 200 && data?.status === 'failed') {
    return { kind: 'failed', error: data.error || 'Processing failed' };
  }
  if (timedOut) return timeoutError;

  if (response.status === 200 && (data?.status === 'queued' || data?.status === 'processing')) {
    return { kind: 'continue', status: data.status };
  }
  // 404 (not written yet) or a transient 5xx — keep trying until the timeout
  return { kind: 'continue', status: 'unknown' };
}
