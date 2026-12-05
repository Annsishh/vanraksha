import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { processMonitoringJob, type AreaRecord } from '../backend/pipeline';
import { computePriority } from '../backend/analysis/drivers';
import { evaluateScan } from '../backend/alerts/evaluate';
import { MemoryStore } from '../backend/store';
import { createApp } from '../backend/app';
import {
  planRegion, validateBounds, screenTile, processRegionTile, regionProgress, tileAoiId,
  type Region, type RegionTile, type ScreenDeps,
} from '../backend/regions';
import { ringsBBox, type Boundary } from '../backend/legal/boundaries';
import type { BandStack, TimeseriesResult, WindowResult, RecentPair } from '../backend/data_fetcher/sentinel_fetcher';
import type { RadarStack } from '../backend/data_fetcher/sentinel1_fetcher';
import { REGION_TOPIC, ALL_TOPICS } from '../backend/distributed/kafka_wrapper';

const FOREST = { b02: 0.02, b03: 0.04, b04: 0.03, b08: 0.30, b11: 0.15, b12: 0.07 };
const SOIL = { b02: 0.08, b03: 0.12, b04: 0.18, b08: 0.24, b11: 0.32, b12: 0.28 };

/** size² stack; pixels with `cleared(x, y)` are bare soil, the rest forest. */
function stack(size: number, cleared: (x: number, y: number) => boolean = () => false): BandStack {
  const n = size * size;
  const s: any = { width: size, height: size, valid: new Uint8Array(n).fill(1) };
  for (const k of ['b02', 'b03', 'b04', 'b08', 'b11', 'b12'] as const) s[k] = new Float32Array(n);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const p = cleared(x, y) ? SOIL : FOREST;
    for (const k of ['b02', 'b03', 'b04', 'b08', 'b11', 'b12'] as const) s[k][y * size + x] = p[k];
  }
  return s;
}

const win = (label: WindowResult['label'], sceneId: string, date: string): WindowResult => ({
  label, status: 'ok', windowStart: '2026-11-01', windowEnd: '2026-12-01', date, sceneId, cloudFraction: 0, imageBase64: `img_${sceneId}`,
});
const BBOX = { minLng: 76.6, minLat: 15.05, maxLng: 76.612, maxLat: 15.0615 };
const series = (): TimeseriesResult => ({
  satellite: 'Sentinel-2 L2A', bbox: BBOX, extentKm: { width: 1.28, height: 1.28 }, imageSize: 512,
  windows: [win('T0', 's_t0', '2026-11-21'), win('T-30', 's_t30', '2026-10-27'), win('T-60', 's_t60', '2026-09-17')],
  baseline: win('T-365', 's_base', '2025-12-01'),
});

// ── Pipeline: pass-to-pass, radar, legal ─────────────────────────────────────

describe('processMonitoringJob with pass-to-pass, radar and legal checks', () => {
  const job = { aoi_id: 'aoi_x', coords: { lat: 15.0558, lng: 76.606 }, userId: 'u1', name: 'Test block' };
  // 40×40 px: year-ago all forest; T0 = 2026-11-21 has a 10×10 pit; newest pass (12-01) adds a fresh 6×6 cut
  const bandsFor: Record<string, BandStack> = {
    s_base: stack(40),
    s_t0: stack(40, (x, y) => x >= 5 && x < 15 && y >= 5 && y < 15),
    s_latest: stack(40, (x, y) => (x >= 5 && x < 15 && y >= 5 && y < 15) || (x >= 25 && x < 31 && y >= 25 && y < 31)),
  };
  const pair: RecentPair = { latest: win('LATEST', 's_latest', '2026-12-01'), previous: win('PREVIOUS', 's_t0', '2026-11-21'), gapDays: 10 };

  const run = async (over: Partial<Parameters<typeof processMonitoringJob>[1]> = {}, ctx: any = {}) => {
    const fetchBands = vi.fn(async (id: string) => bandsFor[id]);
    const rec = await processMonitoringJob(job, {
      fetchTimeseries: vi.fn(async () => series()),
      detect: vi.fn(async () => []),
      fetchBands,
      fetchRecentPair: vi.fn(async () => pair),
      store: { setAreaHistory: vi.fn(async () => {}) },
      context: ctx,
      now: () => new Date('2026-12-04T00:00:00Z'),
      ...over,
    });
    return { rec, fetchBands };
  };

  it('finds the fresh 10-day clearing, raises priority and fetches each scene once', async () => {
    const { rec, fetchBands } = await run();
    expect(rec.recent!.reliable).toBe(true);
    expect(rec.recent!.gapDays).toBe(10);
    expect(rec.recent!.lostSqKm).toBeCloseTo(36 * (1.28 / 40) ** 2, 5);
    expect(rec.priority).toBe('high');
    expect(rec.priorityReasons![0]).toMatch(/Fresh clearing: .* between 2026-11-21 and 2026-12-01 \(10 days\)/);
    // s_t0 is both the T0 scene and the "previous" pass → fetched once
    expect(fetchBands.mock.calls.map((c: any[]) => c[0]).sort()).toEqual(['s_base', 's_latest', 's_t0']);
  });

  it('flags clearing inside a protected-area boundary as likely illegal', async () => {
    const rf: Boundary = { id: 'wdpa_1', name: 'Donimali RF', kind: 'protected_area', source: 'wdpa',
      rings: [[[BBOX.minLng, BBOX.minLat], [BBOX.maxLng, BBOX.minLat], [BBOX.maxLng, BBOX.maxLat], [BBOX.minLng, BBOX.maxLat], [BBOX.minLng, BBOX.minLat]]], bbox: BBOX };
    const { rec } = await run({}, { protectedBoundaries: async () => [rf], userBoundaries: async () => [] });
    expect(rec.legal!.verdict).toBe('likely_illegal');
    // the legal overlay counts year-over-year AND fresh pass-to-pass loss
    expect(rec.legal!.lossSqKm).toBeCloseTo((100 + 36) * (1.28 / 40) ** 2, 5);
    expect(rec.priorityReasons![0]).toMatch(/^Likely illegal: /);
    expect(rec.legal!.overlayBase64).toBeTruthy();
  });

  it('ignores a pass-to-pass pair when the whole tile shifted (haze)', async () => {
    const hazy = stack(40);
    for (let i = 0; i < hazy.b04.length; i++) { hazy.b04[i] = 0.11; hazy.b02[i] = 0.10; hazy.b08[i] = 0.25; }
    const { rec } = await run({ fetchBands: vi.fn(async (id: string) => (id === 's_latest' ? hazy : bandsFor[id])) });
    expect(rec.recent!.reliable).toBe(false);
    expect(rec.recent!.lostSqKm).toBe(0);
    expect(rec.recent!.note).toMatch(/haze/);
  });

  it('uses radar when clouds block every optical image', async () => {
    const latest = { width: 2, height: 2, vh: new Float32Array(4), vv: new Float32Array(4), valid: new Uint8Array(4) };
    const radar: RadarStack = { latest: { scene: { id: 'L', datetime: '2026-11-19T00:00:00Z', orbitState: 'descending', relativeOrbit: 63 }, data: latest }, references: [] };
    const cloudy = series();
    cloudy.windows = cloudy.windows.map((w) => ({ ...w, status: 'no_data' as const }));
    cloudy.baseline = { ...cloudy.baseline!, status: 'no_data' };
    // Stub the analysis by giving a stack whose loss is computed for real: forest −13 dB → −20 dB everywhere
    const db = (v: number) => 10 ** (v / 10);
    const img = (v: number) => ({ width: 8, height: 8, vh: new Float32Array(64).fill(db(v)), vv: new Float32Array(64).fill(db(v + 7)), valid: new Uint8Array(64).fill(1) });
    radar.latest.data = img(-20);
    radar.references = [{ scene: { id: 'R', datetime: '2026-11-07T00:00:00Z', orbitState: 'descending', relativeOrbit: 63 }, data: img(-13) }];
    const { rec } = await run({
      fetchTimeseries: vi.fn(async () => cloudy),
      fetchRecentPair: vi.fn(async () => null),
      fetchRadar: vi.fn(async () => radar),
    });
    expect(rec.landChange).toBeNull();
    expect(rec.radar!.lossSqKm).toBeCloseTo(1.28 * 1.28, 3);
    expect(rec.drivers![0]).toMatchObject({ type: 'logging', label: 'Canopy loss seen by radar (through cloud)' });
    expect(rec.lostSqKm).toBeCloseTo(1.28 * 1.28, 3);
    expect(rec.priority).toBe('high');
    expect(rec.priorityReasons!.join(' ')).toMatch(/clouds blocked optical imagery/);
  });

  it('records a failing radar source without failing the scan', async () => {
    const { rec } = await run({ fetchRadar: vi.fn(async () => { throw new Error('PC 503'); }) });
    expect(rec.status).toBe('done');
    expect(rec.sourceErrors?.radar).toBe('PC 503');
  });
});

// ── Priority rules ───────────────────────────────────────────────────────────

describe('computePriority with the new signals', () => {
  const mining = { type: 'mining' as const, label: 'Mining expansion', area_sqkm: 0.05, confidence: 'high' as const, evidence: [] };

  it('a radar-only signal with clear optical imagery is reported but not escalated', () => {
    const r = computePriority({ trend: 'stable', drivers: [], protectedAreas: [], radarLossSqKm: 0.03, opticalAvailable: true });
    expect(r.priority).toBe('low');
    expect(r.reasons.join(' ')).toMatch(/Radar-only signal .* unconfirmed/);
  });

  it('caps clearing inside a permitted lease at medium, unless it is fresh', () => {
    const legal = { verdict: 'permitted' as const, headline: '5 ha inside ML-1' };
    expect(computePriority({ trend: 'stable', drivers: [mining], protectedAreas: [], legal }).priority).toBe('medium');
    expect(computePriority({ trend: 'stable', drivers: [mining], protectedAreas: [], legal,
      recent: { lostSqKm: 0.01, from: 'a', to: 'b', gapDays: 5 } }).priority).toBe('high');
  });

  it('an approved diversion inside a strict protected area is not critical', () => {
    const pa = [{ name: 'X NP', kind: 'National Park', strict: true }];
    expect(computePriority({ trend: 'stable', drivers: [mining], protectedAreas: pa }).priority).toBe('critical');
    expect(computePriority({ trend: 'stable', drivers: [mining], protectedAreas: pa, legal: { verdict: 'permitted', headline: '' } }).priority).toBe('medium');
  });

  it('likely illegal clearing is at least high and listed first', () => {
    const r = computePriority({ trend: 'stable', drivers: [{ ...mining, confidence: 'medium', area_sqkm: 0.006 }], protectedAreas: [],
      legal: { verdict: 'likely_illegal', headline: '0.6 ha beyond ML-1' } });
    expect(r.priority).toBe('high');
    expect(r.reasons[0]).toBe('Likely illegal: 0.6 ha beyond ML-1');
  });
});

// ── Alert events ─────────────────────────────────────────────────────────────

describe('evaluateScan — new alert types', () => {
  const frame = (date: string) => ({ label: 'T0', status: 'ok' as const, date, windowStart: '', windowEnd: '', sceneId: 'x', cloudFraction: 0, imageBase64: null, detections: [] });
  const base: AreaRecord = {
    aoi_id: 'a1', status: 'done', coords: { lat: 15, lng: 76 }, name: 'Block', priority: 'high', updatedAt: '2026-12-04T00:00:00Z',
    frames: [frame('2026-11-21')], drivers: [], landChange: null,
  };

  it('raises recent_clearing keyed on the newest pass date', () => {
    const ev = evaluateScan({ ...base, recent: { previous: frame('2026-11-21'), latest: frame('2026-12-01'), gapDays: 10, change: null, lostSqKm: 0.004, reliable: true } },
      { latestArea: null, lastSummary: null }, { newId: () => 'id' });
    expect(ev.find((e) => e.type === 'recent_clearing')).toMatchObject({ dedupKey: 'a1:recent_clearing:2026-12-01', severity: 'high' });
  });

  it('raises radar_loss only when clouds blind the optical check (one clearing, one alert)', () => {
    const radar: any = { lossSqKm: 0.02, latestDate: '2026-11-19', referenceDates: ['2026-11-07'] };
    const blind = evaluateScan({ ...base, radar }, { latestArea: null, lastSummary: null });
    expect(blind.find((e) => e.type === 'radar_loss')?.dedupKey).toBe('a1:radar_loss:2026-11-19');
    const zero = { pixels: 0, area_sqkm: 0, share: 0 };
    const lc: any = { classes: { vegetation_loss: zero, built_up: zero, bare_soil: zero, water: zero, burned: zero, regrowth: zero } };
    const mining = [{ type: 'mining' as const, label: 'Mining expansion', area_sqkm: 0.05, confidence: 'high' as const, evidence: [] }];
    const seen = evaluateScan({ ...base, radar, landChange: lc, drivers: mining }, { latestArea: null, lastSummary: null });
    expect(seen.some((e) => e.type === 'radar_loss')).toBe(false);
    expect(seen.some((e) => e.type === 'mining')).toBe(true);
  });

  it('raises likely_illegal with the legal headline', () => {
    const legal: any = { verdict: 'likely_illegal', headline: '2.0 ha cleared inside Donimali RF', reasons: ['No lease on file'] };
    const ev = evaluateScan({ ...base, priority: 'medium', legal }, { latestArea: null, lastSummary: null });
    expect(ev.find((e) => e.type === 'likely_illegal')).toMatchObject({ severity: 'high', message: '2.0 ha cleared inside Donimali RF. No lease on file' });
  });
});

// ── Region scanning ──────────────────────────────────────────────────────────

describe('planRegion', () => {
  it('splits a rectangle into 1.28 km tiles, row-major from the north-west', () => {
    // ≈ 3.5 km × 2.4 km at 15°N → 3 cols × 2 rows
    const plan = planRegion({ south: 15.0, west: 76.6, north: 15.022, east: 76.632 });
    expect([plan.rows, plan.cols]).toEqual([2, 3]);
    expect(plan.tiles).toHaveLength(6);
    expect(plan.tiles[0].center.lat).toBeGreaterThan(plan.tiles[3].center.lat);
    expect(plan.tiles[1].center.lng).toBeGreaterThan(plan.tiles[0].center.lng);
  });

  it('rejects areas over the tile limit with a readable message', () => {
    expect(() => planRegion({ south: 14, west: 76, north: 15, east: 77 }, 1.28, 64)).toThrow(/tiles; the limit is 64/);
  });

  it('validates bounds', () => {
    expect(validateBounds({ south: 1, west: 2, north: 3, east: 4 })).toEqual({ south: 1, west: 2, north: 3, east: 4 });
    expect(validateBounds({ south: 3, west: 2, north: 1, east: 4 })).toBeNull();
    expect(validateBounds({ south: 'x' })).toBeNull();
  });
});

const screen = (cleared: boolean, status: WindowResult['status'] = 'ok'): ScreenDeps => ({
  selectScene: vi.fn(async (_c, _b, w) => ({ ...win(w.label, `${w.label}_scene`, '2026-11-20'), status })),
  fetchBands: vi.fn(async (id: string) => (id.startsWith('T-365') ? stack(128) : stack(128, (x, y) => cleared && x < 20 && y < 20))),
  now: () => new Date('2026-12-04T00:00:00Z'),
});
const tileOf = (index: number): RegionTile => ({ regionId: 'reg_1', index, row: 0, col: index, center: { lat: 15, lng: 76 + index * 0.01 }, bbox: BBOX, status: 'queued', updatedAt: '' });

describe('screenTile / processRegionTile', () => {
  it('measures year-over-year loss and flags tiles over 1 ha', async () => {
    const { tile, images } = await screenTile(tileOf(0), screen(true));
    expect(tile.status).toBe('done');
    expect(tile.lostSqKm).toBeCloseTo(400 * 0.0001, 4); // 20×20 px of 10 m = 4 ha
    expect(tile.flagged).toBe(true);
    expect(images.changeMap).toBeTruthy();
    expect((await screenTile(tileOf(0), screen(false))).tile.flagged).toBe(false);
  });

  it('marks cloudy tiles no_data instead of "no loss"', async () => {
    const { tile } = await screenTile(tileOf(0), screen(true, 'no_data'));
    expect(tile.status).toBe('no_data');
    expect(tile.lostSqKm).toBeUndefined();
  });

  it('promotes flagged tiles to a watched full scan, up to the per-region limit', async () => {
    const store = new MemoryStore();
    const region: Region = { id: 'reg_1', name: 'Sandur belt', userId: 'u1', bounds: { south: 0, west: 0, north: 1, east: 1 }, rows: 1, cols: 3, tileKm: 1.28, tileCount: 3, createdAt: '' };
    await store.saveRegion(region);
    for (const i of [0, 1, 2]) await store.saveRegionTile(tileOf(i));
    const enqueue = vi.fn(async () => {});
    for (const i of [0, 1, 2]) {
      await processRegionTile({ kind: 'region_tile', aoi_id: tileAoiId('reg_1', i), regionId: 'reg_1', index: i, jobId: `j${i}` },
        { store, screen: screen(true), enqueue, maxPromotions: 2 });
    }
    const tiles = await store.getRegionTiles('reg_1');
    expect(tiles.map((t) => t.aoi_id)).toEqual(['reg_1_t0', 'reg_1_t1', undefined]);
    expect(tiles[2].reason).toMatch(/limit of 2/);
    expect(enqueue).toHaveBeenCalledTimes(2);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ aoi_id: 'reg_1_t0', regionId: 'reg_1', name: 'Sandur belt · tile 1-1' }));
    expect(await store.getWatch('reg_1_t0')).toMatchObject({ regionId: 'reg_1' });
    expect(regionProgress(tiles)).toMatchObject({ total: 3, done: 3, flagged: 3 });
    expect(await store.getRegionTileImages('reg_1', 0)).toMatchObject({ trueColor: 'img_T0_scene' });
  });

  it('stores a failed tile instead of throwing', async () => {
    const store = new MemoryStore();
    await store.saveRegion({ id: 'reg_1', name: 'r', userId: 'u', bounds: { south: 0, west: 0, north: 1, east: 1 }, rows: 1, cols: 1, tileKm: 1.28, tileCount: 1, createdAt: '' });
    await store.saveRegionTile(tileOf(0));
    const bad: ScreenDeps = { selectScene: vi.fn(async () => { throw new Error('STAC 500'); }), fetchBands: vi.fn() };
    const t = await processRegionTile({ kind: 'region_tile', aoi_id: 'x', regionId: 'reg_1', index: 0, jobId: 'j' }, { store, screen: bad, enqueue: vi.fn() });
    expect(t).toMatchObject({ status: 'failed', reason: 'STAC 500' });
  });
});

describe('Kafka topics', () => {
  it('includes the region fan-out topic', () => {
    expect(REGION_TOPIC).toMatch(/region-tile-jobs$/);
    expect(ALL_TOPICS).toContain(REGION_TOPIC);
  });
});

// ── API ──────────────────────────────────────────────────────────────────────

let server: Server | undefined;
afterEach(() => server?.close());

async function start() {
  const store = new MemoryStore();
  const producer = { send: vi.fn(async () => {}) };
  server = createApp({ store, producer, regionTopic: 'region-tile-jobs', now: () => new Date('2026-12-04T00:00:00Z') }).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const port = (server!.address() as any).port;
  const call = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
  const post = (path: string, body: unknown) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { store, producer, call, post };
}

describe('region API', () => {
  it('creates a region, fans tiles out to Kafka and reports progress', async () => {
    const { post, call, producer } = await start();
    const res = await post('/api/regions', { name: 'Sandur', bounds: { south: 15.0, west: 76.6, north: 15.022, east: 76.632 } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.region).toMatchObject({ name: 'Sandur', rows: 2, cols: 3, tileCount: 6 });
    expect(body.progress).toMatchObject({ total: 6, queued: 6 });
    expect(producer.send).toHaveBeenCalledTimes(6);
    expect(producer.send).toHaveBeenCalledWith(expect.objectContaining({ kind: 'region_tile', index: 0 }), 'region-tile-jobs');

    const detail = await (await call(`/api/regions/${body.region.id}`)).json();
    expect(detail.tiles).toHaveLength(6);
    expect((await (await call('/api/regions')).json())[0].progress.total).toBe(6);
    expect((await call(`/api/regions/${body.region.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await call(`/api/regions/${body.region.id}`)).status).toBe(404);
  });

  it('rejects bad or oversized bounds', async () => {
    const { post } = await start();
    expect((await post('/api/regions', { bounds: { south: 2, west: 1, north: 1, east: 2 } })).status).toBe(400);
    const big = await post('/api/regions', { bounds: { south: 14, west: 76, north: 15, east: 77 } });
    expect(big.status).toBe(400);
    expect((await big.json()).error).toMatch(/Draw a smaller area/);
  });
});

describe('boundary API', () => {
  const square = [[76.6, 15.05], [76.61, 15.05], [76.61, 15.06], [76.6, 15.06], [76.6, 15.05]];

  it('saves an uploaded GeoJSON lease and a drawn no-go zone, lists and deletes them', async () => {
    const { post, call, store } = await start();
    const up = await post('/api/boundaries', { kind: 'mining_lease', name: 'ML 2341', text: JSON.stringify({ type: 'Polygon', coordinates: [square] }) });
    expect(up.status).toBe(200);
    const [lease] = await up.json();
    expect(lease).toMatchObject({ name: 'ML 2341', kind: 'mining_lease', source: 'user', bbox: ringsBBox([square] as any) });

    const drawn = await post('/api/boundaries', { kind: 'no_go', geojson: { type: 'Polygon', coordinates: [square] } });
    expect((await drawn.json())[0].name).toBe('no go 1');
    expect(await (await call('/api/boundaries')).json()).toHaveLength(2);
    expect(await store.boundariesIn({ minLng: 76.605, minLat: 15.055, maxLng: 76.7, maxLat: 15.1 })).toHaveLength(2);
    expect((await call(`/api/boundaries/${lease.id}`, { method: 'DELETE' })).status).toBe(200);
    expect(await (await call('/api/boundaries')).json()).toHaveLength(1);
  });

  it('rejects unknown kinds and files without polygons', async () => {
    const { post } = await start();
    expect((await (await post('/api/boundaries', { kind: 'protected_area', text: '{}' })).json()).error).toMatch(/kind must be one of/);
    expect((await (await post('/api/boundaries', { kind: 'no_go', text: '<kml></kml>' })).json()).error).toMatch(/No polygons/);
  });
});
