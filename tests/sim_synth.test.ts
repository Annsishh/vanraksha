import { describe, it, expect } from 'vitest';
import { classifyPixel, analyzeLandChange, sceneShifted, THRESHOLDS, CHANGE_CLASSES, type ChangeClass } from '../backend/analysis/land_change';
import { analyzeRadarChange, RADAR_MIN_SQKM } from '../backend/analysis/radar_change';
import { seasonalProfile } from '../backend/analysis/seasonal';
import { COVER, GRID, CELLS, CELL_HA, cellsInCircle, makeWorld0, worldAt, type World, type Cover } from '../backend/sim/model';
import { synthBands, synthTrueColor, synthBackscatter, synthNdviSeries, synthLandcover, REFLECTANCE } from '../backend/sim/synth';
import type { BandStack } from '../backend/data_fetcher/sentinel_fetcher';
import type { S1Scene } from '../backend/data_fetcher/sentinel1_fetcher';

// ---------------------------------------------------------------------------
// Synthetic Sentinel-2 / Sentinel-1 data. The simulator must satisfy the REAL
// rules (THRESHOLDS, RADAR_THRESHOLDS are never touched): each kind of damage
// has to come out as the intended class when it goes through classifyPixel
// and analyzeLandChange, exactly like real imagery.
// ---------------------------------------------------------------------------

const EXTENT = { width: 1.28, height: 1.28 };
const THRESHOLDS_SNAPSHOT = JSON.stringify(THRESHOLDS);

/** All-forest world with a uniform canopy. */
function forestWorld(): World {
  return { cover: new Uint8Array(CELLS).fill(COVER.FOREST), canopy: new Uint8Array(CELLS).fill(220), changedDay: new Int16Array(CELLS).fill(-1) };
}

function withPatch(base: World, cells: number[], cover: Cover): World {
  const w = { cover: new Uint8Array(base.cover), canopy: new Uint8Array(base.canopy), changedDay: new Int16Array(base.changedDay) };
  for (const i of cells) { w.cover[i] = cover; w.canopy[i] = cover === COVER.FOREST ? 220 : 0; w.changedDay[i] = 1; }
  return w;
}

const pixel = (s: BandStack, i: number) => ({ b02: s.b02[i], b03: s.b03[i], b04: s.b04[i], b08: s.b08[i], b11: s.b11[i], b12: s.b12[i] });
const centre = 64 * GRID + 64;
// ~1.8 ha patch in the middle of the tile (radius 75 m)
const patch = cellsInCircle(645, 645, 75);

const TRANSITIONS: { from: Cover; to: Cover; expect: ChangeClass }[] = [
  { from: COVER.FOREST, to: COVER.FELLED, expect: 'vegetation_loss' },
  { from: COVER.FOREST, to: COVER.BARE, expect: 'bare_soil' },
  { from: COVER.FOREST, to: COVER.BURNED, expect: 'burned' },
  { from: COVER.FOREST, to: COVER.ROAD, expect: 'built_up' },
  { from: COVER.FOREST, to: COVER.PIT_WATER, expect: 'water' },
  { from: COVER.GRASS, to: COVER.FOREST, expect: 'regrowth' },
];

describe('synthetic Sentinel-2 bands', () => {
  for (const t of TRANSITIONS) {
    it(`${t.from === COVER.GRASS ? 'GRASS' : 'FOREST'} → cover ${t.to} reads as ${t.expect}`, () => {
      const before = withPatch(forestWorld(), patch, t.from);
      const after = withPatch(before, patch, t.to);
      const b = synthBands(before, { seed: 'pass-1' });
      const a = synthBands(after, { seed: 'pass-2' });

      // The clean reflectance table alone gives the class
      expect(classifyPixel(REFLECTANCE[t.from as Cover], REFLECTANCE[t.to as Cover])).toBe(t.expect);
      // …and so does a noisy, blurred pixel in the middle of the patch
      expect(classifyPixel(pixel(b, centre), pixel(a, centre))).toBe(t.expect);

      // Whole-tile analysis: most of the patch, and little else
      const lc = analyzeLandChange(b, a, EXTENT, { before: null, after: null }, { minNeighbours: 1 });
      const patchSqKm = patch.length * CELL_HA / 100;
      expect(lc.classes[t.expect].area_sqkm).toBeGreaterThan(patchSqKm * 0.7);
      expect(lc.classes[t.expect].area_sqkm).toBeLessThan(patchSqKm * 1.15);
      const others = CHANGE_CLASSES.filter((c) => c !== t.expect).reduce((s, c) => s + lc.classes[c].area_sqkm, 0);
      expect(others).toBeLessThan(patchSqKm * 0.1);
      expect(sceneShifted(lc)).toBe(false);
    });
  }

  it('shows no change between two passes over an untouched forest', () => {
    const w = makeWorld0('quiet');
    const lc = analyzeLandChange(synthBands(w, { seed: 'a' }), synthBands(w, { seed: 'b' }), EXTENT, { before: null, after: null }, { minNeighbours: 1 });
    const total = CHANGE_CLASSES.reduce((s, c) => s + lc.classes[c].area_sqkm, 0);
    expect(total).toBeLessThan(0.0005); // < 0.05 ha of noise
    expect(lc.validShare).toBe(1);
    expect(lc.forestShareBefore).toBeGreaterThan(0.85);
  });

  it('covers a cloudy pass with an invalid (cloud) mask', () => {
    const s = synthBands(makeWorld0('c'), { seed: 'monsoon', cloudFraction: 0.7 });
    const valid = s.valid.reduce((n, v) => n + v, 0) / s.valid.length;
    expect(valid).toBeGreaterThan(0.2);
    expect(valid).toBeLessThan(0.4);
  });

  it('never changes the production thresholds', () => {
    expect(JSON.stringify(THRESHOLDS)).toBe(THRESHOLDS_SNAPSHOT);
  });

  it('renders a true-colour JPEG at 512 px', () => {
    const jpg = synthTrueColor(synthBands(makeWorld0('x'), { seed: 'x' }));
    expect(jpg.startsWith('/9j/')).toBe(true); // JPEG magic in base64
    const buf = Buffer.from(jpg, 'base64');
    expect(buf.length).toBeGreaterThan(5000);
  });
});

describe('synthetic Sentinel-1 radar', () => {
  const scene = (id: string, datetime: string): S1Scene => ({ id, datetime, orbitState: 'descending', relativeOrbit: 63 });

  it('felled canopy loses enough VH backscatter to pass the real radar rules', () => {
    const w0 = withPatch(forestWorld(), [], COVER.FOREST);
    const big = cellsInCircle(645, 645, 120); // ~4.5 ha
    const w1 = withPatch(w0, big, COVER.FELLED);
    const r = analyzeRadarChange({
      latest: { scene: scene('s1-c', '2026-12-10T00:00:00Z'), data: synthBackscatter(w1, { seed: 'c' }) },
      references: [
        { scene: scene('s1-a', '2026-11-16T00:00:00Z'), data: synthBackscatter(w0, { seed: 'a' }) },
        { scene: scene('s1-b', '2026-11-28T00:00:00Z'), data: synthBackscatter(w0, { seed: 'b' }) },
      ],
    }, EXTENT);
    const patchSqKm = big.length * CELL_HA / 100;
    expect(r.lossSqKm).toBeGreaterThanOrEqual(RADAR_MIN_SQKM);
    expect(r.lossSqKm).toBeGreaterThan(patchSqKm * 0.5);
    expect(r.lossSqKm).toBeLessThan(patchSqKm * 1.3);
    expect(r.canopyShare).toBeGreaterThan(0.9);
    expect(r.meanVhDbReference!).toBeGreaterThan(-14);
  });

  it('shows no radar loss when nothing changed', () => {
    const w = forestWorld();
    const r = analyzeRadarChange({
      latest: { scene: scene('c', '2026-12-10T00:00:00Z'), data: synthBackscatter(w, { seed: 'c' }) },
      references: [{ scene: scene('a', '2026-11-16T00:00:00Z'), data: synthBackscatter(w, { seed: 'a' }) }],
    }, EXTENT);
    expect(r.lossSqKm).toBeLessThan(RADAR_MIN_SQKM);
  });
});

describe('other synthetic inputs', () => {
  it('NDVI history looks evergreen, so the deciduous filter does not fire', () => {
    const pts = synthNdviSeries(makeWorld0('s'), '2026-12-05', 'seed');
    expect(pts).toHaveLength(13);
    expect(pts[12].month).toBe('2026-12');
    const p = seasonalProfile(pts);
    expect(p.deciduous).toBe(false);
    expect(p.meanNdvi!).toBeGreaterThan(0.7);
  });

  it('land-cover reference excludes nothing over the forest', () => {
    const w0 = makeWorld0('lc');
    const ref = synthLandcover(w0, 128);
    expect(ref.exclude.every((v) => v === 0)).toBe(true);
    expect(ref.forestShare).toBeGreaterThan(0.85);
    expect(ref.agriUrbanShare).toBe(0);
    expect(ref.sources[0]).toMatch(/simulat/i);
  });

  it('replays to the same bands for the same world and seed', () => {
    const w0 = makeWorld0('det');
    const w = worldAt(w0, [], 0);
    const a = synthBands(w, { seed: 'p' }), b = synthBands(w, { seed: 'p' });
    expect(Array.from(a.b08.slice(0, 50))).toEqual(Array.from(b.b08.slice(0, 50)));
  });
});
