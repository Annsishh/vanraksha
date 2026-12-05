import type { HttpClient } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Retries for rate limits and brief outages. Planetary Computer answers HTTP
// 429 when many tiles are screened at once (three parallel district runs got
// 123–242 "429" tiles each); retrying with backoff — honouring Retry-After —
// turns those into slower successes instead of failed tiles.
// ---------------------------------------------------------------------------

const RETRY_STATUSES = new Set([429, 502, 503, 504]);

export interface RetryOptions {
  /** Retries after the first attempt (default 3). */
  retries?: number;
  /** First backoff (ms); doubles each retry, with a little jitter. */
  baseMs?: number;
  /** Longest single wait, even if Retry-After asks for more. */
  maxWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const statusOf = (err: any): number | undefined => err?.response?.status;

function waitFor(err: any, attempt: number, o: Required<Omit<RetryOptions, 'sleep'>>): number {
  const header = err?.response?.headers?.['retry-after'];
  const asked = header != null && Number.isFinite(Number(header)) ? Number(header) * 1000 : null;
  const backoff = o.baseMs * 2 ** attempt * (1 + Math.random() * 0.2);
  return Math.min(o.maxWaitMs, asked ?? backoff);
}

export function retryingHttp(http: HttpClient, opts: RetryOptions = {}): HttpClient {
  const o = { retries: opts.retries ?? 3, baseMs: opts.baseMs ?? 1500, maxWaitMs: opts.maxWaitMs ?? 20000 };
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const run = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await call();
      } catch (err) {
        const status = statusOf(err);
        if (attempt >= o.retries || status == null || !RETRY_STATUSES.has(status)) throw err;
        await sleep(waitFor(err, attempt, o));
      }
    }
  };
  return {
    get: (url, config) => run(() => http.get(url, config)),
    post: (url, body, config) => run(() => http.post(url, body, config)),
  };
}
