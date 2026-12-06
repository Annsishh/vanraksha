import axios from 'axios';
import { PNG } from 'pngjs';
import {
  bboxAround, bboxToString, DATA_API_BASE, STAC_SEARCH_URL,
  type BBox, type Coords, type HttpClient,
} from '../data_fetcher/sentinel_fetcher';
import { rasterize } from '../legal/assess';
import { ringsBBox, type Ring } from '../legal/boundaries';
import { REGION_TILE_KM, type RegionBounds } from '../regions';
import { esaKind } from '../sources/landcover';
import { packBits } from '../b64';

// ---------------------------------------------------------------------------
// Autopilot planning: which 1.28 km tiles of a district are worth screening.
//
//  1. Lay the region-scan tile grid over the district's bounding box and keep
//     the tiles that touch the polygon (3×3 sample points per tile via the same
//     scanline fill as the WDPA legal check, plus points along every edge so a
//     thin sliver of district is never dropped).
//  2. Read ESA WorldCover coarsely (~100 m pixels) for the whole district —
//     a handful of image requests — and keep tiles with enough forest.
// ---------------------------------------------------------------------------

export const AUTOPILOT_MIN_FOREST = Number(process.env.AUTOPILOT_MIN_FOREST) || 0.25;
export const AUTOPILOT_MAX_TILES = Number(process.env.AUTOPILOT_MAX_TILES) || 1500;
/** Grid tiles (before the forest filter) above which an area is refused outright (~40 000 km²). */
export const MAX_GRID_TILES = 25000;
/** Without a measurement yet: tiles screened per minute by the default 4 region workers. */
export const DEFAULT_TILES_PER_MINUTE = 30;
/** Land-cover pixel size for planning (km) and the largest image requested in one go. */
const COVER_PX_KM = 0.1;
const MAX_CROP_PX = 1024;
/** Sample points per tile side when testing tile ∩ polygon. */
const SAMPLES = 3;

const kmPerDegLng = (lat: number) => 111.32 * Math.cos((lat * Math.PI) / 180);

export interface PlannedTile {
  index: number;
  row: number;
  col: number;
  center: Coords;
  bbox: BBox;
  /** Share of the tile that ESA WorldCover maps as trees/mangrove; null = no land-cover data. */
  forestShare?: number | null;
  /** Which ~100 m cells of the tile are forest (FOREST_MASK_PX², packed bits): screening ignores change elsewhere. */
  forestMask?: string;
}

/** Cells per side of a tile's forest mask: 13 × ~98 m over 1.28 km, about the land-cover pixel size. */
export const FOREST_MASK_PX = 13;

export interface PolygonPlan {
  rows: number;
  cols: number;
  bounds: RegionBounds;
  /** The whole grid (a little larger than the polygon's bounding box). */
  gridBBox: BBox;
  tiles: PlannedTile[];
  /** Polygon area estimated from the sample points (km²). */
  areaSqKm: number;
}

/** Grid of tiles touching the polygon (even-odd rings, [lng, lat]); throws a readable error for absurd areas. */
export function planPolygon(rings: Ring[], tileKm = REGION_TILE_KM, maxGrid = MAX_GRID_TILES): PolygonPlan {
  const valid = rings.filter((r) => r.length >= 3);
  if (!valid.length) throw new Error('No polygon to plan');
  const bb = ringsBBox(valid);
  const midLat = (bb.minLat + bb.maxLat) / 2;
  const heightKm = (bb.maxLat - bb.minLat) * 111.0;
  const widthKm = (bb.maxLng - bb.minLng) * kmPerDegLng(midLat);
  const rows = Math.max(1, Math.ceil(heightKm / tileKm - 1e-6));
  const cols = Math.max(1, Math.ceil(widthKm / tileKm - 1e-6));
  if (rows * cols > maxGrid) {
    throw new Error(`Area is too large: ${widthKm.toFixed(0)} × ${heightKm.toFixed(0)} km (${rows * cols} tiles before the forest filter; the limit is ${maxGrid}). Pick a district or a smaller boundary.`);
  }
  const dLat = tileKm / 111.0, dLng = tileKm / kmPerDegLng(midLat);
  const north = bb.maxLat, west = bb.minLng;
  const gridBBox: BBox = { minLng: west, maxLng: west + cols * dLng, maxLat: north, minLat: north - rows * dLat };

  const hit = new Uint8Array(rows * cols);
  const mask = rasterize({ rings: valid }, gridBBox, cols * SAMPLES, rows * SAMPLES);
  let inside = 0;
  for (let r = 0; r < rows * SAMPLES; r++) {
    for (let c = 0; c < cols * SAMPLES; c++) {
      if (!mask[r * cols * SAMPLES + c]) continue;
      inside++;
      hit[Math.floor(r / SAMPLES) * cols + Math.floor(c / SAMPLES)] = 1;
    }
  }
  // Points along each edge: catches slivers narrower than the sample spacing
  const mark = (lng: number, lat: number) => {
    const col = Math.floor((lng - west) / dLng), row = Math.floor((north - lat) / dLat);
    if (row >= 0 && col >= 0 && row < rows && col < cols) hit[row * cols + col] = 1;
  };
  const step = Math.min(dLat, dLng) / 2;
  for (const ring of valid) {
    for (let i = 0; i + 1 < ring.length; i++) {
      const [x1, y1] = ring[i], [x2, y2] = ring[i + 1];
      const n = Math.max(1, Math.ceil(Math.hypot(x2 - x1, y2 - y1) / step));
      for (let k = 0; k <= n; k++) mark(x1 + ((x2 - x1) * k) / n, y1 + ((y2 - y1) * k) / n);
    }
  }

  const tiles: PlannedTile[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      if (!hit[row * cols + col]) continue;
      const center = { lat: north - (row + 0.5) * dLat, lng: west + (col + 0.5) * dLng };
      tiles.push({ index: row * cols + col, row, col, center, bbox: bboxAround(center, tileKm) });
    }
  }
  return {
    rows, cols, gridBBox, tiles,
    bounds: { south: gridBBox.minLat, west: gridBBox.minLng, north: gridBBox.maxLat, east: gridBBox.maxLng },
    areaSqKm: inside * ((tileKm * tileKm) / (SAMPLES * SAMPLES)),
  };
}

// ── forest mask ──────────────────────────────────────────────────────────────

/** A coarse land-cover image: ESA WorldCover class values, row 0 = north. */
export interface CoverRaster { bbox: BBox; width: number; height: number; values: Uint8Array; source: string; }

/** Forest share of a tile from the rasters that cover it; null when none has data there. */
export function tileForestShare(tile: BBox, rasters: CoverRaster[]): number | null {
  let forest = 0, known = 0;
  for (const r of rasters) {
    if (r.bbox.maxLng <= tile.minLng || r.bbox.minLng >= tile.maxLng || r.bbox.maxLat <= tile.minLat || r.bbox.minLat >= tile.maxLat) continue;
    const pxW = (r.bbox.maxLng - r.bbox.minLng) / r.width, pxH = (r.bbox.maxLat - r.bbox.minLat) / r.height;
    const x0 = Math.max(0, Math.floor((tile.minLng - r.bbox.minLng) / pxW)), x1 = Math.min(r.width - 1, Math.ceil((tile.maxLng - r.bbox.minLng) / pxW));
    const y0 = Math.max(0, Math.floor((r.bbox.maxLat - tile.maxLat) / pxH)), y1 = Math.min(r.height - 1, Math.ceil((r.bbox.maxLat - tile.minLat) / pxH));
    for (let y = y0; y <= y1; y++) {
      const lat = r.bbox.maxLat - (y + 0.5) * pxH;
      if (lat < tile.minLat || lat >= tile.maxLat) continue;
      for (let x = x0; x <= x1; x++) {
        const lng = r.bbox.minLng + (x + 0.5) * pxW;
        if (lng < tile.minLng || lng >= tile.maxLng) continue;
        const v = r.values[y * r.width + x];
        if (!v) continue;
        known++;
        if (esaKind(v) === 'forest') forest++;
      }
    }
  }
  return known ? forest / known : null;
}

/**
 * 1 where a ~100 m cell of the tile is mostly forest (or has no land-cover
 * data), 0 where the map says cropland, settlement or open land. Lets the
 * district screen ignore harvests and ploughing, which otherwise look like
 * forest loss (the first Bellary run flagged 116 of 239 tiles).
 */
export function tileForestMask(tile: BBox, rasters: CoverRaster[], n = FOREST_MASK_PX): Uint8Array {
  const mask = new Uint8Array(n * n);
  const dLng = (tile.maxLng - tile.minLng) / n, dLat = (tile.maxLat - tile.minLat) / n;
  for (let row = 0; row < n; row++) {
    for (let col = 0; col < n; col++) {
      const cell: BBox = {
        minLng: tile.minLng + col * dLng, maxLng: tile.minLng + (col + 1) * dLng,
        maxLat: tile.maxLat - row * dLat, minLat: tile.maxLat - (row + 1) * dLat,
      };
      const share = tileForestShare(cell, rasters);
      mask[row * n + col] = share == null || share >= 0.5 ? 1 : 0;
    }
  }
  return mask;
}

/** Image requests (≤ 1024 px, ~100 m pixels unless `pxKm` says otherwise) covering the part of `area` inside `item`. */
export function coverCrops(item: BBox, area: BBox, pxKm = COVER_PX_KM): { bbox: BBox; width: number; height: number }[] {
  const b: BBox = {
    minLng: Math.max(item.minLng, area.minLng), maxLng: Math.min(item.maxLng, area.maxLng),
    minLat: Math.max(item.minLat, area.minLat), maxLat: Math.min(item.maxLat, area.maxLat),
  };
  if (b.minLng >= b.maxLng || b.minLat >= b.maxLat) return [];
  const midLat = (b.minLat + b.maxLat) / 2;
  const wPx = Math.max(1, Math.ceil(((b.maxLng - b.minLng) * kmPerDegLng(midLat)) / pxKm));
  const hPx = Math.max(1, Math.ceil(((b.maxLat - b.minLat) * 111.0) / pxKm));
  const nx = Math.ceil(wPx / MAX_CROP_PX), ny = Math.ceil(hPx / MAX_CROP_PX);
  const out: { bbox: BBox; width: number; height: number }[] = [];
  const dLng = (b.maxLng - b.minLng) / nx, dLat = (b.maxLat - b.minLat) / ny;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      out.push({
        bbox: { minLng: b.minLng + i * dLng, maxLng: b.minLng + (i + 1) * dLng, maxLat: b.maxLat - j * dLat, minLat: b.maxLat - (j + 1) * dLat },
        width: Math.ceil(wPx / nx), height: Math.ceil(hPx / ny),
      });
    }
  }
  return out;
}

/** ESA WorldCover (newest version) for an area, as coarse rasters — one STAC search plus a few image requests. `pxKm`: pixel size (~100 m by default). */
export async function fetchWorldCoverRasters(area: BBox, http: HttpClient = axios, pxKm = COVER_PX_KM): Promise<CoverRaster[]> {
  const res = await http.post(STAC_SEARCH_URL, {
    collections: ['esa-worldcover'],
    bbox: [area.minLng, area.minLat, area.maxLng, area.maxLat],
    sortby: [{ field: 'datetime', direction: 'desc' }],
    limit: 50,
    fields: { include: ['id', 'bbox', 'properties.datetime', 'properties.start_datetime'], exclude: ['assets', 'links', 'geometry'] },
  }, { timeout: 30000 });
  const seen = new Set<string>();
  const items: { id: string; bbox: BBox; year: string }[] = [];
  for (const f of res.data?.features ?? []) {
    const [minLng, minLat, maxLng, maxLat] = f.bbox ?? [];
    if (![minLng, minLat, maxLng, maxLat].every(Number.isFinite)) continue;
    const key = [minLng, minLat, maxLng, maxLat].map((v: number) => v.toFixed(2)).join(',');
    if (seen.has(key)) continue; // older version of the same map tile
    seen.add(key);
    items.push({ id: f.id, bbox: { minLng, minLat, maxLng, maxLat }, year: String(f.properties?.start_datetime ?? f.properties?.datetime ?? '').slice(0, 4) });
  }
  const jobs = items.flatMap((it) => coverCrops(it.bbox, area, pxKm).map((c) => ({ it, c })));
  return Promise.all(jobs.map(async ({ it, c }) => {
    const url = `${DATA_API_BASE}/item/bbox/${bboxToString(c.bbox)}/${c.width}x${c.height}.png?collection=esa-worldcover` +
      `&item=${encodeURIComponent(it.id)}&assets=map&resampling=nearest&nodata=0`;
    const img = await http.get(url, { responseType: 'arraybuffer', timeout: 45000 });
    const png = PNG.sync.read(Buffer.from(img.data));
    const values = new Uint8Array(png.width * png.height);
    for (let i = 0; i < values.length; i++) values[i] = png.data[i * 4 + 3] === 0 ? 0 : png.data[i * 4];
    return { bbox: c.bbox, width: png.width, height: png.height, values, source: `ESA WorldCover ${it.year}`.trim() };
  }));
}

export const estimateMinutes = (tiles: number, tilesPerMinute: number | null) =>
  Math.max(1, Math.ceil(tiles / Math.max(1, tilesPerMinute ?? DEFAULT_TILES_PER_MINUTE)));

export interface DistrictPlan extends PolygonPlan {
  totalTiles: number;
  forestTiles: number;
  minForest: number;
  /** Where the forest mask came from (or why it is missing). */
  landcover: string;
  estMinutes: number;
}

/** Tiles worth screening in a district: touching the polygon and at least `minForest` forest. */
export async function planDistrict(input: {
  rings: Ring[];
  minForest?: number;
  maxTiles?: number;
  fetchRasters: (area: BBox) => Promise<CoverRaster[]>;
  /** Measured screening throughput, if known. */
  tilesPerMinute?: number | null;
}): Promise<DistrictPlan> {
  const minForest = input.minForest ?? AUTOPILOT_MIN_FOREST;
  const maxTiles = input.maxTiles ?? AUTOPILOT_MAX_TILES;
  const plan = planPolygon(input.rings);
  let rasters: CoverRaster[] = [];
  let landcover: string;
  try {
    rasters = await input.fetchRasters(plan.gridBBox);
    landcover = rasters.length ? [...new Set(rasters.map((r) => r.source))].join(', ') : 'unavailable (no land-cover map here) — every tile kept';
  } catch (err) {
    landcover = `unavailable (${(err as Error).message}) — every tile kept`;
  }
  const tiles = plan.tiles.map((t) => ({ ...t, forestShare: rasters.length ? tileForestShare(t.bbox, rasters) : null }));
  const kept = tiles.filter((t) => t.forestShare == null || t.forestShare >= minForest)
    .map((t) => (rasters.length ? { ...t, forestMask: packBits(tileForestMask(t.bbox, rasters)) } : t));
  if (kept.length > maxTiles) {
    throw new Error(`${kept.length} forest tiles to screen — the limit is ${maxTiles}. Pick a smaller district or boundary, or raise AUTOPILOT_MAX_TILES.`);
  }
  return {
    ...plan, tiles: kept, totalTiles: plan.tiles.length, forestTiles: kept.length, minForest, landcover,
    estMinutes: estimateMinutes(kept.length, input.tilesPerMinute ?? null),
  };
}
