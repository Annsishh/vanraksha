import { describe, it, expect } from 'vitest';
import { makeWorld0 } from '../backend/sim/model';
import { HALF_M, heightAt, treeLayout } from '../src/sim/geometry';
import { FAR_FOREST_M, farForestLayout, leafTint, mistBanks, outerHeightAt, speciesOf } from '../src/sim/landscape';

// ---------------------------------------------------------------------------
// The land around the simulated tile is decoration, but it must never get in
// the way of the simulation: no decorative tree inside the tile (it could not
// be cut), and no step where the hills meet the tile's ground.
// ---------------------------------------------------------------------------

describe('decorative forest around the tile', () => {
  const far = farForestLayout(20);

  it('stands only outside the tile, within its band, on the land', () => {
    expect(far.length).toBeGreaterThan(5000);
    for (const t of far) {
      expect(Math.max(Math.abs(t.x), Math.abs(t.z))).toBeGreaterThanOrEqual(HALF_M);
      expect(Math.max(Math.abs(t.x), Math.abs(t.z))).toBeLessThanOrEqual(FAR_FOREST_M);
      expect(t.y).toBeCloseTo(outerHeightAt(t.x, t.z), 6);
    }
  });

  it('is the same on every visit', () => {
    expect(farForestLayout(20).slice(0, 50)).toEqual(far.slice(0, 50));
  });
});

describe('land around the tile', () => {
  it('meets the tile ground exactly at its edge, then rises into ridges', () => {
    for (let k = -HALF_M; k <= HALF_M; k += 37) {
      for (const [x, z] of [[k, -HALF_M], [k, HALF_M], [-HALF_M, k], [HALF_M, k]]) {
        expect(outerHeightAt(x, z)).toBeCloseTo(heightAt(x, z), 9);
      }
    }
    const far = [0, 1, 2, 3, 4, 5, 6, 7].map((k) => outerHeightAt(Math.cos(k) * 5000, Math.sin(k) * 5000) - heightAt(Math.cos(k) * 5000, Math.sin(k) * 5000));
    expect(Math.max(...far)).toBeGreaterThan(150);
  });

  it('keeps its mist out over the valleys, not on the tile', () => {
    for (const m of mistBanks()) expect(Math.hypot(m.x, m.z)).toBeGreaterThan(HALF_M + 300);
  });
});

describe('tree species and colours', () => {
  const trees = treeLayout(makeWorld0('landscape'), 'landscape');

  it('a few emergent giants, mostly round crowns, the same species every time', () => {
    const species = trees.map((t) => speciesOf(t));
    const share = (s: number) => species.filter((x) => x === s).length / species.length;
    expect(share(2)).toBeGreaterThan(0.04);
    expect(share(2)).toBeLessThan(0.1);
    expect(share(0)).toBeGreaterThan(share(1));
    expect(trees.slice(0, 100).map((t) => speciesOf(t))).toEqual(species.slice(0, 100));
  });

  it('leaf tints are gentle multipliers, with a rare red flush', () => {
    const tints = trees.map((t) => leafTint(t.cell));
    for (const [r, g, b] of tints) for (const v of [r, g, b]) { expect(v).toBeGreaterThan(0.3); expect(v).toBeLessThan(2); }
    const red = tints.filter(([r, g]) => r > g * 1.5).length / tints.length;
    expect(red).toBeGreaterThan(0.005);
    expect(red).toBeLessThan(0.08);
  });
});
