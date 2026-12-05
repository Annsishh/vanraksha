import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { retryingHttp } from '../backend/distributed/retry_http';
import { packBits, unpackBits } from '../backend/b64';
import { tileForestMask, FOREST_MASK_PX, type CoverRaster } from '../backend/autopilot/plan';
import { screenTile, processRegionTile, type Region, type RegionTile, type ScreenDeps } from '../backend/regions';
import { createApp } from '../backend/app';
import { MemoryStore } from '../backend/store';
import { autopilotRoutes } from '../backend/autopilot/routes';
import type { BandStack, BBox } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Lessons from the first real Autopilot runs (CLAUDE.md, 2026-12-05):
//  · Planetary Computer answered HTTP 429 to three parallel district runs
//  · a district screen flagged ~half its tiles because harvests count as "loss"
//  · the same district was started three times
//  · tile thumbnails for 1110 tiles × 3 runs filled Redis (and the disk)
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const err = (status: number, headers: Record<string, string> = {}) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, headers } });

describe('retrying HTTP client', () => {
  it('retries 429 with backoff, honouring Retry-After, then succeeds', async () => {
    const waits: number[] = [];
    const get = vi.fn().mockRejectedValueOnce(err(429, { 'retry-after': '2' })).mockRejectedValueOnce(err(429)).mockResolvedValue({ data: 'ok' });
    const http = retryingHttp({ get, post: vi.fn() }, { sleep: async (ms) => { waits.push(ms); }, baseMs: 1000 });
    expect((await http.get('https://x/y')).data).toBe('ok');
    expect(get).toHaveBeenCalledTimes(3);
    expect(waits[0]).toBe(2000);               // Retry-After: 2 s
    expect(waits[1]).toBeGreaterThanOrEqual(2000); // exponential backoff (2nd retry)
  });

  it('gives up after its retries, and never retries a 404 or a 400', async () => {
    const sleep = async () => {};
    const always429 = vi.fn().mockRejectedValue(err(429));
    await expect(retryingHttp({ get: always429, post: vi.fn() }, { sleep, retries: 2 }).get('u')).rejects.toThrow(/429/);
    expect(always429).toHaveBeenCalledTimes(3);
    const notFound = vi.fn().mockRejectedValue(err(404));
    await expect(retryingHttp({ get: notFound, post: vi.fn() }, { sleep }).get('u')).rejects.toThrow(/404/);
    expect(notFound).toHaveBeenCalledTimes(1);
    const post = vi.fn().mockRejectedValueOnce(err(503)).mockResolvedValue({ data: 1 });
    expect((await retryingHttp({ get: vi.fn(), post }, { sleep }).post('u', {})).data).toBe(1);
  });

  it('caps a huge Retry-After', async () => {
    const waits: number[] = [];
    const get = vi.fn().mockRejectedValueOnce(err(429, { 'retry-after': '3600' })).mockResolvedValue({ data: 1 });
    await retryingHttp({ get, post: vi.fn() }, { sleep: async (ms) => { waits.push(ms); }, maxWaitMs: 15000 }).get('u');
    expect(waits[0]).toBe(15000);
  });
});

describe('per-pixel forest mask for district screening', () => {
  it('packs bits of any length', () => {
    const m = new Uint8Array(169).map((_, i) => (i % 3 === 0 ? 1 : 0));
    expect([...unpackBits(packBits(m), 169)]).toEqual([...m]);
  });

  it('builds a 13 × 13 (~100 m) forest mask per tile from the planning land cover', () => {
    const bbox: BBox = { minLng: 76, minLat: 15, maxLng: 76.012, maxLat: 15.012 };
    const w = 100, values = new Uint8Array(w * w);
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) values[y * w + x] = x < w / 2 ? 10 : 40; // west half trees
    const raster: CoverRaster = { bbox, width: w, height: w, values, source: 'test' };
    const mask = tileForestMask(bbox, [raster]);
    expect(FOREST_MASK_PX).toBe(13);
    expect(mask[6 * 13 + 1]).toBe(1);  // west: forest
    expect(mask[6 * 13 + 11]).toBe(0); // east: cropland
    expect(tileForestMask(bbox, []).every((v) => v === 1)).toBe(true); // no data: keep everything
  });

  /** Year-ago forest everywhere; this year the EAST half lost its canopy (a harvested field). */
  const stack = (harvested: boolean): BandStack => {
    const n = 128 * 128, f = (v: number) => new Float32Array(n).fill(v);
    const b: BandStack = { width: 128, height: 128, b02: f(0.025), b03: f(0.05), b04: f(0.03), b08: f(0.33), b11: f(0.15), b12: f(0.07), valid: new Uint8Array(n).fill(1) };
    if (harvested) for (let y = 0; y < 128; y++) for (let x = 64; x < 128; x++) { const i = y * 128 + x; b.b04[i] = 0.2; b.b08[i] = 0.25; b.b11[i] = 0.33; b.b12[i] = 0.28; }
    return b;
  };
  const screen: ScreenDeps = {
    selectScene: vi.fn(async (_c, _b, win) => ({ label: win.label, windowStart: '', windowEnd: '', status: 'ok' as const, date: '2026-11-20', sceneId: `${win.label}_s`, cloudFraction: 0, imageBase64: 'img' })),
    fetchBands: vi.fn(async (id: string) => stack(!id.startsWith('T-365'))),
    now: () => NOW,
  };
  const tile = (forestMask?: string): RegionTile => ({
    regionId: 'reg_d', index: 0, row: 0, col: 0, center: { lat: 15.006, lng: 76.006 }, bbox: { minLng: 76, minLat: 15, maxLng: 76.012, maxLat: 15.012 },
    status: 'queued', updatedAt: '', ...(forestMask ? { forestMask } : {}),
  });

  it('ignores change on pixels the land-cover map calls cropland (a harvest is not deforestation)', async () => {
    const westForest = new Uint8Array(169).map((_, i) => (i % 13 < 6 ? 1 : 0));
    const masked = await screenTile(tile(packBits(westForest)), screen);
    expect(masked.tile.lostSqKm!).toBeLessThan(0.005);
    expect(masked.tile.flagged).toBe(false);
    const unmasked = await screenTile(tile(), screen);
    expect(unmasked.tile.lostSqKm!).toBeGreaterThan(0.5); // without the mask the field looked like 80 ha of "loss"
    expect(unmasked.tile.flagged).toBe(true);
  });

  it('keeps thumbnails only for flagged tiles of a district run', async () => {
    const store = new MemoryStore();
    const region: Region = { id: 'reg_d', name: 'Autopilot · X', userId: 'u', bounds: { south: 15, west: 76, north: 15.03, east: 76.03 }, rows: 1, cols: 2, tileKm: 1.28, tileCount: 2, createdAt: '', kind: 'district', maxPromotions: 0 };
    await store.saveRegion(region);
    const westForest = packBits(new Uint8Array(169).map((_, i) => (i % 13 < 6 ? 1 : 0)));
    await store.saveRegionTiles('reg_d', [{ ...tile(westForest), index: 0 }, { ...tile(), index: 1 }]);
    for (const index of [0, 1]) await processRegionTile({ kind: 'region_tile', aoi_id: `reg_d_t${index}`, regionId: 'reg_d', index, jobId: `j${index}` }, { store, screen, enqueue: vi.fn() });
    expect(await store.getRegionTileImages('reg_d', 0)).toBeNull();     // not flagged: no thumbnail kept
    expect(await store.getRegionTileImages('reg_d', 1)).not.toBeNull(); // flagged: thumbnail kept
  });
});

describe('one Autopilot run per district at a time', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  it('refuses a second run of a district that is still being screened', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const producer = { send: vi.fn(async () => {}), sendMany: vi.fn(async () => {}) };
    const fetchRasters = async (bbox: BBox): Promise<CoverRaster[]> => [{ bbox, width: 50, height: 50, values: new Uint8Array(2500).fill(10), source: 'ESA WorldCover 2021' }];
    server = createApp({ store, producer, now: () => NOW, auth: { pin: null, secret: 'x' }, routes: [autopilotRoutes({ store, producer, fetchRasters, now: () => NOW })] }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    const start = () => fetch(`${base}/api/autopilot`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ districtId: 'goa-south-goa' }) });
    const first = await (await start()).json();
    const again = await start();
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ regionId: first.region.id, error: expect.stringMatching(/already/i) });
    // Once every tile is screened, a new run is allowed
    const tiles = await store.getRegionTiles(first.region.id);
    await store.saveRegionTiles(first.region.id, tiles.map((t) => ({ ...t, status: 'done' as const })));
    expect((await start()).status).toBe(200);
  });
});
