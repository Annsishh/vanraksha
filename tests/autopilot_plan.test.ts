import { describe, it, expect, vi } from 'vitest';
import { planPolygon, tileForestShare, planDistrict, estimateMinutes, coverCrops, type CoverRaster } from '../backend/autopilot/plan';
import type { Ring } from '../backend/legal/boundaries';
import type { BBox } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Autopilot planning: tile a district polygon at the region-scan tile size,
// keep tiles that touch the polygon, then keep only tiles with enough forest.
// ---------------------------------------------------------------------------

const TILE = 1.28;
const kmLat = (km: number) => km / 111.0;
const kmLng = (km: number, lat: number) => km / (111.32 * Math.cos((lat * Math.PI) / 180));

/** Axis-aligned square ring of `sizeKm` with its south-west corner at (lat, lng). */
function square(lat: number, lng: number, sizeKm: number): Ring {
  const dLat = kmLat(sizeKm), dLng = kmLng(sizeKm, lat + dLat / 2);
  return [[lng, lat], [lng + dLng, lat], [lng + dLng, lat + dLat], [lng, lat + dLat], [lng, lat]];
}

describe('planPolygon', () => {
  it('tiles a square district and keeps every tile', () => {
    const p = planPolygon([square(15, 76.5, 6.4)]);
    expect(p.rows).toBe(5);
    expect(p.cols).toBe(5);
    expect(p.tiles).toHaveLength(25);
    expect(p.areaSqKm).toBeGreaterThan(6.4 * 6.4 * 0.9);
    expect(p.areaSqKm).toBeLessThan(6.4 * 6.4 * 1.1);
    // tile geometry matches the region scanner (1.28 km, row-major from the north-west)
    expect(p.tiles[0].row).toBe(0);
    expect(p.tiles[0].col).toBe(0);
    expect(p.tiles[0].bbox.maxLat).toBeCloseTo(p.bounds.north, 6);
    expect(p.tiles[24].index).toBe(24);
  });

  it('drops tiles outside an L-shaped district', () => {
    // 6.4 km square minus its north-east quarter
    const lat = 15, lng = 76.5, h = kmLat(3.2), w = kmLng(3.2, lat);
    const L: Ring = [[lng, lat], [lng + 2 * w, lat], [lng + 2 * w, lat + h], [lng + w, lat + h], [lng + w, lat + 2 * h], [lng, lat + 2 * h], [lng, lat]];
    const p = planPolygon([L]);
    expect(p.tiles.length).toBeLessThan(25);
    expect(p.tiles.length).toBeGreaterThanOrEqual(18);
    // the north-east corner tile is gone
    expect(p.tiles.find((t) => t.row === 0 && t.col === p.cols - 1)).toBeUndefined();
    expect(p.tiles.find((t) => t.row === p.rows - 1 && t.col === 0)).toBeDefined();
  });

  it('keeps a thin sliver of district that misses every sample point', () => {
    const lat = 15, lng = 76.5;
    const sliver: Ring = [[lng, lat], [lng + kmLng(5, lat), lat], [lng + kmLng(5, lat), lat + kmLat(0.05)], [lng, lat + kmLat(0.05)], [lng, lat]];
    const p = planPolygon([sliver]);
    expect(p.tiles.length).toBeGreaterThanOrEqual(4);
  });

  it('refuses absurdly large areas with a readable message', () => {
    expect(() => planPolygon([square(20, 75, 400)])).toThrow(/too large/i);
    expect(() => planPolygon([])).toThrow(/polygon/i);
  });
});

/** A raster over `bbox` where pixels west of `splitLng` are ESA "trees" (10) and the rest cropland (40). */
function raster(bbox: BBox, splitLng: number, w = 200, h = 200): CoverRaster {
  const values = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const lng = bbox.minLng + ((x + 0.5) / w) * (bbox.maxLng - bbox.minLng);
    values[y * w + x] = lng < splitLng ? 10 : 40;
  }
  return { bbox, width: w, height: h, values, source: 'esa-worldcover test' };
}

describe('forest share per tile', () => {
  const p = planPolygon([square(15, 76.5, 6.4)]);
  const midLng = (p.gridBBox.minLng + p.gridBBox.maxLng) / 2;

  it('counts forest pixels inside each tile', () => {
    const r = raster(p.gridBBox, midLng);
    const west = p.tiles.find((t) => t.col === 0)!, east = p.tiles.find((t) => t.col === 4)!, middle = p.tiles.find((t) => t.col === 2)!;
    expect(tileForestShare(west.bbox, [r])).toBeCloseTo(1, 2);
    expect(tileForestShare(east.bbox, [r])).toBeCloseTo(0, 2);
    expect(tileForestShare(middle.bbox, [r])).toBeGreaterThan(0.3);
    expect(tileForestShare(middle.bbox, [r])).toBeLessThan(0.7);
    expect(tileForestShare(west.bbox, [])).toBeNull(); // no land-cover data → unknown
  });

  it('combines several land-cover items (tile boundaries of the map)', () => {
    const b = p.gridBBox;
    const left = raster({ ...b, maxLng: midLng }, Infinity);   // all forest
    const right = raster({ ...b, minLng: midLng }, -Infinity); // all cropland
    const middle = p.tiles.find((t) => t.col === 2)!;
    const s = tileForestShare(middle.bbox, [left, right])!;
    expect(s).toBeGreaterThan(0.3);
    expect(s).toBeLessThan(0.7);
  });
});

describe('coverCrops', () => {
  it('splits a big area into crops of at most 1024 px at ~100 m', () => {
    const crops = coverCrops({ minLng: 75, minLat: 14, maxLng: 77, maxLat: 16 }, { minLng: 74, minLat: 13, maxLng: 78, maxLat: 17 });
    expect(crops.length).toBeGreaterThanOrEqual(1);
    for (const c of crops) {
      expect(c.width).toBeLessThanOrEqual(1024);
      expect(c.height).toBeLessThanOrEqual(1024);
      expect(c.bbox.minLng).toBeGreaterThanOrEqual(75 - 1e-9);
      expect(c.bbox.maxLat).toBeLessThanOrEqual(16 + 1e-9);
    }
    expect(coverCrops({ minLng: 75, minLat: 14, maxLng: 76, maxLat: 15 }, { minLng: 80, minLat: 20, maxLng: 81, maxLat: 21 })).toEqual([]);
  });
});

describe('planDistrict', () => {
  const rings = [square(15, 76.5, 6.4)];

  it('keeps forest tiles only and estimates the run time', async () => {
    const fetchRasters = vi.fn(async (bbox: BBox) => [raster(bbox, (bbox.minLng + bbox.maxLng) / 2)]);
    const plan = await planDistrict({ rings, minForest: 0.25, maxTiles: 1500, fetchRasters, tilesPerMinute: 20 });
    expect(plan.totalTiles).toBe(25);
    expect(plan.forestTiles).toBeGreaterThanOrEqual(10);
    expect(plan.forestTiles).toBeLessThanOrEqual(15);
    expect(plan.tiles.every((t) => (t.forestShare ?? 1) >= 0.25)).toBe(true);
    expect(plan.estMinutes).toBe(Math.max(1, Math.ceil(plan.forestTiles / 20)));
    expect(plan.landcover).toMatch(/worldcover/i);
  });

  it('keeps every tile (and says so) when land cover is unavailable', async () => {
    const plan = await planDistrict({ rings, minForest: 0.25, maxTiles: 1500, fetchRasters: async () => { throw new Error('PC down'); } });
    expect(plan.forestTiles).toBe(25);
    expect(plan.landcover).toMatch(/unavailable/i);
  });

  it('refuses more forest tiles than the cap', async () => {
    await expect(planDistrict({ rings, minForest: 0, maxTiles: 10, fetchRasters: async (b) => [raster(b, Infinity)] })).rejects.toThrow(/limit/i);
  });

  it('estimates minutes from measured throughput, with a sane default', () => {
    expect(estimateMinutes(300, 30)).toBe(10);
    expect(estimateMinutes(1, 30)).toBe(1);
    expect(estimateMinutes(300, null)).toBeGreaterThan(0);
  });
});
