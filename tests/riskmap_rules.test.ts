import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import { NOT_SCORED, RISK_RULES, accessKindOf, canopyFromNdvi, cellPoints, reasonsText, rulesMet, type CellFacts } from '../backend/riskmap/rules';
import { cellAt, gridStats, scorePart, type PartLayers } from '../backend/riskmap/score';
import { decodeGrid, encodeGrid, renderHeatmap } from '../backend/riskmap/codec';

// The blueprint's four rules, exactly: gully/low ground +30, within 300 m of
// water +30, under 70 %+ canopy +20, within 3 km of the forest edge or a
// road +20. Checked at every boundary, then on a made-up forest.

const facts = (f: Partial<CellFacts> = {}): CellFacts => ({ lowGround: null, waterM: null, canopyPct: null, tree: true, accessM: null, ...f });

describe('the four rules', () => {
  it('adds up to 100 when all four are met', () => {
    expect(cellPoints(facts({ lowGround: 'valley', waterM: 120, canopyPct: 85, accessM: 1900 }))).toBe(100);
    expect(cellPoints(facts())).toBe(0);
    expect(RISK_RULES.lowGround.points + RISK_RULES.water.points + RISK_RULES.canopy.points + RISK_RULES.access.points).toBe(100);
  });

  it('gully or low ground: +30 for a valley or a flat pocket', () => {
    expect(cellPoints(facts({ lowGround: 'valley' }))).toBe(30);
    expect(cellPoints(facts({ lowGround: 'pocket' }))).toBe(30);
  });

  it('water: +30 up to 300 m, not at 301 m', () => {
    expect(cellPoints(facts({ waterM: 300 }))).toBe(30);
    expect(cellPoints(facts({ waterM: 301 }))).toBe(0);
    expect(cellPoints(facts({ waterM: 0 }))).toBe(30);
  });

  it('canopy: +20 from 70 %, and only where the land-cover map says trees', () => {
    expect(cellPoints(facts({ canopyPct: 70 }))).toBe(20);
    expect(cellPoints(facts({ canopyPct: 69 }))).toBe(0);
    expect(cellPoints(facts({ canopyPct: 95, tree: false }))).toBe(0); // lush grass is not canopy
    expect(cellPoints(facts({ canopyPct: null }))).toBe(0);           // cloud: unknown, no points
  });

  it('access: +20 up to 3 km from the forest edge, a road or a village', () => {
    expect(cellPoints(facts({ accessM: 3000 }))).toBe(20);
    expect(cellPoints(facts({ accessM: 3001 }))).toBe(0);
  });

  it('turns NDVI into canopy % (0.2 → 0 %, 0.8 → 100 %)', () => {
    expect(canopyFromNdvi(0.2)).toBe(0);
    expect(canopyFromNdvi(0.8)).toBe(100);
    expect(canopyFromNdvi(Math.fround(0.62))).toBe(70);
    expect(canopyFromNdvi(Math.fround(0.61))).toBe(68);
    expect(canopyFromNdvi(-0.3)).toBe(0);
    expect(canopyFromNdvi(0.95)).toBe(100);
  });

  it('explains a cell in plain words', () => {
    const r = reasonsText({ ...facts({ lowGround: 'valley', waterM: 120, canopyPct: 82, accessM: 1900 }), waterSource: 'terrain', accessKind: 'road' });
    expect(r).toEqual(['valley or gully', 'stream (traced from terrain) 120 m', 'canopy 82%', 'road 1.9 km']);
    expect(reasonsText({ ...facts({ waterM: 0, canopyPct: null }), waterSource: 'ndwi', accessKind: null })).toEqual(['at open water', 'canopy unknown (cloud)']);
    expect(reasonsText({ ...facts({ waterM: 0, canopyPct: 75 }), waterSource: 'terrain', accessKind: null })[0]).toBe('on a stream (traced from terrain)');
    expect(rulesMet(facts({ waterM: 400 })).water).toBe(false);
  });
});

// A made-up 600 × 600 m forest (20 × 20 cells) with a 300 m margin (10 cells):
// trees, a strip of grass in the east, fields beyond the west edge, a pond.
function forest(opts: { roads?: boolean } = {}): PartLayers {
  const pad = 10, W = 20, H = 20, w = W + 2 * pad, h = H + 2 * pad, n = w * h;
  const z = new Float32Array(n), demValid = new Uint8Array(n).fill(1), cover = new Uint8Array(n).fill(10);
  const ndvi = new Float32Array(n).fill(0.9), ndwi = new Float32Array(n).fill(-0.5), clear = new Uint8Array(n).fill(1);
  const P = (r: number, c: number) => (r + pad) * w + (c + pad); // inner cell → padded index
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    z[y * w + x] = 100 + x * 0.5;            // a gentle even slope: no valleys, no streams
    if (x < 4) cover[y * w + x] = 40;        // fields beyond the west edge: the forest edge
    if (x >= pad + 15) cover[y * w + x] = 30; // grass in the east
  }
  ndwi[P(10, 15)] = 0.3;                      // a pond
  ndvi[P(5, 5)] = 0.61; ndvi[P(5, 6)] = 0.62; // canopy 68 % and 70 %
  clear[P(10, 10)] = 0;                       // a cloud
  const outline = new Uint8Array(W * H).fill(1);
  outline[0] = 0;                             // outside the protected area's outline
  let roads: Uint8Array | null = null;
  if (opts.roads) { roads = new Uint8Array(n); for (let y = 0; y < h; y++) roads[y * w + pad + 19] = 1; }
  return { width: w, height: h, pad, innerWidth: W, innerHeight: H, z, demValid, cover, ndvi, ndwi, clear, roads, villages: null, outline };
}

describe('scoring a made-up forest', () => {
  const g = scorePart(forest());
  const cell = (r: number, c: number) => cellAt(g, r * 20 + c);

  it('scores every rule on the right cells', () => {
    expect(cell(10, 5)).toMatchObject({ points: 70, waterM: 300, waterSource: 'ndwi', canopyPct: 100, tree: true, accessKind: 'edge' });
    expect(cell(10, 4)!.points).toBe(40);                                       // 330 m from the pond: no water points
    expect(cell(10, 15)).toMatchObject({ points: 50, waterM: 0, tree: false }); // the grassy pond bank: no canopy points
    expect(cell(5, 5)).toMatchObject({ points: 20, canopyPct: 68 });            // canopy just under 70 %
    expect(cell(5, 6)).toMatchObject({ points: 40, canopyPct: 70 });
    expect(cell(10, 10)).toMatchObject({ points: 50, canopyPct: null, clear: false }); // under the cloud: canopy unknown
  });

  it('does not score cells outside the outline or on fields', () => {
    expect(g.score[0]).toBe(NOT_SCORED);
    expect(cellAt(g, 0)).toBeNull();
    const fields = forest(); fields.cover.fill(40);
    expect([...scorePart(fields).score].every((s) => s === NOT_SCORED)).toBe(true);
  });

  it('measures access from the forest edge, or from a road when one is closer', () => {
    expect(cell(3, 0)).toMatchObject({ accessKind: 'edge', accessM: 200 }); // edge at padded column 3: 7 cells = 210 m, stored in 50 m steps
    const withRoad = scorePart(forest({ roads: true }));
    expect(cellAt(withRoad, 3 * 20 + 18)).toMatchObject({ accessKind: 'road', accessM: 50 });
    expect(accessKindOf(withRoad.flags[3 * 20 + 18])).toBe('road');
  });

  it('counts scored cells, 80+ cells and the clear share', () => {
    const s = gridStats(g);
    expect(s.scored).toBe(399);
    expect(s.target).toBe(0); // no valleys in this forest
    expect(s.clearShare).toBeCloseTo(398 / 399, 5);
  });

  it('stores the grid compactly and draws it as a picture', () => {
    const back = decodeGrid(encodeGrid(g));
    expect(back.width).toBe(20);
    expect([...back.score]).toEqual([...g.score]);
    expect([...back.accessHm]).toEqual([...g.accessHm]);
    const png = PNG.sync.read(renderHeatmap(g));
    expect([png.width, png.height]).toEqual([20, 20]);
    expect(png.data[3]).toBe(0);         // not scored: transparent
    expect(png.data[4 * 205 + 3]).toBeGreaterThan(0);
  });
});
