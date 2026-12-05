import {
  DEFAULT_AOI_SIZE_KM, DEFAULT_MAX_CLOUD_FRACTION, bboxAround, buildBaselineWindow, buildTimeWindows,
  type BandStack, type BBox, type Coords, type TimeWindow, type WindowResult,
} from './data_fetcher/sentinel_fetcher';
import { analyzeLandChangeDetailed, excludeChanges, sceneShifted, CHANGE_CLASSES, type ChangeClass } from './analysis/land_change';
import { lostAreaSqKm } from './analysis/drivers';
import { newJobId, resampleMask, type MonitoringJob } from './pipeline';
import { unpackBits } from './b64';
import type { Store, WatchEntry } from './store';
import type { Ring } from './legal/boundaries';

// ---------------------------------------------------------------------------
// Region scanning: a drawn rectangle is split into 1.28 km tiles (the size the
// YOLO model works at). Each tile is a Kafka message on region-tile-jobs, so
// tiles are screened in parallel by as many workers as there are partitions.
// Screening is cheap — year-over-year spectral change only. Tiles that lost
// forest are promoted to a full scan (YOLO, radar, context, legal, alerts).
// ---------------------------------------------------------------------------

export const REGION_TILE_KM = DEFAULT_AOI_SIZE_KM;
export const MAX_REGION_TILES = Number(process.env.MAX_REGION_TILES) || 64;
/** Tile loss (km²) that promotes a tile to a full scan. 0.01 km² = 1 ha. */
export const REGION_FLAG_SQKM = Number(process.env.REGION_FLAG_SQKM) || 0.01;
/** At most this many tiles per region get a full scan (they're the expensive part). */
export const MAX_PROMOTIONS = Number(process.env.MAX_REGION_PROMOTIONS) || 10;
const THUMB_PX = 256;
const BAND_PX = Math.round((REGION_TILE_KM * 1000) / 10);

export interface RegionBounds { south: number; west: number; north: number; east: number; }

export interface Region {
  id: string;
  name: string;
  userId: string;
  bounds: RegionBounds;
  rows: number;
  cols: number;
  tileKm: number;
  tileCount: number;
  createdAt: string;
  /** 'rect' = drawn rectangle (default); 'district' = Autopilot over a district polygon. */
  kind?: 'rect' | 'district';
  /** Autopilot: the district screened and its outline ([lng, lat] rings). */
  district?: { id: string; name: string; state: string };
  outline?: Ring[];
  /** Full scans this region may start (defaults to MAX_REGION_PROMOTIONS). */
  maxPromotions?: number;
  /** Autopilot plan facts, shown with the run; with keepWatching ("Autopilot ON") new images re-screen it. */
  autopilot?: {
    totalTiles: number; forestTiles: number; areaSqKm: number; minForest: number; landcover: string; keepWatching: boolean;
    /** Newest Sentinel-2 image already handled, and when Autopilot last looked. */
    lastSeen?: string; lastCheckAt?: string;
  };
}

export type TileStatus = 'queued' | 'done' | 'no_data' | 'failed';

export interface RegionTile {
  regionId: string;
  index: number;
  row: number;
  col: number;
  center: Coords;
  bbox: BBox;
  status: TileStatus;
  lostSqKm?: number;
  /** km² per change class. */
  classes?: Partial<Record<ChangeClass, number>>;
  validShare?: number;
  beforeDate?: string | null;
  afterDate?: string | null;
  /** Tile-wide brightness shift between dates — loss figures are less certain. */
  shifted?: boolean;
  flagged?: boolean;
  /** Watch id of the full scan this tile was promoted to. */
  aoi_id?: string;
  reason?: string;
  updatedAt: string;
  /** Autopilot: which ~100 m cells are forest (13 × 13 packed bits); change elsewhere is ignored. */
  forestMask?: string;
}

/** Side of a tile's forest mask (cells) — matches FOREST_MASK_PX in autopilot/plan.ts. */
const FOREST_MASK_PX = 13;

export interface RegionTileImages { trueColor?: string | null; changeMap?: string | null; }

export interface RegionTileJob {
  kind: 'region_tile'; aoi_id: string; regionId: string; index: number; jobId: string;
  /** Autopilot ON: screened again because a new image covers the tile (promote at once, not counted as a first screening). */
  rescreen?: boolean;
}

/** Full scans one new image may start in an Autopilot district. */
export const RESCREEN_PROMOTIONS = Number(process.env.AUTOPILOT_RESCREEN_PROMOTIONS) || 10;

export interface RegionProgress { total: number; done: number; queued: number; noData: number; failed: number; flagged: number; lostSqKm: number; }

const kmPerDegLng = (lat: number) => 111.32 * Math.cos((lat * Math.PI) / 180);

export function validateBounds(raw: any): RegionBounds | null {
  const b = { south: Number(raw?.south), west: Number(raw?.west), north: Number(raw?.north), east: Number(raw?.east) };
  if (Object.values(b).some((v) => !Number.isFinite(v))) return null;
  if (b.south >= b.north || b.west >= b.east) return null;
  if (Math.abs(b.south) > 85 || Math.abs(b.north) > 85 || Math.abs(b.west) > 180 || Math.abs(b.east) > 180) return null;
  return b;
}

/** Grid of tiles covering the bounds; throws with a readable message when too large. */
export function planRegion(bounds: RegionBounds, tileKm = REGION_TILE_KM, maxTiles = MAX_REGION_TILES) {
  const midLat = (bounds.north + bounds.south) / 2;
  const heightKm = (bounds.north - bounds.south) * 111.0;
  const widthKm = (bounds.east - bounds.west) * kmPerDegLng(midLat);
  const rows = Math.max(1, Math.ceil(heightKm / tileKm - 1e-6));
  const cols = Math.max(1, Math.ceil(widthKm / tileKm - 1e-6));
  if (rows * cols > maxTiles) {
    throw new Error(`Area is ${widthKm.toFixed(1)} × ${heightKm.toFixed(1)} km = ${rows * cols} tiles; the limit is ${maxTiles} (about ${(maxTiles * tileKm * tileKm).toFixed(0)} km²). Draw a smaller area.`);
  }
  const dLat = tileKm / 111.0, dLng = tileKm / kmPerDegLng(midLat);
  const tiles: { index: number; row: number; col: number; center: Coords; bbox: BBox }[] = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const center = { lat: bounds.north - (row + 0.5) * dLat, lng: bounds.west + (col + 0.5) * dLng };
      tiles.push({ index: row * cols + col, row, col, center, bbox: bboxAround(center, tileKm) });
    }
  }
  return { rows, cols, widthKm, heightKm, tiles };
}

export function regionProgress(tiles: RegionTile[]): RegionProgress {
  const p: RegionProgress = { total: tiles.length, done: 0, queued: 0, noData: 0, failed: 0, flagged: 0, lostSqKm: 0 };
  for (const t of tiles) {
    if (t.status === 'done') p.done++;
    else if (t.status === 'queued') p.queued++;
    else if (t.status === 'no_data') p.noData++;
    else p.failed++;
    if (t.flagged) p.flagged++;
    p.lostSqKm += t.lostSqKm ?? 0;
  }
  return p;
}

export interface ScreenDeps {
  selectScene: (coords: Coords, bbox: BBox, window: TimeWindow, opts: { imageSize: number; maxCloudFraction: number }) => Promise<WindowResult>;
  fetchBands: (sceneId: string, bbox: BBox, size: number) => Promise<BandStack>;
  now?: () => Date;
}

/** Year-over-year spectral screen of one tile: newest clear month vs the same season last year. */
export async function screenTile(
  tile: Pick<RegionTile, 'regionId' | 'index' | 'row' | 'col' | 'center' | 'bbox' | 'forestMask'>,
  deps: ScreenDeps
): Promise<{ tile: RegionTile; images: RegionTileImages }> {
  const now = deps.now?.() ?? new Date();
  const opts = { imageSize: THUMB_PX, maxCloudFraction: DEFAULT_MAX_CLOUD_FRACTION };
  const [after, before] = await Promise.all([
    deps.selectScene(tile.center, tile.bbox, buildTimeWindows(now)[0], opts),
    deps.selectScene(tile.center, tile.bbox, buildBaselineWindow(now), opts),
  ]);
  const base = { ...tile, beforeDate: before.date, afterDate: after.date, updatedAt: now.toISOString() };
  if (after.status !== 'ok' || before.status !== 'ok' || !after.sceneId || !before.sceneId) {
    const why = after.status !== 'ok' ? `latest month: ${after.reason ?? 'no clear image'}` : `year ago: ${before.reason ?? 'no clear image'}`;
    return { tile: { ...base, status: 'no_data', reason: why }, images: { trueColor: after.imageBase64 } };
  }
  const extent = { width: REGION_TILE_KM, height: REGION_TILE_KM };
  const [b, a] = await Promise.all([deps.fetchBands(before.sceneId, tile.bbox, BAND_PX), deps.fetchBands(after.sceneId, tile.bbox, BAND_PX)]);
  let detailed = analyzeLandChangeDetailed(b, a, extent, { before: before.date, after: after.date }, { minNeighbours: 1 });
  // Autopilot: only count change where the land-cover map says forest (a harvested field is not forest loss)
  if (tile.forestMask) {
    const mask = resampleMask(unpackBits(tile.forestMask, FOREST_MASK_PX * FOREST_MASK_PX), FOREST_MASK_PX, FOREST_MASK_PX, detailed.width, detailed.height);
    detailed = excludeChanges(detailed, (i) => mask[i] === 0, 'Not forest in ESA WorldCover (cropland, settlement or open land)');
  }
  const lc = detailed.result;
  const lost = lostAreaSqKm(lc, null);
  return {
    tile: {
      ...base,
      status: 'done',
      lostSqKm: lost,
      classes: Object.fromEntries(CHANGE_CLASSES.map((c) => [c, lc.classes[c].area_sqkm])),
      validShare: lc.validShare,
      shifted: sceneShifted(lc),
      flagged: lost >= REGION_FLAG_SQKM,
    },
    images: { trueColor: after.imageBase64, changeMap: lc.changeMapBase64 },
  };
}

export const tileAoiId = (regionId: string, index: number) => `${regionId}_t${index}`;

type TileDeps = { store: Store; screen: ScreenDeps; enqueue: (job: MonitoringJob) => Promise<void>; maxPromotions?: number; now?: () => Date };

/** Turns a flagged tile into a watched area with a full scan; returns the tile with its watch id (or a reason). */
async function promoteTile(region: Region, tile: RegionTile, deps: TileDeps, now: () => string): Promise<RegionTile> {
  const aoi_id = tileAoiId(region.id, tile.index);
  const autopilot = region.district ? { regionId: region.id, district: region.district.name, state: region.district.state } : undefined;
  const watch: WatchEntry = {
    aoi_id, userId: region.userId, name: `${region.name} · tile ${tile.row + 1}-${tile.col + 1}`,
    coords: tile.center, createdAt: now(), regionId: region.id, ...(autopilot ? { autopilot } : {}),
  };
  try {
    await deps.store.saveWatch(watch);
    await deps.store.setAreaHistory(aoi_id, { aoi_id, coords: watch.coords, userId: watch.userId, name: watch.name, status: 'queued', updatedAt: now() });
    await deps.enqueue({
      aoi_id, coords: watch.coords, userId: watch.userId, name: watch.name, jobId: newJobId(aoi_id), regionId: region.id,
      ...(autopilot ? { autopilot: { district: autopilot.district, state: autopilot.state } } : {}),
    });
    return { ...tile, aoi_id };
  } catch (err) {
    return { ...tile, reason: `Full scan not queued: ${(err as Error).message}` };
  }
}

/**
 * Autopilot: once every tile of the district has been screened, the full scans
 * go to the flagged tiles that lost the most forest — not to whichever tiles
 * happened to be screened first. A tile whose two dates differ in overall
 * brightness (haze, or a different leaf season) counts with half its loss: it
 * may be overstated, but a 29 ha suspect must still beat a clean 1 ha one
 * (the full scan checks haze itself). Runs once per region (claimed in Redis).
 */
export const promotionScore = (t: Pick<RegionTile, 'lostSqKm' | 'shifted'>) => (t.lostSqKm ?? 0) * (t.shifted ? 0.5 : 1);

async function finalizeDistrict(region: Region, deps: TileDeps, now: () => string) {
  if (!(await deps.store.claimAlert(`region-final:${region.id}`, 30 * 24 * 3600))) return;
  const max = region.maxPromotions ?? deps.maxPromotions ?? MAX_PROMOTIONS;
  const flagged = (await deps.store.getRegionTiles(region.id)).filter((t) => t.flagged && !t.aoi_id)
    .sort((a, b) => promotionScore(b) - promotionScore(a));
  for (const [k, tile] of flagged.entries()) {
    const next = k < max
      ? await promoteTile(region, tile, deps, now)
      : { ...tile, reason: `Not auto-scanned: smaller loss than the ${max} tiles that got full scans (open it to scan by hand)` };
    await deps.store.saveRegionTile(next);
  }
  console.log(`[Autopilot] ${region.id} screened: ${flagged.length} flagged, ${Math.min(max, flagged.length)} sent to full scans (biggest losses first)`);
}

/**
 * Kafka handler for one tile. Never throws (a failure is stored on the tile).
 * Drawn regions: a flagged tile becomes a watched AOI with a full scan at once,
 * up to MAX_PROMOTIONS. Autopilot districts: promotion waits for the whole
 * district, then the biggest losses go first (finalizeDistrict).
 */
export async function processRegionTile(job: RegionTileJob, deps: TileDeps): Promise<RegionTile | null> {
  const now = () => (deps.now?.() ?? new Date()).toISOString();
  const region = await deps.store.getRegion(job.regionId).catch(() => null);
  if (!region) { console.warn(`[Region] Tile for unknown region ${job.regionId} dropped`); return null; }
  // One tile, not the whole region: an Autopilot district can have 1500 tiles
  const existing = await deps.store.getRegionTile(job.regionId, job.index);
  if (!existing) return null;
  const maxPromotions = region.maxPromotions ?? deps.maxPromotions ?? MAX_PROMOTIONS;
  const district = region.kind === 'district';

  let result: RegionTile;
  let images: RegionTileImages = {};
  try {
    ({ tile: result, images } = await screenTile(existing, deps.screen));
  } catch (err) {
    result = { ...existing, status: 'failed', reason: (err as Error)?.message ?? String(err), updatedAt: now() };
  }
  if (existing.aoi_id) result = { ...result, aoi_id: existing.aoi_id }; // a redelivery keeps its full scan

  if (result.flagged && !district && !result.aoi_id) {
    const n = await deps.store.incrRegionPromotions(job.regionId);
    result = n <= maxPromotions
      ? await promoteTile(region, result, deps, now)
      : { ...result, reason: `Not auto-scanned: region limit of ${maxPromotions} full scans reached` };
  }
  // Autopilot ON: a fresh image flagged this tile — scan it now (capped per image)
  if (result.flagged && district && job.rescreen && !result.aoi_id) {
    const image = job.jobId.split(':').slice(0, 3).join(':');
    const n = await deps.store.incrRegionPromotions(image);
    result = n <= RESCREEN_PROMOTIONS
      ? await promoteTile(region, result, deps, now)
      : { ...result, reason: `Not auto-scanned: ${RESCREEN_PROMOTIONS} full scans already started for this image` };
  }

  // District runs screen up to 1500 tiles: keep thumbnails only where someone will look (flagged tiles)
  const keepImages = region.kind !== 'district' || !!result.flagged;
  await deps.store.saveRegionTile(result, keepImages ? images : undefined);
  console.log(`[Region] ${job.regionId} tile ${job.index} → ${result.status}` +
    (result.lostSqKm != null ? `, ${(result.lostSqKm * 100).toFixed(2)} ha lost` : '') + (result.aoi_id ? ' → full scan' : ''));

  // Autopilot: count each tile once (Kafka may redeliver); the last one starts the promotions
  if (district && !job.rescreen && existing.status === 'queued' && (await deps.store.incrRegionDone(region.id)) >= region.tileCount) {
    await finalizeDistrict(region, deps, now);
  }
  return result;
}
