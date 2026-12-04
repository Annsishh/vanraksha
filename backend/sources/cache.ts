/** Tiny in-process TTL cache so repeat scans of the same AOI don't hammer free public APIs. */
export class TtlCache<V> {
  private store = new Map<string, { value: V; expires: number }>();
  constructor(private ttlMs: number, private maxEntries = 500, private now: () => number = Date.now) {}

  get(key: string): V | undefined {
    const hit = this.store.get(key);
    if (!hit) return undefined;
    if (hit.expires < this.now()) { this.store.delete(key); return undefined; }
    return hit.value;
  }

  set(key: string, value: V) {
    if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, expires: this.now() + this.ttlMs });
  }

  clear() { this.store.clear(); }

  async getOrLoad(key: string, load: () => Promise<V>): Promise<V> {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const value = await load();
    this.set(key, value);
    return value;
  }
}

export const coordKey = (lat: number, lng: number, digits = 3) => `${lat.toFixed(digits)},${lng.toFixed(digits)}`;

/** Generic client name for public APIs (no personal details, per their usage policies). */
export const USER_AGENT = 'CanopyWatch/1.0 (forest-monitoring research prototype)';
