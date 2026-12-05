import { describe, it, expect } from 'vitest';
import { processMonitoringJob, type AreaRecord } from '../backend/pipeline';
import { onScanComplete } from '../backend/alerts/evaluate';
import { analyzeRadarChange, RADAR_MIN_SQKM } from '../backend/analysis/radar_change';
import { indices } from '../backend/analysis/land_change';
import { MemoryStore, type AlertEvent } from '../backend/store';
import { bboxAround, type BandStack } from '../backend/data_fetcher/sentinel_fetcher';
import type { Boundary } from '../backend/legal/boundaries';
import { COVER, PASS_DAYS, TILE_KM, cellsInCircle, encodeCells, simDate } from '../backend/sim/model';
import {
  createSession, addCut, startPass, sessionWorld0, worldOnDay, simAoiId, sceneIdFor, parseSceneDay,
  DEFAULT_SIM_COORDS, MAX_EVENTS,
} from '../backend/sim/session';
import { buildSimDeps, summarizePass } from '../backend/sim/deps';

// ---------------------------------------------------------------------------
// A simulator session replays its cuts; buildSimDeps answers every imagery
// window of the REAL pipeline with the forest as it was on that window's date.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const WESTERN_GHATS = { name: 'Western Ghats', kind: 'World Heritage Site (natural or mixed)', strict: true };

/** Middle-of-tile clear-fell of ~1.6 ha (radius 72 m), forest cells only. */
function cutCells(session = createSession({ id: 'ses_test', now: NOW })) {
  const w0 = sessionWorld0(session);
  return Uint32Array.from(cellsInCircle(640, 640, 72).filter((i) => w0.cover[i] === COVER.FOREST));
}
const ndviAt = (b: BandStack, i: number) => indices({ b02: b.b02[i], b03: b.b03[i], b04: b.b04[i], b08: b.b08[i], b11: b.b11[i], b12: b.b12[i] }).ndvi;

describe('simulator session', () => {
  it('defaults to the demo protected area and labels the area as a simulation', () => {
    const s = createSession({ id: 'ses_a1', now: NOW });
    expect(s.coords).toEqual(DEFAULT_SIM_COORDS);
    expect(s.aoi_id).toBe(simAoiId('ses_a1'));
    expect(s.name.startsWith('SIM · ')).toBe(true);
    expect(s.startDate).toBe('2026-12-05');
    expect(s.clockDay).toBe(0);
    expect(createSession({ id: 'ses_a2', name: 'SIM · Kanha', now: NOW }).name).toBe('SIM · Kanha'); // no double prefix
  });

  it('records cuts the day after the last pass, and moves the clock 5 days per pass', () => {
    let s = createSession({ id: 'ses_b', now: NOW });
    s = addCut(s, 'clearfell', encodeCells(cutCells(s)));
    expect(s.events).toHaveLength(1);
    expect(s.events[0].day).toBe(1);
    const passing = startPass(s);
    expect(passing.clockDay).toBe(PASS_DAYS);
    expect(worldOnDay(passing, 0).cover[cutCells(s)[0]]).toBe(COVER.FOREST);
    expect(worldOnDay(passing, passing.clockDay).cover[cutCells(s)[0]]).toBe(COVER.FELLED);
    expect(() => addCut(s, 'clearfell', 'not base64!')).toThrow();
    expect(() => addCut(s, 'laser' as any, encodeCells([1]))).toThrow(/tool/);
  });

  it('caps the number of events in a session', () => {
    let s = createSession({ id: 'ses_c', now: NOW });
    for (let k = 0; k < MAX_EVENTS; k++) s = addCut(s, 'chainsaw', encodeCells([k]));
    expect(() => addCut(s, 'chainsaw', encodeCells([1]))).toThrow(/limit/);
  });

  it('scene ids carry the day and belong to one session only', () => {
    const s = createSession({ id: 'ses_d', now: NOW });
    expect(parseSceneDay(s, sceneIdFor(s, 25))).toBe(25);
    expect(parseSceneDay(s, sceneIdFor(s, -360))).toBe(-360);
    expect(() => parseSceneDay(s, 'S2A_MSIL2A_20261201')).toThrow();
    expect(() => parseSceneDay(createSession({ id: 'ses_other', now: NOW }), sceneIdFor(s, 5))).toThrow();
  });
});

describe('buildSimDeps — every window sees the forest of its own date', () => {
  const store = new MemoryStore();
  const base = createSession({ id: 'ses_w', now: NOW });
  const cells = cutCells(base);
  const passing = startPass(addCut(base, 'clearfell', encodeCells(cells)));
  const deps = buildSimDeps(passing, { store });
  const centre = cells[Math.floor(cells.length / 2)];

  it('time series: T0 after the cut; T-30, T-60 and the year-ago baseline before it', async () => {
    const ts = await deps.fetchTimeseries(passing.coords);
    expect(ts.satellite).toMatch(/simulat/i);
    expect(ts.bbox).toEqual(bboxAround(passing.coords, TILE_KM));
    expect(ts.windows.map((w) => w.label)).toEqual(['T0', 'T-30', 'T-60']);
    expect(ts.baseline?.label).toBe('T-365');
    expect(ts.windows[0].date).toBe(simDate(passing.startDate, passing.clockDay));
    expect(ts.baseline?.date).toBe(simDate(passing.startDate, passing.clockDay - 365));
    for (const w of [...ts.windows, ts.baseline!]) {
      expect(w.status).toBe('ok');
      expect(w.imageBase64!.startsWith('/9j/')).toBe(true);
    }
    const ndvi = async (sceneId: string) => ndviAt(await deps.fetchBands!(sceneId, ts.bbox), centre);
    expect(await ndvi(ts.windows[0].sceneId!)).toBeLessThan(0.45);
    for (const w of [ts.windows[1], ts.windows[2], ts.baseline!]) expect(await ndvi(w.sceneId!)).toBeGreaterThan(0.6);
  });

  it('pass-to-pass pair: previous pass before the cut, latest after', async () => {
    const pair = (await deps.fetchRecentPair!(passing.coords))!;
    expect(pair.gapDays).toBe(PASS_DAYS);
    expect(pair.latest.label).toBe('LATEST');
    expect(pair.previous.label).toBe('PREVIOUS');
    const bbox = bboxAround(passing.coords, TILE_KM);
    expect(ndviAt(await deps.fetchBands!(pair.previous.sceneId!, bbox), centre)).toBeGreaterThan(0.6);
    expect(ndviAt(await deps.fetchBands!(pair.latest.sceneId!, bbox), centre)).toBeLessThan(0.45);
  });

  it('radar: earlier same-orbit references before the cut, latest after', async () => {
    const big = startPass(addCut(base, 'clearfell', encodeCells(cellsInCircle(640, 640, 110))));
    const stack = (await buildSimDeps(big, { store }).fetchRadar!(big.coords))!;
    expect(stack.references.length).toBeGreaterThanOrEqual(2);
    expect(new Set([stack.latest.scene.relativeOrbit, ...stack.references.map((r) => r.scene.relativeOrbit)]).size).toBe(1);
    const r = analyzeRadarChange(stack, { width: TILE_KM, height: TILE_KM });
    expect(r.lossSqKm).toBeGreaterThanOrEqual(RADAR_MIN_SQKM);
  });

  it('a cloudy pass hides the newest image; pass-to-pass falls back to two older clear passes', async () => {
    const cloudy = buildSimDeps(passing, { store }, { cloudy: true });
    const ts = await cloudy.fetchTimeseries(passing.coords);
    expect(ts.windows[0].status).toBe('no_data');
    expect(ts.windows[0].reason).toMatch(/cloud/i);
    const pair = (await cloudy.fetchRecentPair!(passing.coords))!;
    expect(pair.latest.date).toBe(simDate(passing.startDate, passing.clockDay - PASS_DAYS));
  });

  it('YOLO is not run on simulated imagery; land cover excludes nothing; NDVI history is evergreen', async () => {
    expect(await deps.detect('x', { widthKm: 1, heightKm: 1, widthPx: 1, heightPx: 1 })).toEqual([]);
    const lc = (await deps.fetchLandcover!(passing.coords, bboxAround(passing.coords, TILE_KM), 128))!;
    expect(lc.exclude.every((v) => v === 0)).toBe(true);
    expect((await deps.fetchNdviSeries!(passing.coords))).toHaveLength(13);
  });
});

describe('a simulated clear-fell through the REAL pipeline', () => {
  it('inside a strict protected area → critical, logging, likely illegal, ≥ 2 signals, [simulation] alerts', async () => {
    const store = new MemoryStore();
    let s = createSession({ id: 'ses_e2e', now: NOW, protectedAreas: [WESTERN_GHATS] });
    s = startPass(addCut(s, 'clearfell', encodeCells(cutCells(s))));
    const bbox = bboxAround(s.coords, TILE_KM);
    const ghats: Boundary = {
      id: 'wdpa_ghats', name: 'Western Ghats', kind: 'protected_area', source: 'wdpa',
      rings: [[[bbox.minLng - 0.1, bbox.minLat - 0.1], [bbox.maxLng + 0.1, bbox.minLat - 0.1], [bbox.maxLng + 0.1, bbox.maxLat + 0.1], [bbox.minLng - 0.1, bbox.maxLat + 0.1]]],
      bbox: { minLng: bbox.minLng - 0.1, minLat: bbox.minLat - 0.1, maxLng: bbox.maxLng + 0.1, maxLat: bbox.maxLat + 0.1 },
    };
    const published: AlertEvent[] = [];
    let raised: AlertEvent[] = [];
    const deps = buildSimDeps(s, {
      store,
      context: {
        protectedAreas: async () => [WESTERN_GHATS],
        protectedBoundaries: async () => [ghats],
        isro: async () => ({ state: 'Kerala', layer: 'LULC', centre: { level1: 'Forest', level2: 'Evergreen', code: null }, classes: [{ level1: 'Forest', level2: 'Evergreen', code: null }], forestBaseline: true, source: 'ISRO Bhuvan' }),
      },
      afterScan: async (record) => onScanComplete(record, { store, publisher: { publish: async (e) => { published.push(e); } } }),
    }, { onEvents: (events) => { raised = events; } });
    await store.saveWatch({ aoi_id: s.aoi_id, userId: 'simulator', name: s.name, coords: s.coords, createdAt: NOW.toISOString(), simulation: true });

    const rec: AreaRecord = await processMonitoringJob({ aoi_id: s.aoi_id, coords: s.coords, name: s.name, simulation: true }, deps);
    expect(rec.status).toBe('done');
    expect(rec.simulation).toBe(true);
    expect(rec.priority).toBe('critical');
    expect(rec.drivers!.map((d) => d.type)).toContain('logging');
    expect(rec.legal!.verdict).toBe('likely_illegal');
    expect(rec.confidence!.confirmation).toBe('confirmed');
    expect(rec.confidence!.signals.length).toBeGreaterThanOrEqual(2);
    expect(rec.lostSqKm! * 100).toBeGreaterThan(1.2);
    expect(rec.lostSqKm! * 100).toBeLessThan(1.8);
    expect(rec.recent!.reliable).toBe(true);

    expect(raised.length).toBeGreaterThan(0);
    expect(raised.map((e) => e.type)).toEqual(expect.arrayContaining(['likely_illegal', 'protected_area']));
    expect(published.length).toBe(raised.length);
    expect(published.every((e) => e.simulation === true)).toBe(true);
    expect(raised.find((e) => e.type === 'likely_illegal')!.severity).toBe('critical');
    expect((await store.getWatch(s.aoi_id))!.lastPriority).toBe('critical');

    const summary = summarizePass(s, rec, raised);
    expect(summary).toMatchObject({ day: PASS_DAYS, status: 'done', priority: 'critical', legal: { verdict: 'likely_illegal' } });
    expect(summary.canopyLostHa).toBeGreaterThan(1.4);
    expect(summary.alerts.length).toBe(raised.length);
  });

  it('an untouched forest stays low priority and raises no alert', async () => {
    const store = new MemoryStore();
    const s = startPass(createSession({ id: 'ses_quiet', now: NOW }));
    let raised: AlertEvent[] = [];
    const deps = buildSimDeps(s, {
      store, context: { protectedAreas: async () => [WESTERN_GHATS] },
      afterScan: async (record) => onScanComplete(record, { store, publisher: { publish: async () => {} } }),
    }, { onEvents: (e) => { raised = e; } });
    const rec = await processMonitoringJob({ aoi_id: s.aoi_id, coords: s.coords, simulation: true }, deps);
    expect(rec.priority).toBe('low');
    expect(raised).toEqual([]);
  });
});
