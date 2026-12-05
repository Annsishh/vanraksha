import { describe, it, expect, vi } from 'vitest';
import { runQuery } from '../backend/sources/overpass';
import { cachingHttp, memo, MemorySharedCache, isImmutableCropUrl } from '../backend/distributed/shared_cache';
import { combineReferences, ioKind, esaKind, type ReferenceMap } from '../backend/sources/landcover';
import { analyzeLandChangeDetailed, excludeChanges } from '../backend/analysis/land_change';
import { seasonalProfile, phenologyRisk } from '../backend/analysis/seasonal';
import { meanNdvi, pickMonthlyScenes, type BandStack, type NdviPoint } from '../backend/data_fetcher/sentinel_fetcher';
import { scoreConfidence } from '../backend/analysis/confidence';
import { estimateCarbon } from '../backend/analysis/carbon';
import { getBiomassCarbon } from '../backend/sources/biomass';
import { evaluateScan } from '../backend/alerts/evaluate';
import { processMonitoringJob, resampleMask, SCAN_STAGES, type AreaRecord } from '../backend/pipeline';
import type { TimeseriesResult, WindowResult } from '../backend/data_fetcher/sentinel_fetcher';

// ── Speed ────────────────────────────────────────────────────────────────────
describe('Overpass mirror race (regression: ~37 s sequential mirrors per scan)', () => {
  it('returns the first valid answer without waiting for a slow mirror, and aborts it', async () => {
    let aborted = false;
    const post = vi.fn((url: string, _b: unknown, cfg: any) => {
      if (url.includes('slow')) {
        return new Promise<{ data: any }>((_, reject) => cfg.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }));
      }
      return Promise.resolve<{ data: any }>({ data: { elements: [{ type: 'node', id: 1 }] } });
    });
    const t = Date.now();
    const out = await runQuery('q', { get: vi.fn(), post }, ['https://slow.test/i', 'https://fast.test/i'], 0);
    expect(out).toEqual([{ type: 'node', id: 1 }]);
    expect(Date.now() - t).toBeLessThan(500);
    expect(aborted).toBe(true);
  });

  it('ignores a mirror that answers 200 with an error page and uses the valid one', async () => {
    const post = vi.fn(async (url: string) => (url.includes('bad')
      ? { data: '<?xml version="1.0"?><osm><remark>runtime error: open64</remark></osm>' }
      : { data: { elements: [] } }));
    expect(await runQuery('q', { get: vi.fn(), post }, ['https://bad.test/i', 'https://good.test/i'], 0)).toEqual([]);
  });

  it('dedupes repeated mirror URLs (one request each)', async () => {
    const post = vi.fn(async () => ({ data: { elements: [] } }));
    await runQuery('q', { get: vi.fn(), post }, ['https://a.test/i', 'https://a.test/i'], 0);
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe('shared cache', () => {
  const CROP = 'https://planetarycomputer.microsoft.com/api/data/v1/item/bbox/1,2,3,4/64x64.png?collection=sentinel-2-l2a&item=S2A_XYZ&assets=SCL';

  it('treats only item-specific Planetary Computer renders as immutable', () => {
    expect(isImmutableCropUrl(CROP)).toBe(true);
    expect(isImmutableCropUrl('https://planetarycomputer.microsoft.com/api/stac/v1/search')).toBe(false);
    expect(isImmutableCropUrl('https://overpass-api.de/api/interpreter')).toBe(false);
  });

  it('serves the second request for the same crop from cache, and shares concurrent downloads', async () => {
    const get = vi.fn(async () => ({ data: Buffer.from([1, 2, 3]), headers: { 'content-type': 'image/png' } }));
    const http = cachingHttp({ get, post: vi.fn() }, new MemorySharedCache());
    const [a, b] = await Promise.all([http.get(CROP, { responseType: 'arraybuffer' }), http.get(CROP, { responseType: 'arraybuffer' })]);
    const c = await http.get(CROP, { responseType: 'arraybuffer' });
    expect(get).toHaveBeenCalledTimes(1);
    for (const r of [a, b, c]) expect(Buffer.from(r.data)).toEqual(Buffer.from([1, 2, 3]));
    expect(c.headers['content-type']).toBe('image/png');
  });

  it('never caches an error page served with 200', async () => {
    const get = vi.fn(async () => ({ data: Buffer.from('{"detail":"busy"}'), headers: { 'content-type': 'application/json' } }));
    const http = cachingHttp({ get, post: vi.fn() }, new MemorySharedCache());
    await http.get(CROP, { responseType: 'arraybuffer' });
    await http.get(CROP, { responseType: 'arraybuffer' });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('memo caches results, and a load that finishes after the caller gave up still fills the cache', async () => {
    const cache = new MemorySharedCache();
    let release!: (v: { n: number }) => void;
    const slow = vi.fn((_key: string) => new Promise<{ n: number }>((r) => { release = r; }));
    const fn = memo(cache, 'ctx', 60, slow);
    const first = fn('x');
    const timeout = await Promise.race([first.then(() => 'value'), new Promise((r) => setTimeout(() => r('timeout'), 10))]);
    expect(timeout).toBe('timeout');          // the pipeline moved on without it
    release({ n: 7 });
    await first;
    expect(await fn('x')).toEqual({ n: 7 });  // next scan: instant, from cache
    expect(slow).toHaveBeenCalledTimes(1);
  });
});

// ── Accuracy: independent land cover ─────────────────────────────────────────
const map = (collection: string, values: number[]): ReferenceMap => ({ collection, itemId: 'x', year: '2023', width: values.length, height: 1, values: Uint8Array.from(values) });

describe('land-cover reference (regression: harvested fields reported as forest loss)', () => {
  it('excludes a pixel only when both maps agree it is cropland/built-up', () => {
    // pixel: 0 both crops, 1 IO crops/ESA trees, 2 both trees, 3 IO built/ESA crops, 4 no data in IO
    const ref = combineReferences([
      { map: map('io', [5, 5, 2, 7, 0]), kind: ioKind },
      { map: map('esa', [40, 10, 10, 40, 40]), kind: esaKind },
    ])!;
    expect(Array.from(ref.exclude)).toEqual([1, 0, 0, 1, 1]);
    expect(ref.forestShare).toBeCloseTo(2 / 5);
  });

  it('uses a single map on its own when the other is unavailable', () => {
    const ref = combineReferences([{ map: map('io', [5, 2]), kind: ioKind }])!;
    expect(Array.from(ref.exclude)).toEqual([1, 0]);
  });
});

function stack(cells: ('forest' | 'soil' | 'leafoff')[]): BandStack {
  const v = {
    forest: { b02: 0.02, b03: 0.04, b04: 0.03, b08: 0.30, b11: 0.15, b12: 0.07 },
    soil: { b02: 0.08, b03: 0.12, b04: 0.18, b08: 0.24, b11: 0.32, b12: 0.28 },
    leafoff: { b02: 0.04, b03: 0.06, b04: 0.10, b08: 0.22, b11: 0.20, b12: 0.12 }, // NDVI 0.375 → canopy thinning
  };
  const n = cells.length;
  const band = (k: keyof typeof v.forest) => Float32Array.from(cells.map((c) => v[c][k]));
  return { width: n, height: 1, b02: band('b02'), b03: band('b03'), b04: band('b04'), b08: band('b08'), b11: band('b11'), b12: band('b12'), valid: new Uint8Array(n).fill(1) };
}

describe('excludeChanges', () => {
  it('drops excluded pixels, recomputes class areas and records what was filtered', () => {
    const d = analyzeLandChangeDetailed(stack(['forest', 'forest', 'forest', 'forest']), stack(['soil', 'soil', 'forest', 'forest']), { width: 0.04, height: 0.01 });
    expect(d.result.classes.bare_soil.pixels).toBe(2);
    const out = excludeChanges(d, (i) => i === 0, 'cropland');
    expect(out.result.classes.bare_soil.pixels).toBe(1);
    expect(out.result.classes.bare_soil.area_sqkm).toBeCloseTo(d.result.pixelAreaSqKm);
    expect(out.result.excluded).toEqual([{ reason: 'cropland', sqKm: d.result.pixelAreaSqKm }]);
    expect(out.result.changeMapBase64).not.toBe(d.result.changeMapBase64);
  });

  it('returns the same object when nothing is dropped', () => {
    const d = analyzeLandChangeDetailed(stack(['forest']), stack(['soil']), { width: 0.01, height: 0.01 });
    expect(excludeChanges(d, () => false, 'x')).toBe(d);
  });

  it('resamples a mask to the band grid', () => {
    expect(Array.from(resampleMask(Uint8Array.from([1, 0, 0, 1]), 2, 2, 4, 4))).toEqual([
      1, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 1,
    ]);
  });
});

// ── Accuracy: seasonal / deciduous check ─────────────────────────────────────
const series13 = (f: (m: number) => number): NdviPoint[] => Array.from({ length: 13 }, (_, i) => {
  const d = new Date(Date.UTC(2025, 11 + i, 15));
  return { month: d.toISOString().slice(0, 7), date: d.toISOString().slice(0, 10), sceneId: `s${i}`, ndvi: f(d.getUTCMonth() + 1), validShare: 1 };
});

describe('seasonal profile', () => {
  it('flags a dry-deciduous tile (big Mar–May dip) and computes the year-over-year anomaly', () => {
    const p = seasonalProfile(series13((m) => (m >= 3 && m <= 5 ? 0.35 : 0.75)));
    expect(p.deciduous).toBe(true);
    expect(p.lowMonths).toEqual([3, 4, 5]);
    expect(p.yearAgo?.month).toBe('2025-12');
    expect(p.anomaly).toBeCloseTo(0);
  });

  it('calls an evergreen tile stable', () => {
    const p = seasonalProfile(series13(() => 0.8));
    expect(p.deciduous).toBe(false);
    expect(phenologyRisk(p, -0.2)).toBe(false);
  });

  it('phenology risk only when the tile is deciduous AND the whole canopy browned', () => {
    const p = seasonalProfile(series13((m) => (m >= 3 && m <= 5 ? 0.35 : 0.75)));
    expect(phenologyRisk(p, -0.12)).toBe(true);
    expect(phenologyRisk(p, -0.01)).toBe(false);   // patchy loss in a deciduous forest = real
    expect(phenologyRisk(null, -0.3)).toBe(false);
  });

  it('needs at least four clear months', () => {
    expect(seasonalProfile(series13(() => 0.7).slice(0, 3)).amplitude).toBeNull();
  });

  it('meanNdvi skips cloudy pixels; pickMonthlyScenes keeps the clearest per month', () => {
    const r = meanNdvi(Float32Array.from([0.1, 0.1]), Float32Array.from([0.3, 0.9]), Uint8Array.from([1, 0]));
    expect(r.ndvi).toBeCloseTo(0.5);
    expect(r.validShare).toBe(0.5);
    const m = pickMonthlyScenes([
      { id: 'a', datetime: '2026-01-05T00:00:00Z', tileCloudCover: 50 },
      { id: 'b', datetime: '2026-01-20T00:00:00Z', tileCloudCover: 5 },
      { id: 'c', datetime: '2026-01-25T00:00:00Z', tileCloudCover: 30 },
      { id: 'd', datetime: '2026-02-02T00:00:00Z', tileCloudCover: 10 },
    ], 2);
    expect([...m.keys()]).toEqual(['2026-01', '2026-02']);
    expect(m.get('2026-01')!.map((s) => s.id)).toEqual(['b', 'c']);
  });
});

// ── Accuracy: confidence, carbon, alert gating ───────────────────────────────
const lc = (lostSqKm: number, validShare = 0.95) => {
  const zero = { pixels: 0, area_sqkm: 0, share: 0 };
  return {
    beforeDate: '2025-12-01', afterDate: '2026-12-01', validShare, pixelAreaSqKm: 0.0001,
    classes: { vegetation_loss: { ...zero, area_sqkm: lostSqKm }, bare_soil: zero, built_up: zero, burned: zero, water: zero, regrowth: zero },
    forestShareBefore: 0.8, forestShareAfter: 0.7, changeMapBase64: '', method: 'rules',
  };
};
const baseInput = {
  landChange: null, recent: null, radarLossSqKm: null, yoloGrowthSqKm: null, yoloCorroborated: true,
  fireCount: 0, drivers: [], previousLostSqKm: null, phenologyFiltered: false, referenceApplied: true, validShare: 0.95,
};

describe('confidence score', () => {
  it('two independent instruments → confirmed, high score', () => {
    const c = scoreConfidence({ ...baseInput, landChange: lc(0.02), radarLossSqKm: 0.02 });
    expect(c.confirmation).toBe('confirmed');
    expect(c.signals).toEqual(['Sentinel-2 year-over-year change', 'Sentinel-1 radar backscatter drop']);
    expect(c.level).toBe('high');
  });

  it('one signal → suspected; leaf-off discount lowers the score', () => {
    const a = scoreConfidence({ ...baseInput, landChange: lc(0.02) });
    const b = scoreConfidence({ ...baseInput, landChange: lc(0.02), phenologyFiltered: true });
    expect(a.confirmation).toBe('suspected');
    expect(b.score).toBeLessThan(a.score);
  });

  it('repeat detection on the previous scan counts as a second, independent date', () => {
    expect(scoreConfidence({ ...baseInput, landChange: lc(0.02), previousLostSqKm: 0.015 }).confirmation).toBe('confirmed');
  });

  it('rates a clean "no change" verdict with good data highly', () => {
    const c = scoreConfidence({ ...baseInput, landChange: lc(0), recent: { reliable: true, lostSqKm: 0 } });
    expect(c.subject).toBe('no_loss');
    expect(c.confirmation).toBe('none');
    expect(c.score).toBeGreaterThanOrEqual(70);
  });

  it('scores are capped at 95 — an evidence score never claims certainty', () => {
    const c = scoreConfidence({ ...baseInput, landChange: lc(0.5), recent: { reliable: true, lostSqKm: 0.1 }, radarLossSqKm: 0.2,
      yoloGrowthSqKm: 0.1, previousLostSqKm: 0.4, fireCount: 3, drivers: [{ type: 'fire', label: 'f', area_sqkm: 0.1, confidence: 'high', evidence: [] }] });
    expect(c.score).toBe(95);
  });
});

describe('carbon from local biomass', () => {
  it('uses the tile biomass when given, and keeps the national all-pools figure as the upper bound', () => {
    const local = estimateCarbon(0.01, 101, { tcPerHa: 40, source: 'HGB' });
    expect(local.basis).toBe('local');
    expect(local.co2Tonnes).toBeCloseTo(1 * 40 * 44 / 12);
    expect(local.co2UpperTonnes).toBeCloseTo(1 * 101 * 44 / 12);
    expect(estimateCarbon(0.01).basis).toBe('national');
  });

  it('reads HGB values ×0.1 and averages the sample points', async () => {
    const get = vi.fn(async () => ({ data: { values: [302, 97] } }));
    const b = await getBiomassCarbon({ minLng: 75, minLat: 13, maxLng: 75.01, maxLat: 13.01 }, { get, post: vi.fn() });
    expect(get).toHaveBeenCalledTimes(5);
    expect(b.aboveTcPerHa).toBeCloseTo(30.2);
    expect(b.totalTcPerHa).toBeCloseTo(39.9);
  });

  it('fails clearly when no sample point answers', async () => {
    await expect(getBiomassCarbon({ minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 }, { get: vi.fn(async () => { throw new Error('x'); }), post: vi.fn() }))
      .rejects.toThrow(/unavailable/);
  });
});

describe('alert gating on confidence', () => {
  const rec = (confidence: AreaRecord['confidence']): AreaRecord => ({
    aoi_id: 'a', status: 'done', coords: { lat: 1, lng: 1 }, trend: 'active_deforestation', areas: [0.3, 0.2, 0.1],
    lostSqKm: 0.3, priority: 'high', updatedAt: '2026-12-04T00:00:00Z', confidence,
  });
  const prev = { latestArea: 0.1, lastSummary: null };

  it('suppresses trend and growth alerts for a low-confidence single signal', () => {
    const events = evaluateScan(rec({ score: 30, level: 'low', confirmation: 'suspected', signals: ['x'], factors: [], subject: 'loss' }), prev);
    expect(events.map((e) => e.type)).toEqual([]);
  });

  it('alerts on confirmed loss and states the confidence in the message', () => {
    const events = evaluateScan(rec({ score: 82, level: 'high', confirmation: 'confirmed', signals: ['A', 'B'], factors: [], subject: 'loss' }), prev);
    expect(events.map((e) => e.type)).toEqual(['active_deforestation', 'growth']);
    expect(events[0].message).toMatch(/Confidence 82\/100 \(confirmed: A, B\)/);
    expect(events[0].params).toMatchObject({ confidence: 82, confirmation: 'confirmed' });
  });
});

// ── Pipeline integration of the accuracy filters ─────────────────────────────
describe('pipeline accuracy filters and live progress', () => {
  const win = (label: WindowResult['label'], sceneId: string, date: string): WindowResult => ({
    label, status: 'ok', windowStart: '', windowEnd: '', date, sceneId, cloudFraction: 0, imageBase64: 'img',
  });
  const ts = (): TimeseriesResult => ({
    satellite: 'S2', bbox: { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 }, extentKm: { width: 0.04, height: 0.01 }, imageSize: 4,
    windows: [win('T0', 'now', '2026-12-01'), win('T-30', 'm30', '2026-11-01'), win('T-60', 'm60', '2026-10-01')],
    baseline: win('T-365', 'base', '2025-12-01'),
  });
  const run = (extra: Partial<Parameters<typeof processMonitoringJob>[1]>, after: ('forest' | 'soil' | 'leafoff')[]) => processMonitoringJob(
    { aoi_id: 'p', coords: { lat: 1, lng: 1 } },
    {
      fetchTimeseries: async () => ts(),
      detect: async () => [],
      fetchBands: async (id) => (id === 'base' ? stack(['forest', 'forest', 'forest', 'forest']) : stack(after)),
      store: { setAreaHistory: async () => {} },
      ...extra,
    },
  );

  it('cropland pixels from the reference maps are not counted as loss', async () => {
    const rec = await run({
      fetchLandcover: async () => ({ sources: ['io 2023'], width: 4, height: 1, exclude: Uint8Array.from([1, 1, 0, 0]), forestShare: 0.5, agriUrbanShare: 0.5 }),
    }, ['soil', 'soil', 'soil', 'soil']);
    expect(rec.landChange!.classes.bare_soil.pixels).toBe(2);
    expect(rec.landChange!.excluded![0].reason).toMatch(/Cropland/);
    expect(rec.landcover).toMatchObject({ sources: ['io 2023'] });
    expect(rec.confidence!.factors.some((f) => /land-cover/.test(f.label))).toBe(true);
  });

  it('deciduous leaf-off drops canopy-thinning pixels but keeps bare soil', async () => {
    const rec = await run({
      fetchNdviSeries: async () => series13((m) => (m >= 3 && m <= 5 ? 0.35 : 0.75)),
    }, ['leafoff', 'leafoff', 'leafoff', 'soil']);
    expect(rec.seasonal!.deciduous).toBe(true);
    expect(rec.landChange!.classes.vegetation_loss.pixels).toBe(0);
    expect(rec.landChange!.classes.bare_soil.pixels).toBe(1);
    expect(rec.landChange!.excluded!.some((e) => /leaf-off/.test(e.reason))).toBe(true);
  });

  it('reports every stage live, records timings and uses local biomass for CO₂', async () => {
    const stages: string[] = [];
    const rec = await run({
      onProgress: (_id, p) => stages.push(p.stage),
      fetchBiomass: async () => ({ aboveTcPerHa: 30, belowTcPerHa: 10, totalTcPerHa: 40, samples: 5, source: 'HGB' }),
    }, ['soil', 'soil', 'forest', 'forest']);
    expect(stages).toEqual([...SCAN_STAGES]);
    expect(rec.timings).toMatchObject({ imagery: expect.any(Number), total: expect.any(Number) });
    expect(rec.carbon!.basis).toBe('local');
    expect(rec.confidence).toBeDefined();
  });

  it('slow OpenStreetMap context only holds the scan for the short context budget', async () => {
    const t = Date.now();
    const rec = await run({
      contextTimeoutMs: 50,
      sourceTimeoutMs: 5000,
      context: { osm: () => new Promise(() => {}), exposure: () => new Promise(() => {}) },
    }, ['soil', 'forest', 'forest', 'forest']);
    expect(Date.now() - t).toBeLessThan(1000);
    expect(rec.sourceErrors).toMatchObject({ osm: expect.stringMatching(/timed out/), exposure: expect.stringMatching(/timed out/) });
  });

  it('a broken accuracy source is recorded, never fatal', async () => {
    const rec = await run({ fetchLandcover: async () => { throw new Error('PC 503'); } }, ['soil', 'forest', 'forest', 'forest']);
    expect(rec.status).toBe('done');
    expect(rec.sourceErrors?.landcover).toMatch(/503/);
  });
});
