// Tiny key-value store for offline data. IndexedDB on the phone (works over
// plain HTTP and holds megabytes of images); an in-memory map when IndexedDB
// is unavailable (some private modes) and in tests.

export interface KV {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  del(key: string): Promise<void>;
  keys(prefix?: string): Promise<string[]>;
}

export class MemoryKV implements KV {
  private m = new Map<string, unknown>();
  async get<T>(key: string) { return structuredClone(this.m.get(key)) as T | undefined; }
  async set(key: string, value: unknown) { this.m.set(key, structuredClone(value)); }
  async del(key: string) { this.m.delete(key); }
  async keys(prefix = '') { return [...this.m.keys()].filter((k) => k.startsWith(prefix)); }
}

const STORE = 'kv';

const done = <T>(req: IDBRequest<T>) => new Promise<T>((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export class IdbKV implements KV {
  private db: Promise<IDBDatabase>;
  constructor(name = 'canopywatch-field', factory: IDBFactory = indexedDB) {
    this.db = new Promise((resolve, reject) => {
      const req = factory.open(name, 1);
      req.onupgradeneeded = () => { req.result.createObjectStore(STORE); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  private async tx(mode: IDBTransactionMode) {
    return (await this.db).transaction(STORE, mode).objectStore(STORE);
  }
  async get<T>(key: string) { return (await done((await this.tx('readonly')).get(key))) as T | undefined; }
  async set(key: string, value: unknown) { await done((await this.tx('readwrite')).put(value, key)); }
  async del(key: string) { await done((await this.tx('readwrite')).delete(key)); }
  async keys(prefix = '') {
    const all = (await done((await this.tx('readonly')).getAllKeys())) as IDBValidKey[];
    return all.map(String).filter((k) => k.startsWith(prefix));
  }
}

/** IndexedDB if it opens, else memory (the app still works, it just forgets on reload). */
export async function createKV(): Promise<{ kv: KV; persistent: boolean }> {
  try {
    if (typeof indexedDB === 'undefined') throw new Error('no IndexedDB');
    const kv = new IdbKV();
    await kv.keys(); // throws if the database cannot open
    return { kv, persistent: true };
  } catch {
    return { kv: new MemoryKV(), persistent: false };
  }
}
