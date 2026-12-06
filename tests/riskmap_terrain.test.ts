import { describe, it, expect } from 'vitest';
import { components8, d8Accumulation, drawLine, edt, fillDepressions, hornSlopeDeg, windowMean } from '../backend/riskmap/grid';
import { LOW_NONE, LOW_POCKET, LOW_VALLEY, lowGround, terrainStreams } from '../backend/riskmap/terrain';

// Night watch terrain maths on made-up landscapes (30 m cells), where the
// right answer is known: valleys, flat pockets below steep ground, streams.

const N = 60;
const grid = (f: (x: number, y: number) => number, w = N, h = N) => {
  const z = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) z[y * w + x] = f(x, y);
  return z;
};
const all = (n = N * N) => new Uint8Array(n).fill(1);
const at = (a: ArrayLike<number>, x: number, y: number, w = N) => a[y * w + x];

describe('grid maths', () => {
  it('measures the exact straight-line distance to the nearest marked cell', () => {
    const m = new Uint8Array(25); m[12] = 1; // centre of 5×5
    const d = edt(m, 5, 5);
    expect(at(d, 2, 2, 5)).toBe(0);
    expect(at(d, 2, 0, 5)).toBe(2);
    expect(at(d, 0, 0, 5)).toBeCloseTo(Math.SQRT2 * 2, 5);
    expect(at(d, 4, 3, 5)).toBeCloseTo(Math.hypot(2, 1), 5);
    expect([...edt(new Uint8Array(4), 2, 2)]).toEqual([Infinity, Infinity, Infinity, Infinity]); // nothing marked
  });

  it('averages a window over valid cells only', () => {
    const v = new Float32Array([1, 2, 3, 4, 100, 6, 7, 8, 9]);
    const valid = new Uint8Array([1, 1, 1, 1, 0, 1, 1, 1, 1]);
    expect(at(windowMean(v, valid, 3, 3, 1), 1, 1, 3)).toBeCloseTo(5, 5); // the 100 is no data
    expect(at(windowMean(v, valid, 3, 3, 0), 0, 0, 3)).toBe(1);
  });

  it('gives the slope of a plane in degrees', () => {
    const z = grid((x) => x * 3, 10, 10); // 3 m rise per 30 m = 10 %
    expect(at(hornSlopeDeg(z, all(100), 10, 10, 30), 5, 5, 10)).toBeCloseTo((Math.atan(0.1) * 180) / Math.PI, 3);
  });

  it('fills a pit to its spill level so water can leave it', () => {
    const z = grid((x, y) => (x === 5 && y === 5 ? 50 : 100 + x), 11, 11); // a 50 m hole
    const filled = fillDepressions(z, all(121), 11, 11);
    expect(at(filled, 5, 5, 11)).toBeGreaterThan(100); // raised to its lowest rim (105 at x=4), plus a tiny slope
    expect(at(filled, 5, 5, 11)).toBeLessThan(105.01);
    const acc = d8Accumulation(filled, all(121), 11, 11);
    expect(Math.max(...acc)).toBeGreaterThan(1); // water now flows out
  });

  it('draws lines and groups touching cells', () => {
    const m = new Uint8Array(100);
    drawLine(m, 10, 10, 0.5, 0.5, 9.5, 9.5);
    expect([...Array(10).keys()].every((i) => m[i * 10 + i] === 1)).toBe(true);
    drawLine(m, 10, 10, -5, -5, -1, -1); // off the grid: ignored
    const two = new Uint8Array(100); two[0] = 1; two[11] = 1; two[99] = 1; // diagonal neighbours touch
    expect(components8(two, 10, 10).count).toBe(2);
  });
});

describe('low ground (blueprint rule 1: gully / low elevation +30)', () => {
  it('marks the floor of a V-shaped valley, not its sides', () => {
    const z = grid((x, y) => 100 + Math.abs(x - 30) * 3 + y * 0.5);
    const low = lowGround(z, all(), N, N);
    expect(at(low, 30, 30)).toBe(LOW_VALLEY);
    expect(at(low, 33, 30)).toBe(LOW_VALLEY); // ≥ 5 m below the ground within 300 m
    expect(at(low, 40, 30)).toBe(LOW_NONE);  // up the side
  });

  it('does not mark a ridge or a flat plain', () => {
    expect(at(lowGround(grid((x) => 300 - Math.abs(x - 30) * 3), all(), N, N), 30, 30)).toBe(LOW_NONE);
    expect([...lowGround(grid(() => 100), all(), N, N)].every((v) => v === LOW_NONE)).toBe(true);
  });

  it('marks a flat pocket with steep ground around it', () => {
    // A 20° hillside with a flat terrace cut into it at x = 28–32
    const slope = Math.tan((20 * Math.PI) / 180) * 30;
    const z = grid((x) => 100 + (x >= 28 && x <= 32 ? 30 : x) * slope);
    const low = lowGround(z, all(), N, N);
    expect(at(low, 30, 30)).toBe(LOW_POCKET);
    expect(at(low, 20, 30)).toBe(LOW_NONE); // the hillside itself
  });

  it('ignores cells without elevation data', () => {
    const valid = all(); valid[30 * N + 30] = 0;
    expect(at(lowGround(grid((x, y) => 100 + Math.abs(x - 30) * 3 + y * 0.5), valid, N, N), 30, 30)).toBe(LOW_NONE);
  });
});

describe('streams traced from the terrain (water under the canopy)', () => {
  it('starts a stream on the valley floor once 0.5 km² drains through it', () => {
    // Valley along x = 30 sloping north (row 0); each row adds 60 cells × 900 m² of catchment
    const z = grid((x, y) => 100 + Math.abs(x - 30) * 3 + y * 0.5);
    const s = terrainStreams(z, all(), N, N, 30, 0.5);
    expect(at(s, 30, 10)).toBe(1);   // ~50 rows × 60 cells drain here: 2.7 km²
    expect(at(s, 30, 57)).toBe(0);   // near the top: ~3 rows × 60 cells = 0.16 km²
    expect(at(s, 20, 10)).toBe(0);   // a hillside cell
    expect(at(terrainStreams(z, all(), N, N, 30, 5), 30, 10)).toBe(0); // a bigger threshold needs more ground
  });
});
