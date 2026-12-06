import axios from 'axios';
import { rasterize } from '../legal/assess';
import { fetchWorldCoverRasters, type CoverRaster } from '../autopilot/plan';
import {
  DATA_API_BASE, STAC_SEARCH_URL, bboxToString, fetchBands, selectClearestScene,
  type BBox, type HttpClient, type TimeWindow,
} from '../data_fetcher/sentinel_fetcher';
import { parseNpy } from '../data_fetcher/sentinel1_fetcher';
import { runQuery } from '../sources/overpass';
import { sha1, type SharedCache } from '../distributed/shared_cache';
import { drawLine } from './grid';
import type { LatLng, Ring } from './model';

// ---------------------------------------------------------------------------
// The free layers of the blueprint, fetched for one part's padded grid:
//   · elevation    Copernicus DEM GLO-30 (Planetary Computer, raw floats)
//   · canopy/water Sentinel-2 L2A: NDVI and NDWI from the clearest scene of
//                  the last 90 days, with its cloud mask (SCL)
//   · land cover   ESA WorldCover 10 m, read at 30 m: what is natural land,
//                  where trees are, where fields and buildings start
//   · access       OpenStreetMap roads, tracks and villages (Overpass).
//                  Optional: Overpass is often overloaded (Error Log), so a
//                  part maps without it and says so
// ---------------------------------------------------------------------------

export const DEM_COLLECTION = 'cop-dem-glo-30';
export const OPTICAL_LOOKBACK_DAYS = 90;
export const OSM_CACHE_SECONDS = 30 * 24 * 3600;

export interface GridSpec { bbox: BBox; width: number; height: number }

/** Column/row (fractional) of a point on a grid. */
export function toCell(g: GridSpec, lng: number, lat: number): [number, number] {
  return [((lng - g.bbox.minLng) / (g.bbox.maxLng - g.bbox.minLng)) * g.width, ((g.bbox.maxLat - lat) / (g.bbox.maxLat - g.bbox.minLat)) * g.height];
}

/** Elevation for the grid: every DEM tile touching it is read and pasted in (boxes can straddle 1° tiles). */
export async function fetchDem(g: GridSpec, http: HttpClient = axios): Promise<{ z: Float32Array; valid: Uint8Array; source: string }> {
  const res = await http.post(STAC_SEARCH_URL, {
    collections: [DEM_COLLECTION],
    bbox: [g.bbox.minLng, g.bbox.minLat, g.bbox.maxLng, g.bbox.maxLat],
    limit: 20,
    fields: { include: ['id'], exclude: ['assets', 'links', 'geometry'] },
  }, { timeout: 30000 });
  const items: string[] = (res.data?.features ?? []).map((f: any) => f.id).filter((id: unknown) => typeof id === 'string');
  if (!items.length) throw new Error('No elevation data (Copernicus DEM) for this area');
  const n = g.width * g.height;
  const z = new Float32Array(n), valid = new Uint8Array(n);
  for (const id of items) {
    const url = `${DATA_API_BASE}/item/bbox/${bboxToString(g.bbox)}/${g.width}x${g.height}.npy?collection=${DEM_COLLECTION}&item=${encodeURIComponent(id)}&assets=data`;
    const r = await http.get(url, { responseType: 'arraybuffer', timeout: 60000 });
    const { shape, data } = parseNpy(Buffer.from(r.data));
    const bands = shape.length === 3 ? shape[0] : 1;
    if (data.length < n) throw new Error(`Unexpected elevation array shape ${shape.join('x')}`);
    for (let i = 0; i < n; i++) {
      if (valid[i]) continue;
      const v = data[i];
      const inside = bands >= 2 ? data[n + i] > 0 : true;
      if (inside && Number.isFinite(v) && v > -500 && v < 9000) { z[i] = v; valid[i] = 1; }
    }
  }
  return { z, valid, source: 'Copernicus DEM GLO-30' };
}

export interface Optical {
  ndvi: Float32Array;
  ndwi: Float32Array;
  clear: Uint8Array;
  scene: { sceneId: string; date: string; cloud: number | null };
}

/** NDVI and NDWI from the clearest Sentinel-2 scene of the last 90 days; null when there is none. */
export async function fetchOptical(g: GridSpec, now: Date, http: HttpClient = axios): Promise<Optical | null> {
  const centre = { lat: (g.bbox.minLat + g.bbox.maxLat) / 2, lng: (g.bbox.minLng + g.bbox.maxLng) / 2 };
  const window: TimeWindow = { label: 'LATEST', start: new Date(now.getTime() - OPTICAL_LOOKBACK_DAYS * 86400e3), end: now };
  const pick = await selectClearestScene(centre, g.bbox, window, { imageSize: 64, maxCloudFraction: 1 }, http);
  if (!pick.sceneId) return null;
  const b = await fetchBands(pick.sceneId, g.bbox, { width: g.width, height: g.height }, http);
  const n = g.width * g.height;
  if (b.b04.length !== n) throw new Error('Sentinel-2 crop has the wrong size');
  const ndvi = new Float32Array(n), ndwi = new Float32Array(n), clear = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const nir = b.b08[i], red = b.b04[i], green = b.b03[i];
    if (!b.valid[i] || nir + red <= 0 || nir + green <= 0) continue;
    clear[i] = 1;
    ndvi[i] = (nir - red) / (nir + red);
    ndwi[i] = (green - nir) / (green + nir);
  }
  return { ndvi, ndwi, clear, scene: { sceneId: pick.sceneId, date: pick.date ?? '', cloud: pick.cloudFraction } };
}

/** WorldCover classes sampled at each cell centre (0 = no data). */
export function sampleCover(rasters: CoverRaster[], g: GridSpec): Uint8Array {
  const out = new Uint8Array(g.width * g.height);
  const dLng = (g.bbox.maxLng - g.bbox.minLng) / g.width, dLat = (g.bbox.maxLat - g.bbox.minLat) / g.height;
  for (let row = 0; row < g.height; row++) {
    const lat = g.bbox.maxLat - (row + 0.5) * dLat;
    for (let col = 0; col < g.width; col++) {
      const lng = g.bbox.minLng + (col + 0.5) * dLng;
      for (const r of rasters) {
        if (lng < r.bbox.minLng || lng >= r.bbox.maxLng || lat <= r.bbox.minLat || lat > r.bbox.maxLat) continue;
        const x = Math.min(r.width - 1, Math.floor(((lng - r.bbox.minLng) / (r.bbox.maxLng - r.bbox.minLng)) * r.width));
        const y = Math.min(r.height - 1, Math.floor(((r.bbox.maxLat - lat) / (r.bbox.maxLat - r.bbox.minLat)) * r.height));
        const v = r.values[y * r.width + x];
        if (v) { out[row * g.width + col] = v; break; }
      }
    }
  }
  return out;
}

export async function fetchCover(g: GridSpec, http: HttpClient = axios): Promise<{ values: Uint8Array; source: string }> {
  const rasters = await fetchWorldCoverRasters(g.bbox, http, 0.03);
  if (!rasters.length) throw new Error('No land-cover data (ESA WorldCover) for this area');
  return { values: sampleCover(rasters, g), source: rasters[0].source };
}

export interface OsmAccess { roads: Ring[]; villages: LatLng[]; residential: Ring[] }

const ROADS = 'motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|track|living_street';

export function osmQuery(b: BBox): string {
  const box = `${b.minLat.toFixed(5)},${b.minLng.toFixed(5)},${b.maxLat.toFixed(5)},${b.maxLng.toFixed(5)}`;
  return `[out:json][timeout:60];(way["highway"~"^(${ROADS})(_link)?$"](${box});node["place"~"^(city|town|village|hamlet|isolated_dwelling)$"](${box});way["landuse"="residential"](${box}););out geom;`;
}

export function parseOsm(elements: any[]): OsmAccess {
  const out: OsmAccess = { roads: [], villages: [], residential: [] };
  for (const e of elements ?? []) {
    if (e?.type === 'node' && Number.isFinite(e.lat) && Number.isFinite(e.lon)) out.villages.push({ lat: e.lat, lng: e.lon });
    if (e?.type !== 'way' || !Array.isArray(e.geometry)) continue;
    const line: Ring = e.geometry.filter((p: any) => Number.isFinite(p?.lat) && Number.isFinite(p?.lon)).map((p: any) => [p.lon, p.lat]);
    if (line.length < 2) continue;
    if (e.tags?.highway) out.roads.push(line);
    else if (e.tags?.landuse === 'residential') out.residential.push(line);
  }
  return out;
}

/** Roads, tracks and villages from OpenStreetMap, cached 30 days. Throws when every Overpass mirror fails. */
export async function fetchOsm(g: GridSpec, http: HttpClient = axios, cache?: SharedCache | null): Promise<OsmAccess> {
  const query = osmQuery(g.bbox);
  const key = `riskmap-osm:${sha1(query)}`;
  const hit = await cache?.get(key).catch(() => null);
  if (hit) return JSON.parse(hit.toString('utf8'));
  const osm = parseOsm(await runQuery(query, http));
  await cache?.set(key, Buffer.from(JSON.stringify(osm)), OSM_CACHE_SECONDS).catch(() => {});
  return osm;
}

/** Draws roads and villages on the grid (residential areas filled, village points marked). */
export function rasterizeOsm(osm: OsmAccess, g: GridSpec): { roads: Uint8Array; villages: Uint8Array } {
  const roads = new Uint8Array(g.width * g.height), villages = new Uint8Array(g.width * g.height);
  for (const line of osm.roads) {
    for (let k = 1; k < line.length; k++) {
      const [x0, y0] = toCell(g, line[k - 1][0], line[k - 1][1]), [x1, y1] = toCell(g, line[k][0], line[k][1]);
      drawLine(roads, g.width, g.height, x0, y0, x1, y1);
    }
  }
  for (const p of osm.villages) {
    const [x, y] = toCell(g, p.lng, p.lat);
    drawLine(villages, g.width, g.height, x, y, x, y);
  }
  for (const ring of osm.residential) {
    const fill = rasterize({ rings: [ring] }, g.bbox, g.width, g.height);
    for (let i = 0; i < fill.length; i++) if (fill[i]) villages[i] = 1;
    for (let k = 1; k < ring.length; k++) {
      const [x0, y0] = toCell(g, ring[k - 1][0], ring[k - 1][1]), [x1, y1] = toCell(g, ring[k][0], ring[k][1]);
      drawLine(villages, g.width, g.height, x0, y0, x1, y1);
    }
  }
  return { roads, villages };
}
