import axios from 'axios';
import { PNG } from 'pngjs';
import { STAC_SEARCH_URL, DATA_API_BASE, bboxToString, type BBox, type Coords, type HttpClient } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Independent land-cover reference — the biggest false-positive filter.
//
// The spectral rules flag any pixel whose NDVI collapses. In India that is
// also every harvested or ploughed field: green crop → bare soil looks exactly
// like "forest → excavation". Two independent 10 m maps on Planetary Computer
// say what each pixel *was*:
//   • Impact Observatory annual LULC (io-lulc-annual-v02, latest year)
//   • ESA WorldCover (esa-worldcover, latest version)
// A changed pixel is excluded only when BOTH maps call it cropland or built-up
// (or the only available map does). Where they disagree we keep the pixel —
// we would rather keep a true clearing than hide it.
// ---------------------------------------------------------------------------

/** Impact Observatory classes. */
const IO = { water: 1, trees: 2, flooded_veg: 4, crops: 5, built: 7, bare: 8, snow: 9, clouds: 10, rangeland: 11 } as const;
/** ESA WorldCover classes. */
const ESA = { trees: 10, shrub: 20, grass: 30, crops: 40, built: 50, bare: 60, snow: 70, water: 80, wetland: 90, mangrove: 95, moss: 100 } as const;

export type CoverKind = 'forest' | 'natural' | 'agri_urban' | 'other' | 'unknown';

export const ioKind = (v: number): CoverKind =>
  v === IO.trees ? 'forest' : v === IO.rangeland || v === IO.flooded_veg ? 'natural'
    : v === IO.crops || v === IO.built ? 'agri_urban' : v === 0 ? 'unknown' : 'other';
export const esaKind = (v: number): CoverKind =>
  v === ESA.trees || v === ESA.mangrove ? 'forest' : v === ESA.shrub || v === ESA.grass || v === ESA.wetland ? 'natural'
    : v === ESA.crops || v === ESA.built ? 'agri_urban' : v === 0 ? 'unknown' : 'other';

export const COVER_LABEL: Record<number, string> = {
  1: 'Water', 2: 'Trees', 4: 'Flooded vegetation', 5: 'Crops', 7: 'Built area', 8: 'Bare ground', 9: 'Snow/ice', 11: 'Rangeland',
};

export interface ReferenceMap {
  collection: string;
  itemId: string;
  year: string;
  width: number;
  height: number;
  /** Raw class value per pixel (0 = outside the item / no data). */
  values: Uint8Array;
}

export interface LandcoverReference {
  sources: string[];
  width: number;
  height: number;
  /** 1 = cropland/built-up per the reference (exclude changes here), 0 = keep. */
  exclude: Uint8Array;
  /** Share of the tile each map calls forest (trees/mangrove). */
  forestShare: number;
  /** Share of the tile excluded as cropland/built-up. */
  agriUrbanShare: number;
}

const COLLECTIONS = [
  { id: 'io-lulc-annual-v02', asset: 'data', kind: ioKind },
  { id: 'esa-worldcover', asset: 'map', kind: esaKind },
] as const;

/** Newest item of a land-cover collection that covers the point. */
export async function findItem(collection: string, coords: Coords, http: HttpClient = axios): Promise<{ id: string; year: string } | null> {
  const res = await http.post(STAC_SEARCH_URL, {
    collections: [collection],
    intersects: { type: 'Point', coordinates: [coords.lng, coords.lat] },
    sortby: [{ field: 'datetime', direction: 'desc' }],
    limit: 1,
    fields: { include: ['id', 'properties.datetime', 'properties.start_datetime'], exclude: ['assets', 'links', 'geometry'] },
  }, { timeout: 20000 });
  const f = res.data?.features?.[0];
  if (!f) return null;
  const dt: string = f.properties?.start_datetime ?? f.properties?.datetime ?? '';
  return { id: f.id, year: dt.slice(0, 4) };
}

export async function fetchReferenceMap(collection: string, asset: string, item: { id: string; year: string }, bbox: BBox, size: number, http: HttpClient = axios): Promise<ReferenceMap> {
  const url = `${DATA_API_BASE}/item/bbox/${bboxToString(bbox)}/${size}x${size}.png?collection=${collection}` +
    `&item=${encodeURIComponent(item.id)}&assets=${asset}&resampling=nearest&nodata=0`;
  const res = await http.get(url, { responseType: 'arraybuffer', timeout: 30000 });
  const png = PNG.sync.read(Buffer.from(res.data));
  const n = png.width * png.height;
  const values = new Uint8Array(n);
  for (let i = 0; i < n; i++) values[i] = png.data[i * 4 + 3] === 0 ? 0 : png.data[i * 4];
  return { collection, itemId: item.id, year: item.year, width: png.width, height: png.height, values };
}

/** Pure: combines the maps into an exclusion mask (exported for tests). */
export function combineReferences(maps: { map: ReferenceMap; kind: (v: number) => CoverKind }[]): LandcoverReference | null {
  if (!maps.length) return null;
  const { width, height } = maps[0].map;
  const usable = maps.filter((m) => m.map.width === width && m.map.height === height);
  const n = width * height;
  const exclude = new Uint8Array(n);
  let forest = 0, agri = 0;
  for (let i = 0; i < n; i++) {
    const kinds = usable.map((m) => m.kind(m.map.values[i])).filter((k) => k !== 'unknown');
    if (!kinds.length) continue;
    if (kinds.every((k) => k === 'agri_urban')) { exclude[i] = 1; agri++; }
    if (kinds.some((k) => k === 'forest')) forest++;
  }
  return {
    sources: usable.map((m) => `${m.map.collection} ${m.map.year}`),
    width, height, exclude,
    forestShare: n ? forest / n : 0,
    agriUrbanShare: n ? agri / n : 0,
  };
}

/** Fetches both maps for the tile (either may fail) and combines them. */
export async function getLandcoverReference(
  coords: Coords, bbox: BBox, size: number, http: HttpClient = axios,
  find: (collection: string, coords: Coords) => Promise<{ id: string; year: string } | null> = (col, c) => findItem(col, c, http),
): Promise<LandcoverReference | null> {
  const maps = await Promise.all(COLLECTIONS.map(async (c) => {
    try {
      const item = await find(c.id, coords);
      if (!item) return null;
      return { map: await fetchReferenceMap(c.id, c.asset, item, bbox, size, http), kind: c.kind };
    } catch (err) {
      console.warn(`[Landcover] ${c.id} unavailable: ${(err as Error).message}`);
      return null;
    }
  }));
  return combineReferences(maps.filter((m): m is NonNullable<typeof m> => !!m));
}

/** Land-cover class at a single point (IO LULC) — used to tell forest fires from crop-residue burning. */
export async function coverAtPoint(
  coords: Coords, http: HttpClient = axios,
  find: (collection: string, coords: Coords) => Promise<{ id: string; year: string } | null> = (col, c) => findItem(col, c, http),
): Promise<{ value: number; label: string; kind: CoverKind } | null> {
  const item = await find('io-lulc-annual-v02', coords);
  if (!item) return null;
  const res = await http.get(
    `${DATA_API_BASE}/item/point/${coords.lng},${coords.lat}?collection=io-lulc-annual-v02&item=${encodeURIComponent(item.id)}&assets=data`,
    { timeout: 20000 },
  );
  const value = Number(res.data?.values?.[0] ?? 0);
  return { value, label: COVER_LABEL[value] ?? 'Unknown', kind: ioKind(value) };
}
