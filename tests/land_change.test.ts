import { describe, it, expect } from 'vitest';
import { PNG } from 'pngjs';
import { analyzeLandChange, classifyPixel, indices, type PixelBands } from '../backend/analysis/land_change';
import type { BandStack } from '../backend/data_fetcher/sentinel_fetcher';

// Typical Sentinel-2 surface reflectances
const FOREST: PixelBands = { b02: 0.02, b03: 0.04, b04: 0.03, b08: 0.30, b11: 0.15, b12: 0.07 };
const LATERITE_SOIL: PixelBands = { b02: 0.08, b03: 0.12, b04: 0.18, b08: 0.24, b11: 0.32, b12: 0.28 };
const CONCRETE: PixelBands = { b02: 0.15, b03: 0.16, b04: 0.17, b08: 0.20, b11: 0.25, b12: 0.22 };
const CHAR: PixelBands = { b02: 0.03, b03: 0.04, b04: 0.05, b08: 0.10, b11: 0.18, b12: 0.16 };
const DEGRADED: PixelBands = { b02: 0.04, b03: 0.07, b04: 0.09, b08: 0.20, b11: 0.20, b12: 0.13 };
const WATER: PixelBands = { b02: 0.05, b03: 0.06, b04: 0.04, b08: 0.02, b11: 0.01, b12: 0.005 };
const GRASS_AFTER_RAIN: PixelBands = { b02: 0.03, b03: 0.06, b04: 0.05, b08: 0.25, b11: 0.18, b12: 0.12 };

describe('indices', () => {
  it('gives forest a high NDVI and water a positive MNDWI', () => {
    expect(indices(FOREST).ndvi).toBeGreaterThan(0.8);
    expect(indices(WATER).mndwi).toBeGreaterThan(0.5);
  });
});

describe('classifyPixel', () => {
  it('forest → red laterite soil is bare_soil (mining/excavation signature)', () => {
    expect(classifyPixel(FOREST, LATERITE_SOIL)).toBe('bare_soil');
  });
  it('forest → flat bright concrete is built_up', () => {
    expect(classifyPixel(FOREST, CONCRETE)).toBe('built_up');
  });
  it('forest → dark char with a big NBR drop is burned', () => {
    expect(classifyPixel(FOREST, CHAR)).toBe('burned');
  });
  it('forest → thinned, still partly green is vegetation_loss', () => {
    expect(classifyPixel(FOREST, DEGRADED)).toBe('vegetation_loss');
  });
  it('land → water is water', () => {
    expect(classifyPixel(FOREST, WATER)).toBe('water');
  });
  it('bare soil → forest is regrowth', () => {
    expect(classifyPixel(LATERITE_SOIL, FOREST)).toBe('regrowth');
  });
  it('unchanged forest and forest → green grass are not flagged', () => {
    expect(classifyPixel(FOREST, FOREST)).toBeNull();
    expect(classifyPixel(FOREST, GRASS_AFTER_RAIN)).toBeNull();
  });
  it('does not call a burn when the surface is bright (bare soil also has a large NBR drop)', () => {
    expect(classifyPixel(FOREST, LATERITE_SOIL)).not.toBe('burned');
  });
});

function stack(pixels: PixelBands[], valid: number[]): BandStack {
  const n = pixels.length;
  const side = Math.sqrt(n);
  const band = (k: keyof PixelBands) => Float32Array.from(pixels.map((p) => p[k]));
  return { width: side, height: side, b02: band('b02'), b03: band('b03'), b04: band('b04'), b08: band('b08'),
    b11: band('b11'), b12: band('b12'), valid: Uint8Array.from(valid) };
}

describe('analyzeLandChange', () => {
  const before = stack([FOREST, FOREST, FOREST, FOREST], [1, 1, 1, 1]);
  const after = stack([LATERITE_SOIL, FOREST, CONCRETE, CHAR], [1, 1, 1, 0]); // last pixel cloudy

  it('measures area per class over pixels clear in both images', () => {
    const r = analyzeLandChange(before, after, { width: 0.02, height: 0.02 }, { before: '2025-12-01', after: '2026-12-01' });
    expect(r.validShare).toBe(0.75);
    expect(r.pixelAreaSqKm).toBeCloseTo(0.0001, 10);
    expect(r.classes.bare_soil.pixels).toBe(1);
    expect(r.classes.built_up.pixels).toBe(1);
    expect(r.classes.burned.pixels).toBe(0); // cloudy pixel ignored
    expect(r.classes.bare_soil.share).toBeCloseTo(1 / 3, 5);
    expect(r.forestShareBefore).toBe(1);
    expect(r.forestShareAfter).toBeCloseTo(1 / 3, 5);
    expect(r.beforeDate).toBe('2025-12-01');
  });

  it('renders a transparent PNG with coloured changed pixels', () => {
    const r = analyzeLandChange(before, after, { width: 0.02, height: 0.02 });
    const png = PNG.sync.read(Buffer.from(r.changeMapBase64, 'base64'));
    expect([png.width, png.height]).toEqual([2, 2]);
    expect(png.data[3]).toBeGreaterThan(0);   // bare soil pixel visible
    expect(png.data[7]).toBe(0);              // unchanged pixel transparent
  });

  it('rejects stacks of different sizes', () => {
    expect(() => analyzeLandChange(before, stack([FOREST], [1]), { width: 1, height: 1 })).toThrow(/same size/);
  });
});
