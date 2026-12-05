import { describe, it, expect, vi } from 'vitest';
import { processRegionTile, promotionScore, type Region, type RegionTile, type ScreenDeps } from '../backend/regions';
import { MemoryStore } from '../backend/store';
import { evaluateScan } from '../backend/alerts/evaluate';
import { formatText } from '../backend/alerts/channels';
import { voiceScript, sampleEvent, LANGUAGES } from '../backend/alerts/i18n';
import { jobFor } from '../backend/scheduler';
import { processMonitoringJob, type AreaRecord, type MonitoringJob } from '../backend/pipeline';
import type { BandStack, TimeseriesResult } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Autopilot promotions: wait until the whole district is screened, then give
// the full scans to the tiles that lost the most forest (not the first ones
// screened); tag them so their alerts say "Found by Autopilot in <district>".
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');

/** Bands where the first `rows` rows of the tile lost their canopy this year. */
function stack(rows: number): BandStack {
  const n = 128 * 128, f = (v: number) => new Float32Array(n).fill(v);
  const b: BandStack = { width: 128, height: 128, b02: f(0.025), b03: f(0.05), b04: f(0.03), b08: f(0.33), b11: f(0.15), b12: f(0.07), valid: new Uint8Array(n).fill(1) };
  for (let i = 0; i < rows * 128; i++) { b.b04[i] = 0.09; b.b08[i] = 0.19; b.b11[i] = 0.25; b.b12[i] = 0.12; }
  return b;
}
/** Tile k loses k × 2 rows (≈ 2.6 ha per step) — tile 4 the most. */
const screenFor = (k: number): ScreenDeps => ({
  selectScene: vi.fn(async (_c, _b, w) => ({ label: w.label, windowStart: '', windowEnd: '', status: 'ok' as const, date: '2026-11-20', sceneId: `${w.label}_${k}`, cloudFraction: 0, imageBase64: 'img' })),
  fetchBands: vi.fn(async (id: string) => stack(id.startsWith('T-365') ? 0 : 2 + k * 2)),
  now: () => NOW,
});

async function districtRun(tileCount = 5, maxPromotions = 2) {
  const store = new MemoryStore(() => NOW.getTime());
  const region: Region = {
    id: 'reg_bel', name: 'Autopilot · Bellary, Karnataka', userId: 'autopilot', bounds: { south: 15, west: 76, north: 15.1, east: 76.1 },
    rows: 1, cols: tileCount, tileKm: 1.28, tileCount, createdAt: NOW.toISOString(), kind: 'district',
    district: { id: 'karnataka-bellary', name: 'Bellary', state: 'Karnataka' }, maxPromotions,
  };
  await store.saveRegion(region);
  const tiles: RegionTile[] = Array.from({ length: tileCount }, (_, k) => ({
    regionId: 'reg_bel', index: k, row: 0, col: k, center: { lat: 15.05, lng: 76 + k * 0.012 },
    bbox: { minLng: 76 + k * 0.012, minLat: 15.044, maxLng: 76.012 + k * 0.012, maxLat: 15.056 }, status: 'queued', updatedAt: '',
  }));
  await store.saveRegionTiles('reg_bel', tiles);
  const enqueue = vi.fn(async (_j: MonitoringJob) => {});
  const run = (k: number) => processRegionTile({ kind: 'region_tile', aoi_id: `reg_bel_t${k}`, regionId: 'reg_bel', index: k, jobId: `j${k}` }, { store, screen: screenFor(k), enqueue });
  return { store, enqueue, run };
}

describe('district promotions', () => {
  it('promotes nothing until the district is screened, then the biggest losses first', async () => {
    const { store, enqueue, run } = await districtRun(5, 2);
    for (const k of [0, 1, 2, 3]) await run(k);
    expect(enqueue).not.toHaveBeenCalled(); // tile 4 (the biggest loss) is still queued
    await run(4);
    expect(enqueue.mock.calls.map(([j]) => j.aoi_id).sort()).toEqual(['reg_bel_t3', 'reg_bel_t4']);
    const tiles = await store.getRegionTiles('reg_bel');
    expect(tiles.filter((t) => t.aoi_id).map((t) => t.index).sort()).toEqual([3, 4]);
    expect(tiles.find((t) => t.index === 0)!.reason).toMatch(/smaller loss than the 2 tiles/i);
    // The full scans are tagged as Autopilot finds
    expect(enqueue.mock.calls[0][0]).toMatchObject({ autopilot: { district: 'Bellary', state: 'Karnataka' } });
    expect(await store.getWatch('reg_bel_t4')).toMatchObject({ autopilot: { regionId: 'reg_bel', district: 'Bellary', state: 'Karnataka' } });
  });

  it('counts a redelivered tile job once (Kafka is at-least-once)', async () => {
    const { enqueue, run } = await districtRun(3, 5);
    await run(0); await run(0); await run(1);
    expect(enqueue).not.toHaveBeenCalled();
    await run(2);
    expect(enqueue).toHaveBeenCalledTimes(3);
    await run(2); // a late duplicate after the end: no second round of promotions
    expect(enqueue).toHaveBeenCalledTimes(3);
  });
});

describe('ranking flagged tiles', () => {
  it('a hazy (brightness-shifted) tile counts with half its loss — a 29 ha suspect still beats a clean 1.2 ha tile', () => {
    // Real Bellary run: the 3 biggest flagged tiles (29, 21, 12 ha) were hazy and got no full scan under a strict "clean first" rule
    expect(promotionScore({ lostSqKm: 0.291, shifted: true })).toBeGreaterThan(promotionScore({ lostSqKm: 0.012 }));
    expect(promotionScore({ lostSqKm: 0.06, shifted: true })).toBeLessThan(promotionScore({ lostSqKm: 0.08 }));
  });
});

describe('"Found by Autopilot" in the alerts', () => {
  it('the tag travels job → record → alert params, and rescans keep it', async () => {
    const series: TimeseriesResult = { satellite: 'S2', bbox: { minLng: 76, minLat: 15, maxLng: 76.01, maxLat: 15.01 }, extentKm: { width: 1.28, height: 1.28 }, imageSize: 512, windows: [] };
    const rec = await processMonitoringJob({ aoi_id: 'reg_bel_t4', coords: { lat: 15.05, lng: 76.05 }, autopilot: { district: 'Bellary', state: 'Karnataka' } }, {
      fetchTimeseries: async () => series, detect: async () => [], store: { setAreaHistory: async () => {} },
    });
    expect(rec.autopilot).toEqual({ district: 'Bellary', state: 'Karnataka' });
    const record: AreaRecord = { ...rec, status: 'done', priority: 'high', legal: { verdict: 'likely_illegal', headline: 'x', reasons: [] } as any, updatedAt: NOW.toISOString() };
    const [e] = evaluateScan(record, { latestArea: null, lastSummary: null }, { now: NOW });
    expect(e.params!.autopilot).toBe('Bellary, Karnataka');
    expect(jobFor({ aoi_id: 'reg_bel_t4', userId: 'u', name: 'n', coords: { lat: 15, lng: 76 }, createdAt: '', autopilot: { regionId: 'reg_bel', district: 'Bellary', state: 'Karnataka' } }))
      .toMatchObject({ autopilot: { district: 'Bellary', state: 'Karnataka' } });
  });

  for (const lang of LANGUAGES) {
    it(`text and voice (${lang}) say Autopilot found it`, () => {
      const e = { ...sampleEvent('likely_illegal', NOW), test: undefined, params: { ...sampleEvent('likely_illegal', NOW).params, autopilot: 'Bellary, Karnataka' } };
      expect(formatText(e, false, lang)).toMatch(/Autopilot[^\n]*Bellary, Karnataka|Bellary, Karnataka[^\n]*Autopilot/);
      expect(formatText({ ...e, params: { ...e.params, autopilot: undefined as any } }, false, lang)).not.toMatch(/Autopilot/);
      expect(voiceScript(e, lang)).toMatch(/Autopilot/);
    });
  }
});
