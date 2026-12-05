import { createHash } from 'crypto';
import type Redis from 'ioredis';
import type { HttpClient } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Cross-scan cache in Redis. A scan used to re-download everything every time:
//   • Planetary Computer crops of a given scene id never change (immutable)
//   • YOLO on the same image returns the same polygons
//   • OSM / WDPA / ISRO / terrain context barely changes month to month
// Caching them makes a rescan of a watched area fetch only what is new
// (usually just the newest Sentinel-2 pass), and shares work between workers.
// ---------------------------------------------------------------------------

export interface SharedCache {
  get(key: string): Promise<Buffer | null>;
  set(key: string, value: Buffer, ttlSeconds: number): Promise<void>;
}

/** Hit/miss counters per namespace — shown on the System page. */
export const cacheStats: Record<string, { hits: number; misses: number }> = {};
const count = (ns: string, hit: boolean) => {
  const s = (cacheStats[ns] ??= { hits: 0, misses: 0 });
  if (hit) s.hits++; else s.misses++;
};

export class MemorySharedCache implements SharedCache {
  private store = new Map<string, { value: Buffer; expires: number }>();
  constructor(private now: () => number = Date.now) {}
  async get(key: string) {
    const hit = this.store.get(key);
    if (!hit || hit.expires < this.now()) return null;
    return hit.value;
  }
  async set(key: string, value: Buffer, ttlSeconds: number) {
    this.store.set(key, { value, expires: this.now() + ttlSeconds * 1000 });
  }
  get size() { return this.store.size; }
}

export class RedisSharedCache implements SharedCache {
  constructor(private client: Redis, private prefix = 'cache:') {}
  async get(key: string) {
    try { return await this.client.getBuffer(this.prefix + key); } catch { return null; }
  }
  async set(key: string, value: Buffer, ttlSeconds: number) {
    try { await this.client.set(this.prefix + key, value, 'EX', Math.max(1, Math.round(ttlSeconds))); } catch { /* cache is best-effort */ }
  }
}

export const sha1 = (s: string | Buffer) => createHash('sha1').update(s).digest('hex');

const DAY = 24 * 3600;
/** Immutable crops are kept this long (bounded so Redis doesn't grow forever). */
export const IMMUTABLE_TTL_SECONDS = 30 * DAY;

/** Planetary Computer renders of a specific item id: same URL → same bytes. */
export const isImmutableCropUrl = (url: string) =>
  /planetarycomputer\.microsoft\.com\/api\/data\/v1\/item\//.test(url) && /[?&]item=/.test(url);

/**
 * Wraps an HttpClient so GETs of immutable crop URLs are served from the cache.
 * Concurrent requests for the same URL share one download (T0 is often also
 * the newest pass, so the same crop is asked for twice in one scan).
 */
export function cachingHttp(http: HttpClient, cache: SharedCache, opts: { ttlSeconds?: number; immutable?: (url: string) => boolean } = {}): HttpClient {
  const immutable = opts.immutable ?? isImmutableCropUrl;
  const ttl = opts.ttlSeconds ?? IMMUTABLE_TTL_SECONDS;
  const inflight = new Map<string, Promise<{ data: any; headers?: any }>>();

  const load = async (url: string, config: any, key: string) => {
    const cached = await cache.get(key);
    if (cached) {
      count('imagery', true);
      const nl = cached.indexOf(10);
      const contentType = cached.subarray(0, nl).toString();
      const body = cached.subarray(nl + 1);
      return { data: config?.responseType === 'arraybuffer' ? body : body.toString(), headers: { 'content-type': contentType } };
    }
    count('imagery', false);
    const res = await http.get(url, config);
    const contentType = String(res.headers?.['content-type'] ?? '');
    // Only cache real payloads — never an error page served with 200
    if (!/json|html|xml/.test(contentType)) {
      const body = Buffer.isBuffer(res.data) ? res.data : Buffer.from(res.data);
      await cache.set(key, Buffer.concat([Buffer.from(`${contentType}\n`), body]), ttl);
    }
    return res;
  };

  return {
    post: (url, body, config) => http.post(url, body, config),
    get: (url, config) => {
      if (!immutable(url)) return http.get(url, config);
      const key = `http:${sha1(`${url}|${config?.responseType ?? ''}`)}`;
      let p = inflight.get(key);
      if (!p) {
        p = load(url, config, key).finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      return p;
    },
  };
}

/**
 * Memoises an async JSON-serialisable result in the shared cache. The loader
 * keeps running even if the caller gave up (pipeline timeout), so a slow
 * source that finishes late still warms the cache for the next scan.
 */
export function memo<A extends unknown[], T>(
  cache: SharedCache,
  namespace: string,
  ttlSeconds: number,
  fn: (...args: A) => Promise<T>,
  keyOf: (...args: A) => string = (...args) => JSON.stringify(args),
): (...args: A) => Promise<T> {
  const inflight = new Map<string, Promise<T>>();
  return async (...args: A) => {
    const key = `${namespace}:${sha1(keyOf(...args))}`;
    const hit = await cache.get(key);
    if (hit) {
      count(namespace, true);
      return JSON.parse(hit.toString()) as T;
    }
    count(namespace, false);
    let p = inflight.get(key);
    if (!p) {
      p = fn(...args)
        .then(async (value) => { await cache.set(key, Buffer.from(JSON.stringify(value)), ttlSeconds); return value; })
        .finally(() => inflight.delete(key));
      inflight.set(key, p);
    }
    return p;
  };
}

/** Rounds a coordinate pair for cache keys (~110 m at 3 decimals). */
export const pointKey = (c: { lat: number; lng: number }, digits = 3) => `${c.lat.toFixed(digits)},${c.lng.toFixed(digits)}`;
