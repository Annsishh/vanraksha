import { describe, it, expect, vi } from 'vitest';
import { cleanDetections, computeTrend, processMonitoringJob, runJobOnce, newJobId, type AreaRecord } from '../backend/pipeline';
import { MemoryStore } from '../backend/store';
import type { BandStack, TimeseriesResult, WindowResult } from '../backend/data_fetcher/sentinel_fetcher';

const coords = { lat: 1.5, lng: 99.7 };
const job = { aoi_id: 'aoi_test', coords, userId: 'u1' };

function win(label: WindowResult['label'], status: WindowResult['status'], img: string | null): WindowResult {
  return { label, status, windowStart: '2026-11-01', windowEnd: '2026-12-01', date: '2026-11-15',
    sceneId: `scene_${label}`, cloudFraction: status === 'ok' ? 0.05 : 0.9, imageBase64: img };
}
function series(windows: WindowResult[]): TimeseriesResult {
  return { satellite: 'Sentinel-2 L2A', bbox: { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 },
    extentKm: { width: 1.28, height: 1.28 }, imageSize: 512, windows };
}
function deps(overrides: Partial<Parameters<typeof processMonitoringJob>[1]> = {}) {
  const writes: AreaRecord[] = [];
  return {
    writes,
    deps: {
      fetchTimeseries: vi.fn(async () => series([win('T0', 'ok', 'img0'), win('T-30', 'ok', 'img30'), win('T-60', 'ok', 'img60')])),
      // area by image: T0=0.3, T-30=0.2, T-60=0.1 → growing
      detect: vi.fn(async (img: string) => [{ class: 'Deforestation', confidence: 0.9,
        area_sqkm: { img0: 0.3, img30: 0.2, img60: 0.1 }[img] ?? 0, bbox: { x: 0, y: 0, width: 1, height: 1 } }]),
      store: { setAreaHistory: vi.fn(async (_id: string, r: AreaRecord) => { writes.push(r); }) },
      now: () => new Date('2026-12-03T00:00:00Z'),
      ...overrides,
    },
  };
}

describe('computeTrend', () => {
  it('flags strictly growing area', () => expect(computeTrend([3, 2, 1])).toBe('active_deforestation'));
  it('treats flat or shrinking area as stable', () => {
    expect(computeTrend([1, 1, 1])).toBe('stable');
    expect(computeTrend([1, 2, 3])).toBe('stable');
    expect(computeTrend([0, 0, 0])).toBe('stable');
  });
  it('labels clearing that only appears in T0 as new_clearing (regression: 0 → 0 → 0.065 showed "Stable")', () => {
    expect(computeTrend([0.065, 0, 0])).toBe('new_clearing');
  });
  it('needs all three windows', () => expect(computeTrend([3, null, 1])).toBe('insufficient_data'));
});

describe('processMonitoringJob', () => {
  it('writes processing then done, with areas in T0/T-30/T-60 order and an alert', async () => {
    const { deps: d, writes } = deps();
    const rec = await processMonitoringJob(job, d);
    expect(writes.map((w) => w.status)).toEqual(['processing', 'done']);
    expect(rec.areas).toEqual([0.3, 0.2, 0.1]);
    expect(rec.trend).toBe('active_deforestation');
    expect(rec.alert).toBe(true);
    expect(rec.frames!.map((f) => f.label)).toEqual(['T0', 'T-30', 'T-60']);
    // detect receives the real ground geometry
    expect(d.detect).toHaveBeenCalledWith('img0', { widthKm: 1.28, heightKm: 1.28, widthPx: 512, heightPx: 512 });
  });

  it('does not run YOLO on cloudy windows and reports insufficient data', async () => {
    const { deps: d } = deps({
      fetchTimeseries: vi.fn(async () => series([win('T0', 'ok', 'img0'), win('T-30', 'no_data', 'cloudy'), win('T-60', 'ok', 'img60')])),
    });
    const rec = await processMonitoringJob(job, d);
    expect(rec.status).toBe('done');
    expect(rec.areas).toEqual([0.3, null, 0.1]);
    expect(rec.trend).toBe('insufficient_data');
    expect(rec.alert).toBe(false);
    expect(d.detect).not.toHaveBeenCalledWith('cloudy', expect.anything());
  });

  it('stores status failed instead of throwing (regression: UI spun forever)', async () => {
    const { deps: d, writes } = deps({ detect: vi.fn(async () => { throw new Error('Request failed with status code 401'); }) });
    const rec = await processMonitoringJob(job, d);
    expect(rec.status).toBe('failed');
    expect(rec.error).toMatch(/401/);
    expect(writes.at(-1)!.status).toBe('failed');
  });

  it('still resolves if Redis is down while recording the failure', async () => {
    const { deps: d } = deps({
      fetchTimeseries: vi.fn(async () => { throw new Error('boom'); }),
      store: { setAreaHistory: vi.fn(async () => { throw new Error('redis down'); }) },
    });
    await expect(processMonitoringJob(job, d)).resolves.toMatchObject({ status: 'failed' });
  });
});

describe('cleanDetections', () => {
  const det = (area: number, x: number, y: number, w = 20, h = 20) =>
    ({ class: 'Deforestation', confidence: 0.9, area_sqkm: area, bbox: { x, y, width: w, height: h } });

  it('drops speckle below the minimum patch size', () => {
    expect(cleanDetections([det(0.001, 256, 256), det(0.01, 256, 256)], 512)).toHaveLength(1);
  });
  it('flags detections cut off by the tile edge', () => {
    const [inner, edge] = cleanDetections([det(0.01, 256, 256), det(0.01, 500, 20)], 512);
    expect(inner.edge).toBeUndefined();
    expect(edge.edge).toBe(true);
  });
});

/** Uniform band stack: forest or bare soil everywhere. */
function bands(kind: 'forest' | 'soil', size = 4): BandStack {
  const v = kind === 'forest'
    ? { b02: 0.02, b03: 0.04, b04: 0.03, b08: 0.30, b11: 0.15, b12: 0.07 }
    : { b02: 0.08, b03: 0.12, b04: 0.18, b08: 0.24, b11: 0.32, b12: 0.28 };
  const n = size * size;
  const f = (x: number) => new Float32Array(n).fill(x);
  return { width: size, height: size, b02: f(v.b02), b03: f(v.b03), b04: f(v.b04), b08: f(v.b08), b11: f(v.b11), b12: f(v.b12), valid: new Uint8Array(n).fill(1) };
}

describe('processMonitoringJob — land change, context and alerts', () => {
  const withBaseline = () => ({
    ...series([win('T0', 'ok', 'img0'), win('T-30', 'ok', 'img30'), win('T-60', 'ok', 'img60')]),
    baseline: { ...win('T-365', 'ok', 'imgBase'), sceneId: 'scene_base', date: '2025-12-01' },
  });

  it('compares the year-ago baseline with T0 and names mining when OSM maps a quarry', async () => {
    const fetchBands = vi.fn(async (sceneId: string) => bands(sceneId === 'scene_base' ? 'forest' : 'soil'));
    const { deps: d } = deps({
      fetchTimeseries: vi.fn(async () => withBaseline()),
      fetchBands,
      context: {
        osm: async () => ({ landuse: [{ kind: 'mining', tag: 'landuse=quarry', name: 'KIOCL' }], source: 'osm' }),
        protectedAreas: async () => [{ name: 'Kudremukh National Park', kind: 'National Park', strict: true }],
      },
    });
    const rec = await processMonitoringJob(job, d);
    expect(fetchBands).toHaveBeenCalledWith('scene_base', expect.anything());
    expect(fetchBands).toHaveBeenCalledWith('scene_T0', expect.anything());
    expect(rec.landChange!.classes.bare_soil.share).toBe(1);
    expect(rec.landChange!.beforeDate).toBe('2025-12-01');
    expect(rec.baseline?.label).toBe('T-365');
    expect(rec.drivers![0]).toMatchObject({ type: 'mining', confidence: 'high' });
    expect(rec.priority).toBe('critical');
    expect(rec.carbon!.lostHa).toBeCloseTo(1.28 * 1.28 * 100, 1);
    expect(rec.lostSqKm).toBeCloseTo(1.28 * 1.28, 4);
    expect(rec.alert).toBe(true);
  });

  it('computes YOLO growth against the largest earlier detection, not the T0 total', async () => {
    // T0 = 0.3, baseline YOLO = 0.25 → growth 0.05 even though T0 alone is 0.3
    const detect = vi.fn(async (img: string) => [{ class: 'Deforestation', confidence: 0.9,
      area_sqkm: ({ img0: 0.3, img30: 0.2, img60: 0.1, imgBase: 0.25 } as any)[img] ?? 0, bbox: { x: 256, y: 256, width: 10, height: 10 } }]);
    const { deps: d } = deps({ fetchTimeseries: vi.fn(async () => withBaseline()), detect });
    const rec = await processMonitoringJob(job, d);
    expect(rec.yoloGrowthSqKm).toBeCloseTo(0.05);
    expect(rec.lostSqKm).toBeCloseTo(0.05); // no band stack → YOLO growth is the fallback
  });

  it('does not call a flickering mine pit "new" (regression: Sandur 0.45 → 0 → 0.55 reported 55 ha growth)', async () => {
    const detect = vi.fn(async (img: string) => [{ class: 'Deforestation', confidence: 0.9,
      area_sqkm: ({ img0: 0.55, img30: 0, img60: 0.45, imgBase: 0 } as any)[img] ?? 0, bbox: { x: 256, y: 256, width: 10, height: 10 } }]);
    const { deps: d } = deps({ fetchTimeseries: vi.fn(async () => withBaseline()), detect });
    const rec = await processMonitoringJob(job, d);
    expect(rec.yoloGrowthSqKm).toBeCloseTo(0.10);
  });

  it('times out a hanging optional source instead of stalling the scan', async () => {
    const { deps: d } = deps({
      sourceTimeoutMs: 50,
      context: { protectedAreas: () => new Promise(() => {}) },
    });
    const rec = await processMonitoringJob(job, d);
    expect(rec.status).toBe('done');
    expect(rec.sourceErrors?.protectedAreas).toMatch(/timed out/);
  });

  it('records a failing optional source without failing the scan', async () => {
    const { deps: d } = deps({
      context: {
        osm: async () => { throw new Error('Overpass 429'); },
        fires: async () => ({ enabled: false, days: 7, radiusKm: 10, hotspots: [], source: 'FIRMS' }),
      },
    });
    const rec = await processMonitoringJob(job, d);
    expect(rec.status).toBe('done');
    expect(rec.sourceErrors).toEqual({ osm: 'Overpass 429' });
    expect(rec.fires?.enabled).toBe(false);
  });

  it('builds the risk score from terrain, rain and downhill settlements', async () => {
    const { deps: d } = deps({
      context: {
        terrain: async () => ({ centreElevationM: 900, meanSlopeDeg: 27, maxSlopeDeg: 40 }),
        rainfall: async () => ({ past7dMm: 180, next3dMm: 20 }),
        exposure: async () => ({ places: [{ name: 'Low', lat: 0, lng: 0, type: 'village' }, { name: 'High', lat: 0, lng: 0, type: 'village' }], rivers: ['Kaveri'] }),
        elevations: async () => [600, 1200],
      },
    });
    const rec = await processMonitoringJob(job, d);
    expect(rec.risk!.downstreamPlaces).toEqual(['Low']);
    expect(rec.risk!.level).toBe('high');
  });

  it('calls afterScan with the finished record, and survives it throwing', async () => {
    const afterScan = vi.fn(async () => { throw new Error('alerting down'); });
    const { deps: d } = deps({ afterScan });
    const rec = await processMonitoringJob({ ...job, name: 'Block 4' }, d);
    expect(rec.status).toBe('done');
    expect(rec.name).toBe('Block 4');
    expect(afterScan).toHaveBeenCalledWith(expect.objectContaining({ status: 'done', aoi_id: 'aoi_test' }));
  });
});

describe('runJobOnce (idempotent Kafka consumer)', () => {
  it('runs a job once and skips a redelivered copy (regression: scans ran 2–4× after a rebalance)', async () => {
    const store = new MemoryStore();
    const run = vi.fn(async () => {});
    const job = { ...{ aoi_id: 'a', coords: { lat: 1, lng: 2 } }, jobId: newJobId('a') };
    expect(await runJobOnce(job, (id, ttl) => store.claimJob(id, ttl), run)).toBe('ran');
    expect(await runJobOnce(job, (id, ttl) => store.claimJob(id, ttl), run)).toBe('duplicate');
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('a new request (new jobId) for the same AOI still runs', async () => {
    const store = new MemoryStore();
    const run = vi.fn(async () => {});
    await runJobOnce({ aoi_id: 'a', coords: { lat: 1, lng: 2 }, jobId: newJobId('a', 1) }, (id, t) => store.claimJob(id, t), run);
    await runJobOnce({ aoi_id: 'a', coords: { lat: 1, lng: 2 }, jobId: newJobId('a', 2) }, (id, t) => store.claimJob(id, t), run);
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('legacy jobs without a jobId still run', async () => {
    const run = vi.fn(async () => {});
    expect(await runJobOnce({ aoi_id: 'a', coords: { lat: 1, lng: 2 } }, async () => false, run)).toBe('ran');
  });
});
