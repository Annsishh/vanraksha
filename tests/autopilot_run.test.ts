import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { MemoryStore, type LiveEvent } from '../backend/store';
import { processRegionTile, tileAoiId, type Region, type RegionTile, type ScreenDeps } from '../backend/regions';
import { autopilotRoutes } from '../backend/autopilot/routes';
import type { CoverRaster } from '../backend/autopilot/plan';
import type { BBox, BandStack } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Autopilot runs: a district becomes a region of kind "district" whose forest
// tiles are fanned out on the existing region-tile-jobs topic and screened by
// the existing region workers; flagged tiles get normal full scans.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const GOA_NORTH = 'goa-north-goa';

/** ESA WorldCover-like raster: all trees (10), or trees west of `splitLng` only. */
function forest(bbox: BBox, splitLng = Infinity): CoverRaster {
  const w = 300, h = 300, values = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    values[y * w + x] = bbox.minLng + ((x + 0.5) / w) * (bbox.maxLng - bbox.minLng) < splitLng ? 10 : 40;
  }
  return { bbox, width: w, height: h, values, source: 'ESA WorldCover 2021' };
}

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

async function start(opts: { pin?: string | null; split?: boolean; sendMany?: boolean } = {}) {
  const store = new MemoryStore(() => NOW.getTime());
  const send = vi.fn(async (_m: any, _t?: string) => {});
  const sendMany = vi.fn(async (_m: any[], _t?: string) => {});
  const producer = opts.sendMany === false ? { send } : { send, sendMany };
  const fetchRasters = vi.fn(async (bbox: BBox) => [forest(bbox, opts.split ? (bbox.minLng + bbox.maxLng) / 2 : Infinity)]);
  server = createApp({
    store, producer, now: () => NOW, auth: { pin: opts.pin ?? null, secret: 'x' },
    routes: [autopilotRoutes({ store, producer, regionTopic: 'test.region-tile-jobs', fetchRasters, now: () => NOW })],
  }).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const base = `http://127.0.0.1:${(server!.address() as any).port}`;
  const call = (p: string, init?: RequestInit) => fetch(`${base}${p}`, init);
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    call(p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { store, send, sendMany, fetchRasters, call, post };
}

describe('store: bulk tiles', () => {
  it('saves many tiles with one live event and reads a single tile', async () => {
    const store = new MemoryStore();
    const events: LiveEvent[] = [];
    store.subscribeLive((e) => events.push(e));
    const tiles: RegionTile[] = [0, 1, 2].map((i) => ({ regionId: 'reg_d', index: i * 10, row: i, col: 0, center: { lat: 15, lng: 74 }, bbox: { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 }, status: 'queued', updatedAt: '' }));
    await store.saveRegionTiles('reg_d', tiles);
    expect(events.filter((e) => e.type === 'region')).toHaveLength(1);
    expect((await store.getRegionTile('reg_d', 10))!.row).toBe(1);
    expect(await store.getRegionTile('reg_d', 11)).toBeNull();
    expect(await store.getRegionTiles('reg_d')).toHaveLength(3);
  });
});

describe('promotions per region', () => {
  const stack = (cleared: boolean): BandStack => {
    const n = 128 * 128, f = (v: number) => new Float32Array(n).fill(v);
    const b: BandStack = { width: 128, height: 128, b02: f(0.025), b03: f(0.05), b04: f(0.03), b08: f(0.33), b11: f(0.15), b12: f(0.07), valid: new Uint8Array(n).fill(1) };
    if (cleared) for (let i = 0; i < 40 * 128; i++) { b.b04[i] = 0.09; b.b08[i] = 0.19; b.b11[i] = 0.25; b.b12[i] = 0.12; }
    return b;
  };
  const screen: ScreenDeps = {
    selectScene: vi.fn(async (_c, _b, w) => ({ label: w.label, windowStart: '', windowEnd: '', status: 'ok' as const, date: '2026-11-20', sceneId: `${w.label}_s`, cloudFraction: 0, imageBase64: 'img' })),
    fetchBands: vi.fn(async (id: string) => stack(!id.startsWith('T-365'))),
    now: () => NOW,
  };

  it('uses the region\'s own promotion cap (Autopilot: 25) over the global default', async () => {
    const store = new MemoryStore();
    const region: Region = { id: 'reg_ap', name: 'Autopilot · X', userId: 'u', bounds: { south: 0, west: 0, north: 1, east: 1 }, rows: 1, cols: 4, tileKm: 1.28, tileCount: 4, createdAt: '', kind: 'district', maxPromotions: 3 };
    await store.saveRegion(region);
    await store.saveRegionTiles('reg_ap', [0, 1, 2, 3].map((i) => ({ regionId: 'reg_ap', index: i, row: 0, col: i, center: { lat: 15, lng: 74 + i / 100 }, bbox: { minLng: 74, minLat: 15, maxLng: 74.01, maxLat: 15.01 }, status: 'queued' as const, updatedAt: '' })));
    const enqueue = vi.fn(async () => {});
    for (const i of [0, 1, 2, 3]) {
      await processRegionTile({ kind: 'region_tile', aoi_id: tileAoiId('reg_ap', i), regionId: 'reg_ap', index: i, jobId: `j${i}` }, { store, screen, enqueue, maxPromotions: 1 });
    }
    expect(enqueue).toHaveBeenCalledTimes(3);
    // District runs promote at the end, biggest losses first; the rest say why they were skipped
    expect((await store.getRegionTiles('reg_ap')).filter((t) => t.reason).map((t) => t.reason)).toEqual([expect.stringMatching(/smaller loss than the 3 tiles/)]);
  });
});

describe('Autopilot API', () => {
  it('plans a district: grid, forest filter, area, time, outline', async () => {
    const { post, fetchRasters } = await start({ split: true });
    const res = await post('/api/autopilot/plan', { districtId: GOA_NORTH });
    expect(res.status).toBe(200);
    const plan = await res.json();
    expect(plan.district).toMatchObject({ id: GOA_NORTH, name: 'North Goa', state: 'Goa' });
    expect(plan.totalTiles).toBeGreaterThan(300);
    expect(plan.forestTiles).toBeGreaterThan(0);
    expect(plan.forestTiles).toBeLessThan(plan.totalTiles);
    expect(plan.areaSqKm).toBeGreaterThan(1200);
    expect(plan.areaSqKm).toBeLessThan(2400);
    expect(plan.estMinutes).toBeGreaterThan(0);
    expect(plan.outline.length).toBeGreaterThan(0);
    // The plan is cached, so pressing Start does not fetch the land cover again
    await post('/api/autopilot/plan', { districtId: GOA_NORTH });
    expect(fetchRasters).toHaveBeenCalledTimes(1);
  });

  it('validates the district', async () => {
    const { post } = await start();
    expect((await post('/api/autopilot/plan', {})).status).toBe(400);
    expect((await post('/api/autopilot/plan', { districtId: 'atlantis-x' })).status).toBe(404);
    expect((await post('/api/autopilot', { districtId: 'atlantis-x' })).status).toBe(404);
  });

  it('starts a run: a district region, its forest tiles queued in batches on the region topic', async () => {
    const { post, store, sendMany, call } = await start({ split: true });
    const plan = await (await post('/api/autopilot/plan', { districtId: GOA_NORTH })).json();
    const res = await post('/api/autopilot', { districtId: GOA_NORTH });
    expect(res.status).toBe(200);
    const { region, progress } = await res.json();
    expect(region).toMatchObject({ kind: 'district', district: { id: GOA_NORTH, name: 'North Goa', state: 'Goa' }, maxPromotions: 25 });
    expect(region.name).toBe('Autopilot · North Goa, Goa');
    expect(region.tileCount).toBe(plan.forestTiles);
    expect(region.outline.length).toBeGreaterThan(0);
    expect(progress.queued).toBe(plan.forestTiles);
    expect((await store.getRegionTiles(region.id)).length).toBe(plan.forestTiles);

    const sent = sendMany.mock.calls.flatMap(([msgs]) => msgs);
    expect(sent).toHaveLength(plan.forestTiles);
    expect(sendMany.mock.calls.every(([, topic]) => topic === 'test.region-tile-jobs')).toBe(true);
    expect(sent[0]).toMatchObject({ kind: 'region_tile', regionId: region.id });
    expect(new Set(sent.map((m: any) => m.jobId)).size).toBe(sent.length);

    const status = await (await call(`/api/autopilot/${region.id}`)).json();
    expect(status.progress.total).toBe(plan.forestTiles);
    expect(status.tiles[0]).toMatchObject({ i: expect.any(Number), s: 'queued' });
    expect(status.region.outline).toBeUndefined(); // compact: the outline comes from /api/regions/:id
    expect((await call('/api/autopilot/reg_nope')).status).toBe(404);
  });

  it('falls back to one send per tile when the producer has no batch send', async () => {
    const { post, send } = await start({ sendMany: false });
    const { region } = await (await post('/api/autopilot', { districtId: 'goa-south-goa' })).json();
    expect(send).toHaveBeenCalledTimes(region.tileCount);
  });

  it('starting needs an officer (it can queue up to 1500 tiles); planning does not', async () => {
    const { post } = await start({ pin: '4821' });
    expect((await post('/api/autopilot/plan', { districtId: GOA_NORTH })).status).toBe(200);
    expect((await post('/api/autopilot', { districtId: GOA_NORTH })).status).toBe(401);
  });
});
