import axios from 'axios';
import { PNG } from 'pngjs';

// ---------------------------------------------------------------------------
// Sentinel-2 L2A imagery via Microsoft Planetary Computer (free, no API key).
//
// Why not NASA GIBS / MODIS any more?
//   MODIS/GOES pixels are 250 m–1 km. Cropped to a forest plot they render as a
//   single solid colour, so YOLO never detects anything (areas were always 0).
//   Sentinel-2 is 10 m/pixel, revisits every ~5 days and ships a per-pixel
//   Scene Classification Layer (SCL) we use as a cloud mask on the exact crop.
//
// Footprint: the Roboflow deforestation model responds best to a ~1.3 km tile
// rendered at 512 px (tested: 0.60 conf @ 1.28 km, 0.26 @ 2.56 km, <0.1 @ 5 km+).
// ---------------------------------------------------------------------------

export const STAC_SEARCH_URL = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
export const DATA_API_BASE = 'https://planetarycomputer.microsoft.com/api/data/v1';
export const COLLECTION = 'sentinel-2-l2a';

export const DEFAULT_AOI_SIZE_KM = Number(process.env.AOI_SIZE_KM) || 1.28;
export const DEFAULT_IMAGE_SIZE = 512;
/** Max share of cloud/shadow/no-data pixels in the crop for a scene to count as usable. */
export const DEFAULT_MAX_CLOUD_FRACTION = Number(process.env.MAX_CLOUD_FRACTION) || 0.2;
/** How many candidate scenes per window we cloud-check before giving up. */
export const MAX_CANDIDATES_PER_WINDOW = 8;
/** Stop searching a window early once a crop is at least this clear. */
const GOOD_ENOUGH_CLOUD_FRACTION = 0.02;
/** Cloud masks fetched concurrently per round. */
export const CLOUD_CHECK_BATCH = 3;

const SCL_SAMPLE_SIZE = 64; // SCL is 20 m/pixel → 64 px covers 1.28 km natively
/**
 * SCL classes treated as "can't see the ground":
 * 0 no data, 1 saturated/defective, 3 cloud shadow, 8 cloud medium prob,
 * 9 cloud high prob, 10 thin cirrus.
 */
const INVALID_SCL_CLASSES = new Set([0, 1, 3, 8, 9, 10]);

export interface Coords { lat: number; lng: number; }

export interface BBox { minLng: number; minLat: number; maxLng: number; maxLat: number; }

export interface TimeWindow { label: 'T0' | 'T-30' | 'T-60' | 'T-365' | 'LATEST' | 'PREVIOUS'; start: Date; end: Date; }

export interface SceneCandidate { id: string; datetime: string; tileCloudCover: number; }

export interface WindowResult {
  label: TimeWindow['label'];
  windowStart: string;          // YYYY-MM-DD
  windowEnd: string;            // YYYY-MM-DD
  status: 'ok' | 'no_data';
  /** Acquisition date of the chosen scene (YYYY-MM-DD), null if no scene at all. */
  date: string | null;
  sceneId: string | null;
  /** Share (0–1) of the crop hidden by cloud/shadow/no-data; null if no scene. */
  cloudFraction: number | null;
  /** JPEG true-colour crop, base64. Present for the clearest scene even if too cloudy. */
  imageBase64: string | null;
  reason?: string;
}

export interface TimeseriesResult {
  satellite: string;
  bbox: BBox;
  extentKm: { width: number; height: number };
  imageSize: number;
  windows: WindowResult[];
  /** Same season one year earlier — used for year-over-year land-change analysis. */
  baseline?: WindowResult;
}

/** Surface reflectance (0–0.5) per pixel for the bands the land-change rules use. */
export interface BandStack {
  width: number;
  height: number;
  b02: Float32Array; b03: Float32Array; b04: Float32Array;
  b08: Float32Array; b11: Float32Array; b12: Float32Array;
  /** 1 where the SCL mask says the ground is visible, 0 for cloud/shadow/no-data. */
  valid: Uint8Array;
}

export interface HttpClient {
  get: (url: string, config?: any) => Promise<{ data: any; headers?: any }>;
  post: (url: string, body: any, config?: any) => Promise<{ data: any; headers?: any }>;
}

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

/** Square bounding box of `sizeKm` × `sizeKm` centred on the point. */
export function bboxAround({ lat, lng }: Coords, sizeKm: number): BBox {
  const halfKm = sizeKm / 2;
  const dLat = halfKm / 111.0;
  const dLng = halfKm / (111.32 * Math.cos((lat * Math.PI) / 180));
  return { minLng: lng - dLng, minLat: lat - dLat, maxLng: lng + dLng, maxLat: lat + dLat };
}

export function bboxToString(b: BBox): string {
  return [b.minLng, b.minLat, b.maxLng, b.maxLat].map((v) => v.toFixed(6)).join(',');
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Three consecutive, non-overlapping 30-day windows ending at `now`. */
export function buildTimeWindows(now: Date): TimeWindow[] {
  const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY_MS);
  return [
    { label: 'T0', start: at(30), end: now },
    { label: 'T-30', start: at(60), end: at(30) },
    { label: 'T-60', start: at(90), end: at(60) },
  ];
}

export function isoDate(d: Date | string): string {
  return new Date(d).toISOString().slice(0, 10);
}

/** Same calendar season one year earlier (±30 days around now − 365 d). */
export function buildBaselineWindow(now: Date): TimeWindow {
  const at = (daysAgo: number) => new Date(now.getTime() - daysAgo * DAY_MS);
  return { label: 'T-365', start: at(395), end: at(335) };
}

/** Per-pixel visibility from a decoded SCL PNG: 1 = clear ground, 0 = cloud/shadow/no-data. */
export function sclValidMask(pngBuffer: Buffer): { width: number; height: number; valid: Uint8Array } {
  const png = PNG.sync.read(pngBuffer);
  const total = png.width * png.height;
  const valid = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const value = png.data[i * 4];      // grey value = SCL class
    const alpha = png.data[i * 4 + 3];  // 0 = outside the scene footprint
    valid[i] = alpha === 0 || INVALID_SCL_CLASSES.has(value) ? 0 : 1;
  }
  return { width: png.width, height: png.height, valid };
}

/** Share of pixels in a decoded SCL PNG that are cloud, shadow or no-data. */
export function cloudFractionFromScl(pngBuffer: Buffer): number {
  const { valid } = sclValidMask(pngBuffer);
  if (valid.length === 0) return 1;
  let invalid = 0;
  for (let i = 0; i < valid.length; i++) if (!valid[i]) invalid++;
  return invalid / valid.length;
}

/**
 * L2A processing baseline ≥ 04.00 stores DN = reflectance × 10000 + 1000.
 * Rendering with rescale=1000,6000 maps reflectance 0–0.5 onto 0–255.
 */
export const REFLECTANCE_RESCALE = '1000,6000';
export const REFLECTANCE_MAX = 0.5;

/** Decodes a 3-band PNG rendered with REFLECTANCE_RESCALE into reflectance arrays. */
export function decodeReflectancePng(pngBuffer: Buffer): { width: number; height: number; bands: Float32Array[] } {
  const png = PNG.sync.read(pngBuffer);
  const total = png.width * png.height;
  const bands = [new Float32Array(total), new Float32Array(total), new Float32Array(total)];
  for (let i = 0; i < total; i++) {
    for (let c = 0; c < 3; c++) bands[c][i] = (png.data[i * 4 + c] / 255) * REFLECTANCE_MAX;
  }
  return { width: png.width, height: png.height, bands };
}

// ---------------------------------------------------------------------------
// Planetary Computer calls
// ---------------------------------------------------------------------------

export async function searchScenes(
  coords: Coords,
  window: TimeWindow,
  http: HttpClient = axios,
  order: { by: 'cloud' | 'newest'; limit?: number } = { by: 'cloud' }
): Promise<SceneCandidate[]> {
  const body = {
    collections: [COLLECTION],
    intersects: { type: 'Point', coordinates: [coords.lng, coords.lat] },
    datetime: `${window.start.toISOString()}/${window.end.toISOString()}`,
    limit: order.limit ?? MAX_CANDIDATES_PER_WINDOW,
    sortby: order.by === 'newest'
      ? [{ field: 'datetime', direction: 'desc' }]
      : [{ field: 'eo:cloud_cover', direction: 'asc' }],
    fields: {
      include: ['id', 'properties.datetime', 'properties.eo:cloud_cover'],
      exclude: ['assets', 'links', 'geometry'],
    },
  };
  const res = await http.post(STAC_SEARCH_URL, body, { timeout: 20000 });
  const features: any[] = res.data?.features ?? [];
  return features.map((f) => ({
    id: f.id,
    datetime: f.properties?.datetime,
    tileCloudCover: f.properties?.['eo:cloud_cover'] ?? 100,
  }));
}

/** A crop size: `n` for n×n pixels, or width × height. */
export type CropSize = number | { width: number; height: number };
const sizePath = (size: CropSize) => (typeof size === 'number' ? `${size}x${size}` : `${size.width}x${size.height}`);

function cropUrl(sceneId: string, bbox: BBox, size: CropSize, params: string, format: 'jpg' | 'png') {
  return (
    `${DATA_API_BASE}/item/bbox/${bboxToString(bbox)}/${sizePath(size)}.${format}` +
    `?collection=${COLLECTION}&item=${encodeURIComponent(sceneId)}&${params}`
  );
}

export async function fetchCloudFraction(sceneId: string, bbox: BBox, http: HttpClient = axios) {
  const url = cropUrl(sceneId, bbox, SCL_SAMPLE_SIZE, 'assets=SCL&nodata=0&resampling=nearest', 'png');
  const res = await http.get(url, { responseType: 'arraybuffer', timeout: 20000 });
  return cloudFractionFromScl(Buffer.from(res.data));
}

export async function fetchTrueColor(sceneId: string, bbox: BBox, size: number, http: HttpClient = axios) {
  const url = cropUrl(
    sceneId, bbox, size,
    `assets=visual&asset_bidx=${encodeURIComponent('visual|1,2,3')}&nodata=0`,
    'jpg'
  );
  const res = await http.get(url, { responseType: 'arraybuffer', timeout: 30000 });
  const contentType: string = res.headers?.['content-type'] ?? '';
  if (!contentType.startsWith('image/')) {
    throw new Error(`Planetary Computer returned ${contentType || 'unknown content'} for ${sceneId}`);
  }
  return Buffer.from(res.data).toString('base64');
}

async function fetchPng(url: string, http: HttpClient): Promise<Buffer> {
  const res = await http.get(url, { responseType: 'arraybuffer', timeout: 30000 });
  return Buffer.from(res.data);
}

/** Six reflectance bands + SCL validity mask for a crop, all at `size`×`size` (or width × height). */
export async function fetchBands(sceneId: string, bbox: BBox, size: CropSize, http: HttpClient = axios): Promise<BandStack> {
  const bandUrl = (bands: string[]) => cropUrl(
    sceneId, bbox, size,
    bands.map((b) => `assets=${b}`).join('&') + `&rescale=${REFLECTANCE_RESCALE}&nodata=0`,
    'png'
  );
  const [a, b, scl] = await Promise.all([
    fetchPng(bandUrl(['B04', 'B08', 'B11']), http),
    fetchPng(bandUrl(['B02', 'B03', 'B12']), http),
    fetchPng(cropUrl(sceneId, bbox, size, 'assets=SCL&nodata=0&resampling=nearest', 'png'), http),
  ]);
  const first = decodeReflectancePng(a);
  const second = decodeReflectancePng(b);
  const mask = sclValidMask(scl);
  const n = first.width * first.height;
  if (second.width * second.height !== n || mask.valid.length !== n) {
    throw new Error(`Band crops for ${sceneId} have mismatched sizes`);
  }
  return {
    width: first.width, height: first.height,
    b04: first.bands[0], b08: first.bands[1], b11: first.bands[2],
    b02: second.bands[0], b03: second.bands[1], b12: second.bands[2],
    valid: mask.valid,
  };
}

/**
 * Picks the scene whose *crop* is least cloudy within a window. Tile-level
 * cloud cover (e.g. 70%) says little about a 1.3 km crop, so each candidate's
 * SCL mask is sampled until a clear-enough one is found.
 */
export async function selectClearestScene(
  coords: Coords,
  bbox: BBox,
  window: TimeWindow,
  opts: { imageSize: number; maxCloudFraction: number },
  http: HttpClient = axios
): Promise<WindowResult> {
  const base = {
    label: window.label,
    windowStart: isoDate(window.start),
    windowEnd: isoDate(window.end),
  };

  const candidates = await searchScenes(coords, window, http);
  if (candidates.length === 0) {
    return { ...base, status: 'no_data', date: null, sceneId: null, cloudFraction: null,
      imageBase64: null, reason: 'No Sentinel-2 scenes in this window' };
  }

  // Cloud checks run CLOUD_CHECK_BATCH at a time (they used to run one after
  // another — 8 sequential round trips in a cloudy window). Candidates are
  // sorted clearest-tile-first, so the first batch usually contains a winner.
  let best: { scene: SceneCandidate; cloud: number } | null = null;
  for (let i = 0; i < candidates.length; i += CLOUD_CHECK_BATCH) {
    const batch = candidates.slice(i, i + CLOUD_CHECK_BATCH);
    const clouds = await Promise.all(batch.map((scene) => fetchCloudFraction(scene.id, bbox, http).catch((err) => {
      console.warn(`[S2] Cloud check failed for ${scene.id}: ${(err as Error).message}`);
      return null;
    })));
    batch.forEach((scene, k) => {
      const cloud = clouds[k];
      if (cloud != null && (!best || cloud < best.cloud)) best = { scene, cloud };
    });
    if (best && (best as { cloud: number }).cloud <= GOOD_ENOUGH_CLOUD_FRACTION) break;
  }

  if (!best) {
    return { ...base, status: 'no_data', date: null, sceneId: null, cloudFraction: null,
      imageBase64: null, reason: 'Could not read cloud mask for any scene' };
  }

  const imageBase64 = await fetchTrueColor(best.scene.id, bbox, opts.imageSize, http);
  const usable = best.cloud <= opts.maxCloudFraction;
  return {
    ...base,
    status: usable ? 'ok' : 'no_data',
    date: isoDate(best.scene.datetime),
    sceneId: best.scene.id,
    cloudFraction: best.cloud,
    imageBase64,
    ...(usable ? {} : {
      reason: `Clearest scene is ${Math.round(best.cloud * 100)}% cloud ` +
              `(limit ${Math.round(opts.maxCloudFraction * 100)}%)`,
    }),
  };
}

/**
 * Fetches the clearest Sentinel-2 crop for each of T0 / T-30 / T-60
 * (three consecutive 30-day windows ending today).
 */
export async function fetchTimeseriesImages(
  coords: Coords,
  opts: { sizeKm?: number; imageSize?: number; maxCloudFraction?: number; now?: Date; includeBaseline?: boolean } = {},
  http: HttpClient = axios
): Promise<TimeseriesResult> {
  const sizeKm = opts.sizeKm ?? DEFAULT_AOI_SIZE_KM;
  const imageSize = opts.imageSize ?? DEFAULT_IMAGE_SIZE;
  const maxCloudFraction = opts.maxCloudFraction ?? DEFAULT_MAX_CLOUD_FRACTION;
  const bbox = bboxAround(coords, sizeKm);
  const now = opts.now ?? new Date();
  const windows = buildTimeWindows(now);
  const includeBaseline = opts.includeBaseline ?? true;

  console.log(`[S2] Sentinel-2 L2A | ${sizeKm} km tile | coords: ${JSON.stringify(coords)}`);

  const select = (w: TimeWindow) => selectClearestScene(coords, bbox, w, { imageSize, maxCloudFraction }, http);
  const [results, baseline] = await Promise.all([
    Promise.all(windows.map(select)),
    // A missing baseline must not sink the whole scan — it only feeds land-change analysis.
    includeBaseline
      ? select(buildBaselineWindow(now)).catch((err): WindowResult => ({
          label: 'T-365', windowStart: '', windowEnd: '', status: 'no_data', date: null, sceneId: null,
          cloudFraction: null, imageBase64: null, reason: `Baseline fetch failed: ${(err as Error).message}`,
        }))
      : Promise.resolve(undefined),
  ]);
  for (const r of baseline ? [...results, baseline] : results) {
    console.log(
      `[S2] ${r.label} (${r.windowStart}→${r.windowEnd}): ${r.status}` +
      (r.date ? ` scene ${r.date}, ${Math.round((r.cloudFraction ?? 0) * 100)}% cloud` : '') +
      (r.reason ? ` — ${r.reason}` : '')
    );
  }

  return {
    satellite: 'Sentinel-2 L2A',
    bbox,
    extentKm: { width: sizeKm, height: sizeKm },
    imageSize,
    windows: results,
    ...(baseline ? { baseline } : {}),
  };
}

// ---------------------------------------------------------------------------
// Pass-to-pass change: the two most recent clear images, whatever their date.
// The 30-day windows pick the *clearest* scene, which can be weeks old; a
// clearing made in two days shows up first between consecutive clear passes.
// ---------------------------------------------------------------------------

export const RECENT_LOOKBACK_DAYS = 60;
/** Two images closer than this are the same overpass seen from two tiles. */
export const MIN_PASS_GAP_DAYS = 2;
/** Cap on cloud checks while walking back through recent scenes. */
const MAX_RECENT_CHECKS = 12;
/** Recent-pass cloud checks fetched concurrently per round. */
const RECENT_CHECK_BATCH = 4;

export interface RecentPair { latest: WindowResult; previous: WindowResult; gapDays: number; }

/**
 * Walks back from today through Sentinel-2 passes and returns the newest two
 * whose crop is clear enough. Null if fewer than two clear passes exist in
 * the lookback (typical in monsoon — radar covers that case).
 */
export async function findRecentClearPair(
  coords: Coords,
  opts: { sizeKm?: number; imageSize?: number; maxCloudFraction?: number; now?: Date; lookbackDays?: number } = {},
  http: HttpClient = axios
): Promise<RecentPair | null> {
  const sizeKm = opts.sizeKm ?? DEFAULT_AOI_SIZE_KM;
  const imageSize = opts.imageSize ?? DEFAULT_IMAGE_SIZE;
  const maxCloud = opts.maxCloudFraction ?? DEFAULT_MAX_CLOUD_FRACTION;
  const now = opts.now ?? new Date();
  const lookback = opts.lookbackDays ?? RECENT_LOOKBACK_DAYS;
  const bbox = bboxAround(coords, sizeKm);
  const window: TimeWindow = { label: 'LATEST', start: new Date(now.getTime() - lookback * DAY_MS), end: now };

  const scenes = await searchScenes(coords, window, http, { by: 'newest', limit: 30 });
  const clear: { scene: SceneCandidate; cloud: number }[] = [];
  const tooClose = (a: SceneCandidate, b: SceneCandidate) => Math.abs(Date.parse(a.datetime) - Date.parse(b.datetime)) < MIN_PASS_GAP_DAYS * DAY_MS;
  let checks = 0;
  let i = 0;
  // Walk back in rounds of RECENT_CHECK_BATCH concurrent cloud checks
  while (clear.length < 2 && checks < MAX_RECENT_CHECKS && i < scenes.length) {
    const batch: SceneCandidate[] = [];
    while (batch.length < RECENT_CHECK_BATCH && i < scenes.length && checks + batch.length < MAX_RECENT_CHECKS) {
      const scene = scenes[i++];
      const last = clear[clear.length - 1];
      if (last && tooClose(last.scene, scene)) continue;
      batch.push(scene);
    }
    if (!batch.length) break;
    checks += batch.length;
    const clouds = await Promise.all(batch.map((scene) => fetchCloudFraction(scene.id, bbox, http).catch(() => null)));
    batch.forEach((scene, k) => {
      if (clear.length === 2) return;
      const last = clear[clear.length - 1];
      if (last && tooClose(last.scene, scene)) return; // same overpass seen from another tile
      const cloud = clouds[k];
      if (cloud != null && cloud <= maxCloud) clear.push({ scene, cloud });
    });
  }
  if (clear.length < 2) return null;

  const toResult = async (label: 'LATEST' | 'PREVIOUS', c: { scene: SceneCandidate; cloud: number }): Promise<WindowResult> => ({
    label, windowStart: isoDate(window.start), windowEnd: isoDate(window.end), status: 'ok',
    date: isoDate(c.scene.datetime), sceneId: c.scene.id, cloudFraction: c.cloud,
    imageBase64: await fetchTrueColor(c.scene.id, bbox, imageSize, http),
  });
  const [latest, previous] = await Promise.all([toResult('LATEST', clear[0]), toResult('PREVIOUS', clear[1])]);
  const gapDays = Math.round((Date.parse(clear[0].scene.datetime) - Date.parse(clear[1].scene.datetime)) / DAY_MS);
  console.log(`[S2] Recent pair: ${previous.date} → ${latest.date} (${gapDays} days, ${checks} cloud checks)`);
  return { latest, previous, gapDays };
}

// ---------------------------------------------------------------------------
// 13-month NDVI history — the tile's own seasonal rhythm. Lets the analysis
// tell a deciduous forest dropping its leaves (Mar–May in much of India) from
// trees actually being cut, and gives the UI a live vegetation trend chart.
// One STAC search for the whole period + one small crop per month, in
// parallel. Past months never change, so with the shared cache a rescan only
// downloads the newest month.
// ---------------------------------------------------------------------------

export interface NdviPoint {
  /** YYYY-MM */
  month: string;
  date: string;
  sceneId: string;
  /** Mean NDVI over clear pixels of the tile. */
  ndvi: number;
  /** Share of the tile clear in that scene. */
  validShare: number;
}

const NDVI_SAMPLE_PX = 64;
/** A monthly scene needs at least this share of the tile clear. */
const NDVI_MIN_VALID = 0.5;

/** Mean NDVI over SCL-clear pixels (pure, exported for tests). */
export function meanNdvi(red: Float32Array, nir: Float32Array, valid: Uint8Array): { ndvi: number; validShare: number } {
  let sum = 0, n = 0;
  for (let i = 0; i < valid.length; i++) {
    if (!valid[i]) continue;
    const d = nir[i] + red[i];
    if (d <= 0) continue;
    sum += (nir[i] - red[i]) / d;
    n++;
  }
  return { ndvi: n ? sum / n : NaN, validShare: valid.length ? n / valid.length : 0 };
}

export async function fetchNdviStat(sceneId: string, bbox: BBox, http: HttpClient = axios, size = NDVI_SAMPLE_PX) {
  const [bands, scl] = await Promise.all([
    fetchPng(cropUrl(sceneId, bbox, size, `assets=B04&assets=B08&assets=B11&rescale=${REFLECTANCE_RESCALE}&nodata=0`, 'png'), http),
    fetchPng(cropUrl(sceneId, bbox, size, 'assets=SCL&nodata=0&resampling=nearest', 'png'), http),
  ]);
  const b = decodeReflectancePng(bands);
  const mask = sclValidMask(scl);
  if (mask.valid.length !== b.width * b.height) throw new Error(`NDVI crops for ${sceneId} have mismatched sizes`);
  return meanNdvi(b.bands[0], b.bands[1], mask.valid);
}

/** Groups scenes by calendar month, keeping the `perMonth` lowest-cloud ones (pure, exported for tests). */
export function pickMonthlyScenes(scenes: SceneCandidate[], perMonth = 2): Map<string, SceneCandidate[]> {
  const byMonth = new Map<string, SceneCandidate[]>();
  for (const s of [...scenes].sort((a, b) => a.tileCloudCover - b.tileCloudCover)) {
    const m = s.datetime.slice(0, 7);
    const list = byMonth.get(m) ?? [];
    if (list.length < perMonth) list.push(s);
    byMonth.set(m, list);
  }
  return new Map([...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

export async function fetchNdviSeries(
  coords: Coords,
  opts: { sizeKm?: number; months?: number; now?: Date } = {},
  http: HttpClient = axios
): Promise<NdviPoint[]> {
  const now = opts.now ?? new Date();
  const months = opts.months ?? 13;
  const bbox = bboxAround(coords, opts.sizeKm ?? DEFAULT_AOI_SIZE_KM);
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (months - 1), 1));
  const res = await http.post(STAC_SEARCH_URL, {
    collections: [COLLECTION],
    intersects: { type: 'Point', coordinates: [coords.lng, coords.lat] },
    datetime: `${start.toISOString()}/${now.toISOString()}`,
    query: { 'eo:cloud_cover': { lt: 60 } },
    sortby: [{ field: 'eo:cloud_cover', direction: 'asc' }],
    limit: 300,
    fields: { include: ['id', 'properties.datetime', 'properties.eo:cloud_cover'], exclude: ['assets', 'links', 'geometry'] },
  }, { timeout: 30000 });
  const scenes: SceneCandidate[] = (res.data?.features ?? []).map((f: any) => ({
    id: f.id, datetime: f.properties?.datetime, tileCloudCover: f.properties?.['eo:cloud_cover'] ?? 100,
  }));

  const monthly = pickMonthlyScenes(scenes);
  const points = await Promise.all([...monthly.entries()].map(async ([month, candidates]) => {
    for (const scene of candidates) {
      try {
        const stat = await fetchNdviStat(scene.id, bbox, http);
        if (stat.validShare >= NDVI_MIN_VALID && Number.isFinite(stat.ndvi)) {
          return { month, date: isoDate(scene.datetime), sceneId: scene.id, ndvi: stat.ndvi, validShare: stat.validShare };
        }
      } catch { /* try the next candidate */ }
    }
    return null;
  }));
  return points.filter((p): p is NdviPoint => !!p);
}
