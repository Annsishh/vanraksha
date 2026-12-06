import axios from 'axios';
import {
  DATA_API_BASE, STAC_SEARCH_URL, DEFAULT_AOI_SIZE_KM, bboxAround, bboxToString, isoDate,
  type BBox, type Coords, type HttpClient,
} from './sentinel_fetcher';

// ---------------------------------------------------------------------------
// Sentinel-1 radar (C-band SAR) via Microsoft Planetary Computer, terrain-
// corrected (RTC) gamma-nought backscatter. Radar sees through cloud and at
// night, so it covers the monsoon months when Sentinel-2 sees nothing.
// Revisit is ~12 days per orbit (Sentinel-1C/1D).
//
// Raw floats come back as .npy (VH, VV, mask) — 8-bit PNG would quantise the
// low backscatter of cleared ground too coarsely.
// ---------------------------------------------------------------------------

export const S1_COLLECTION = 'sentinel-1-rtc';
/** 64 px over 1.28 km = 20 m pixels: averages 2×2 native pixels, which also damps speckle. */
export const S1_SIZE_PX = 64;
export const S1_LOOKBACK_DAYS = 75;
/** Up to this many earlier same-orbit passes are averaged into the reference. */
export const S1_MAX_REFERENCES = 3;
/** References closer than this to the latest pass can't show a change yet. */
const MIN_REFERENCE_GAP_DAYS = 9;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface S1Scene { id: string; datetime: string; orbitState: string | null; relativeOrbit: number | null; }

export interface Backscatter {
  width: number;
  height: number;
  /** Linear gamma-nought. */
  vh: Float32Array;
  vv: Float32Array;
  /** 1 where both polarisations have data. */
  valid: Uint8Array;
}

export interface RadarStack { latest: { scene: S1Scene; data: Backscatter }; references: { scene: S1Scene; data: Backscatter }[]; }

/** Parses a NumPy .npy float32 array of shape (bands, h, w). */
export function parseNpy(buf: Buffer): { shape: number[]; data: Float32Array } {
  if (buf.length < 10 || buf.toString('latin1', 1, 6) !== 'NUMPY') throw new Error('Not a .npy payload');
  const major = buf[6];
  const headerLen = major >= 2 ? buf.readUInt32LE(8) : buf.readUInt16LE(8);
  const start = (major >= 2 ? 12 : 10);
  const header = buf.toString('latin1', start, start + headerLen);
  if (!/'descr':\s*'<f4'/.test(header)) throw new Error(`Unsupported .npy dtype: ${header}`);
  if (/'fortran_order':\s*True/.test(header)) throw new Error('Fortran-ordered .npy not supported');
  const shapeMatch = header.match(/'shape':\s*\(([^)]*)\)/);
  const shape = (shapeMatch?.[1] ?? '').split(',').map((x) => x.trim()).filter(Boolean).map(Number);
  const body = buf.subarray(start + headerLen);
  const count = shape.reduce((a, b) => a * b, 1);
  if (body.length < count * 4) throw new Error('Truncated .npy payload');
  const data = new Float32Array(count);
  for (let i = 0; i < count; i++) data[i] = body.readFloatLE(i * 4);
  return { shape, data };
}

export async function searchS1Scenes(coords: Coords, start: Date, end: Date, http: HttpClient = axios): Promise<S1Scene[]> {
  const res = await http.post(STAC_SEARCH_URL, {
    collections: [S1_COLLECTION],
    intersects: { type: 'Point', coordinates: [coords.lng, coords.lat] },
    datetime: `${start.toISOString()}/${end.toISOString()}`,
    limit: 40,
    sortby: [{ field: 'datetime', direction: 'desc' }],
  }, { timeout: 20000 });
  return (res.data?.features ?? []).map((f: any) => ({
    id: f.id,
    datetime: f.properties?.datetime,
    orbitState: f.properties?.['sat:orbit_state'] ?? null,
    relativeOrbit: f.properties?.['sat:relative_orbit'] ?? null,
  }));
}

/** Raw VH/VV backscatter (linear power) for a crop, `size`×`size` pixels or width × height. */
export async function fetchBackscatter(sceneId: string, bbox: BBox, size: number | { width: number; height: number } = S1_SIZE_PX, http: HttpClient = axios): Promise<Backscatter> {
  const dims = typeof size === 'number' ? `${size}x${size}` : `${size.width}x${size.height}`;
  const url = `${DATA_API_BASE}/item/bbox/${bboxToString(bbox)}/${dims}.npy` +
    `?collection=${S1_COLLECTION}&item=${encodeURIComponent(sceneId)}&assets=vh&assets=vv`;
  const res = await http.get(url, { responseType: 'arraybuffer', timeout: 30000 });
  const { shape, data } = parseNpy(Buffer.from(res.data));
  if (shape.length !== 3 || shape[0] < 2) throw new Error(`Unexpected Sentinel-1 array shape ${shape.join('x')}`);
  const [bands, h, w] = shape;
  const n = h * w;
  const vh = data.slice(0, n), vv = data.slice(n, 2 * n);
  const mask = bands >= 3 ? data.subarray(2 * n, 3 * n) : null;
  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) valid[i] = vh[i] > 0 && vv[i] > 0 && (!mask || mask[i] > 0) ? 1 : 0;
  return { width: w, height: h, vh, vv, valid };
}

/**
 * Picks the newest pass and up to three earlier passes from the SAME relative
 * orbit (same look angle — comparing across orbits shows geometry, not change).
 */
export function pickRadarScenes(scenes: S1Scene[], maxRefs = S1_MAX_REFERENCES): { latest: S1Scene; references: S1Scene[] } | null {
  const sorted = [...scenes].sort((a, b) => Date.parse(b.datetime) - Date.parse(a.datetime));
  const latest = sorted[0];
  if (!latest) return null;
  const references = sorted
    .filter((s) => s.relativeOrbit === latest.relativeOrbit && s.orbitState === latest.orbitState)
    .filter((s) => Date.parse(latest.datetime) - Date.parse(s.datetime) >= MIN_REFERENCE_GAP_DAYS * DAY_MS)
    .filter((s, i, arr) => arr.findIndex((x) => isoDate(x.datetime) === isoDate(s.datetime)) === i)
    .slice(0, maxRefs);
  return references.length ? { latest, references } : null;
}

/** Newest radar pass + same-orbit references for the tile around `coords`. Null if none. */
export async function fetchRadarStack(
  coords: Coords,
  opts: { sizeKm?: number; now?: Date; lookbackDays?: number; size?: number } = {},
  http: HttpClient = axios
): Promise<RadarStack | null> {
  const now = opts.now ?? new Date();
  const bbox = bboxAround(coords, opts.sizeKm ?? DEFAULT_AOI_SIZE_KM);
  const scenes = await searchS1Scenes(coords, new Date(now.getTime() - (opts.lookbackDays ?? S1_LOOKBACK_DAYS) * DAY_MS), now, http);
  const pick = pickRadarScenes(scenes);
  if (!pick) return null;
  const load = async (scene: S1Scene) => ({ scene, data: await fetchBackscatter(scene.id, bbox, opts.size ?? S1_SIZE_PX, http) });
  const [latest, ...references] = await Promise.all([pick.latest, ...pick.references].map(load));
  console.log(`[S1] Radar: ${isoDate(latest.scene.datetime)} vs ${references.map((r) => isoDate(r.scene.datetime)).join(', ')} (orbit ${latest.scene.relativeOrbit} ${latest.scene.orbitState})`);
  return { latest, references };
}
