import { describe, it, expect } from 'vitest';
import { parseRoute } from '../src/lib/route';
import { COVER, GRID, CELL_M, CELLS, makeWorld0, cellIndex, worldAt, cellsInCircle } from '../backend/sim/model';
import {
  HALF_M, cellCenter, sceneToModel, modelToScene, heightAt, RELIEF_M, treeLayout, groundPixels, GROUND_RGB, cellAtScene,
} from '../src/sim/geometry';

// ---------------------------------------------------------------------------
// 3D simulator: route and the pure scene maths (cell ↔ scene coordinates,
// terrain, tree layout, ground colours). The WebGL part is checked visually.
// ---------------------------------------------------------------------------

describe('simulator route', () => {
  it('#/sim opens the simulator page', () => {
    expect(parseRoute('#/sim')).toEqual({ page: 'sim' });
    expect(parseRoute('#/sim/')).toEqual({ page: 'sim' });
    expect(parseRoute('#/simulator')).toEqual({ page: 'landing' });
  });
});

describe('scene coordinates (1 unit = 1 m, tile centred on the origin)', () => {
  it('maps cells to scene positions and back', () => {
    expect(HALF_M).toBe((GRID * CELL_M) / 2);
    expect(cellCenter(0)).toEqual({ x: -HALF_M + CELL_M / 2, z: -HALF_M + CELL_M / 2 });
    expect(cellCenter(cellIndex(GRID - 1, GRID - 1))).toEqual({ x: HALF_M - CELL_M / 2, z: HALF_M - CELL_M / 2 });
    for (const i of [0, 77, 8191, CELLS - 1]) {
      const { x, z } = cellCenter(i);
      expect(cellAtScene(x, z)).toBe(i);
      const m = sceneToModel(x, z);
      expect(modelToScene(m.xM, m.yM)).toEqual({ x, z });
    }
    expect(cellAtScene(-HALF_M - 1, 0)).toBe(-1);
    expect(cellAtScene(0, HALF_M + 1)).toBe(-1);
  });

  it('the brush in scene coordinates selects the same cells as the model', () => {
    const { xM, yM } = sceneToModel(0, 0);
    expect(cellsInCircle(xM, yM, 40)).toContain(cellAtScene(1, 1));
  });
});

describe('terrain', () => {
  it('is gentle, smooth and deterministic', () => {
    let min = Infinity, max = -Infinity;
    for (let x = -HALF_M; x <= HALF_M; x += 40) for (let z = -HALF_M; z <= HALF_M; z += 40) {
      const h = heightAt(x, z);
      min = Math.min(min, h); max = Math.max(max, h);
      expect(Math.abs(heightAt(x + 1, z) - h)).toBeLessThan(1); // < 45° everywhere
    }
    expect(max - min).toBeGreaterThan(RELIEF_M * 0.3);
    expect(max - min).toBeLessThanOrEqual(RELIEF_M * 2);
    expect(heightAt(123, -45)).toBe(heightAt(123, -45));
  });
});

describe('tree layout', () => {
  const w0 = makeWorld0('scene');

  it('puts one tree in every forest cell, inside its cell, on the ground', () => {
    const trees = treeLayout(w0, 'scene');
    expect(trees.length).toBe(w0.cover.filter((c) => c === COVER.FOREST).length);
    for (const t of trees.slice(0, 500)) {
      const c = cellCenter(t.cell);
      expect(Math.abs(t.x - c.x)).toBeLessThanOrEqual(CELL_M / 2);
      expect(Math.abs(t.z - c.z)).toBeLessThanOrEqual(CELL_M / 2);
      expect(t.y).toBeCloseTo(heightAt(t.x, t.z), 6);
      expect(t.scale).toBeGreaterThan(0.6);
      expect(t.scale).toBeLessThan(1.4);
    }
  });

  it('is the same for the same seed (trees do not jump around between renders)', () => {
    expect(treeLayout(w0, 'scene').slice(0, 20)).toEqual(treeLayout(w0, 'scene').slice(0, 20));
  });
});

describe('ground colours', () => {
  it('shows felled cells as bare brown and forest floor as dark green', () => {
    const w0 = makeWorld0('ground');
    const forestCell = w0.cover.findIndex((c) => c === COVER.FOREST);
    const w = worldAt(w0, [{ day: 1, tool: 'clearfell', cells: Uint32Array.from([forestCell]) }], 1);
    const px = groundPixels(w);
    expect(px.length).toBe(CELLS * 4);
    const rgb = (i: number) => [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]];
    expect(rgb(forestCell)).toEqual(GROUND_RGB[COVER.FELLED]);
    const other = w0.cover.findIndex((c, i) => c === COVER.FOREST && i !== forestCell);
    expect(rgb(other)).toEqual(GROUND_RGB[COVER.FOREST]);
    expect(px[3]).toBe(255);
  });
});
