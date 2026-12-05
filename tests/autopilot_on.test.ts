import { describe, it, expect, vi } from 'vitest';
import { MemoryStore } from '../backend/store';
import { autopilotSweep, tilesUnderImage, rescreenJobId, type ImageItem } from '../backend/autopilot/watch';
import { processRegionTile, type Region, type RegionTile, type RegionTileJob, type ScreenDeps } from '../backend/regions';
import type { BandStack } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Autopilot ON: when a new Sentinel-2 image covers a watched district, only
// the tiles under that image are screened again (idempotent job ids), and a
// tile newly flagged by a fresh image gets a full scan right away.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-10T10:00:00Z');
const tile = (index: number, west: number, status: RegionTile['status'] = 'done'): RegionTile => ({
  regionId: 'reg_ap', index, row: 0, col: index, center: { lat: 15.05, lng: west + 0.006 },
  bbox: { minLng: west, minLat: 15.044, maxLng: west + 0.012, maxLat: 15.056 }, status, updatedAt: '',
});
const region = (extra: Partial<Region> = {}): Region => ({
  id: 'reg_ap', name: 'Autopilot · Bellary, Karnataka', userId: 'autopilot', bounds: { south: 15.04, west: 76, north: 15.06, east: 76.04 },
  rows: 1, cols: 3, tileKm: 1.28, tileCount: 3, createdAt: '2026-12-05T10:00:00Z', kind: 'district',
  district: { id: 'karnataka-bellary', name: 'Bellary', state: 'Karnataka' }, maxPromotions: 25,
  autopilot: { totalTiles: 3, forestTiles: 3, areaSqKm: 5, minForest: 0.25, landcover: 'ESA', keepWatching: true }, ...extra,
});
/** A new image whose footprint covers tiles 0 and 1 (west of 76.025°). */
const image: ImageItem = { id: 'S2B_20261208_T43PFR', datetime: '2026-12-08T05:20:00Z', bbox: { minLng: 75, minLat: 14, maxLng: 76.02, maxLat: 16 } };

async function setup(r = region()) {
  const store = new MemoryStore(() => NOW.getTime());
  await store.saveRegion(r);
  await store.saveRegionTiles('reg_ap', [tile(0, 76), tile(1, 76.012), tile(2, 76.024)]);
  const enqueue = vi.fn(async (_job: RegionTileJob) => {});
  return { store, enqueue };
}

describe('Autopilot ON', () => {
  it('finds the tiles under an image footprint', () => {
    expect(tilesUnderImage([tile(0, 76), tile(1, 76.012), tile(2, 76.024)], image)).toEqual([0, 1]);
  });

  it('re-screens only the tiles under a new image, with idempotent job ids, and remembers the image', async () => {
    const { store, enqueue } = await setup();
    const search = vi.fn(async () => [image]);
    const out = await autopilotSweep({ store, search, enqueue, now: () => NOW });
    expect(search).toHaveBeenCalledWith(region().bounds, '2026-12-05T10:00:00Z');
    expect(out).toMatchObject({ checked: 1, images: 1, tilesQueued: 2 });
    expect(enqueue.mock.calls.map(([j]) => j)).toEqual([
      { kind: 'region_tile', aoi_id: 'reg_ap_t0', regionId: 'reg_ap', index: 0, jobId: rescreenJobId('reg_ap', image.id, 0), rescreen: true },
      { kind: 'region_tile', aoi_id: 'reg_ap_t1', regionId: 'reg_ap', index: 1, jobId: rescreenJobId('reg_ap', image.id, 1), rescreen: true },
    ]);
    expect(rescreenJobId('reg_ap', image.id, 0)).toBe('autopilot:reg_ap:S2B_20261208_T43PFR:0');
    expect((await store.getRegionTiles('reg_ap')).map((t) => t.status)).toEqual(['queued', 'queued', 'done']);
    expect((await store.getRegion('reg_ap'))!.autopilot).toMatchObject({ lastSeen: image.datetime, lastCheckAt: NOW.toISOString() });

    // Next check: nothing newer than the image already seen
    enqueue.mockClear();
    await store.saveRegionTiles('reg_ap', [tile(0, 76), tile(1, 76.012)]); // the re-screens finished
    const again = vi.fn(async (_b: any, since: string) => [image].filter((i) => i.datetime > since));
    expect((await autopilotSweep({ store, search: again, enqueue, now: () => NOW })).tilesQueued).toBe(0);
    expect(again).toHaveBeenCalledWith(region().bounds, image.datetime);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('leaves alone districts with Autopilot OFF (unless "Run now") and runs still screening', async () => {
    const off = await setup(region({ autopilot: { ...region().autopilot!, keepWatching: false } }));
    const search = vi.fn(async () => [image]);
    expect((await autopilotSweep({ store: off.store, search, enqueue: off.enqueue, now: () => NOW })).checked).toBe(0);
    expect((await autopilotSweep({ store: off.store, search, enqueue: off.enqueue, now: () => NOW, regionId: 'reg_ap', force: true })).tilesQueued).toBe(2);

    const busy = await setup();
    await busy.store.saveRegionTiles('reg_ap', [tile(2, 76.024, 'queued')]);
    expect((await autopilotSweep({ store: busy.store, search, enqueue: busy.enqueue, now: () => NOW })).checked).toBe(0);
  });

  it('a tile flagged by a fresh image gets a full scan at once, and re-screens are not counted as first screenings', async () => {
    const { store } = await setup();
    await store.saveRegionTiles('reg_ap', [tile(0, 76, 'queued')]);
    const n = 128 * 128, f = (v: number) => new Float32Array(n).fill(v);
    const stack = (cut: boolean): BandStack => {
      const b: BandStack = { width: 128, height: 128, b02: f(0.025), b03: f(0.05), b04: f(0.03), b08: f(0.33), b11: f(0.15), b12: f(0.07), valid: new Uint8Array(n).fill(1) };
      if (cut) for (let i = 0; i < 20 * 128; i++) { b.b04[i] = 0.09; b.b08[i] = 0.19; b.b11[i] = 0.25; b.b12[i] = 0.12; }
      return b;
    };
    const screen: ScreenDeps = {
      selectScene: vi.fn(async (_c, _b, w) => ({ label: w.label, windowStart: '', windowEnd: '', status: 'ok' as const, date: '2026-12-08', sceneId: `${w.label}_s`, cloudFraction: 0, imageBase64: 'img' })),
      fetchBands: vi.fn(async (id: string) => stack(!id.startsWith('T-365'))),
      now: () => NOW,
    };
    const enqueue = vi.fn(async () => {});
    const done = vi.spyOn(store, 'incrRegionDone');
    await processRegionTile({ kind: 'region_tile', aoi_id: 'reg_ap_t0', regionId: 'reg_ap', index: 0, jobId: rescreenJobId('reg_ap', image.id, 0), rescreen: true }, { store, screen, enqueue });
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ aoi_id: 'reg_ap_t0', autopilot: { district: 'Bellary', state: 'Karnataka' } }));
    expect(done).not.toHaveBeenCalled();
  });
});
