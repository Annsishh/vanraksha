import axios from 'axios';
import { STAC_SEARCH_URL, type BBox, type HttpClient } from '../data_fetcher/sentinel_fetcher';
import { bboxesOverlap } from '../legal/boundaries';
import { tileAoiId, type Region, type RegionBounds, type RegionTile, type RegionTileJob } from '../regions';
import type { Store } from '../store';

// ---------------------------------------------------------------------------
// Autopilot ON: when a new Sentinel-2 image covers a watched district, screen
// again only the tiles under that image. Checked every AUTOPILOT_CHECK_MINUTES
// (and on "Run now"). One STAC search per district; job ids
// autopilot:<run>:<image>:<tile> make a redelivered job harmless.
// ---------------------------------------------------------------------------

export const AUTOPILOT_CHECK_MINUTES = Number(process.env.AUTOPILOT_CHECK_MINUTES) || 60;
/** Images cloudier than this (tile-level %) are skipped: their tiles would come back "no clear image". */
export const AUTOPILOT_MAX_IMAGE_CLOUD = Number(process.env.AUTOPILOT_MAX_IMAGE_CLOUD) || 80;

export interface ImageItem { id: string; datetime: string; bbox: BBox; cloud?: number; }

export const rescreenJobId = (regionId: string, itemId: string, index: number) => `autopilot:${regionId}:${itemId}:${index}`;

/** Indices of the tiles that overlap an image's footprint. */
export function tilesUnderImage(tiles: Pick<RegionTile, 'index' | 'bbox'>[], item: ImageItem): number[] {
  return tiles.filter((t) => bboxesOverlap(t.bbox, item.bbox)).map((t) => t.index);
}

/** Sentinel-2 images over the district newer than `since` (oldest first). */
export async function searchNewImages(bounds: RegionBounds, since: string, http: HttpClient = axios): Promise<ImageItem[]> {
  const res = await http.post(STAC_SEARCH_URL, {
    collections: ['sentinel-2-l2a'],
    bbox: [bounds.west, bounds.south, bounds.east, bounds.north],
    datetime: `${since}/..`,
    limit: 100,
    fields: { include: ['id', 'bbox', 'properties.datetime', 'properties.eo:cloud_cover'], exclude: ['assets', 'links', 'geometry'] },
  }, { timeout: 30000 });
  return (res.data?.features ?? [])
    .map((f: any): ImageItem | null => {
      const [minLng, minLat, maxLng, maxLat] = f.bbox ?? [];
      if (![minLng, minLat, maxLng, maxLat].every(Number.isFinite) || !f.properties?.datetime) return null;
      return { id: f.id, datetime: f.properties.datetime, bbox: { minLng, minLat, maxLng, maxLat }, cloud: f.properties['eo:cloud_cover'] };
    })
    .filter((i: ImageItem | null): i is ImageItem => !!i && i.datetime > since)
    .sort((a: ImageItem, b: ImageItem) => a.datetime.localeCompare(b.datetime));
}

export interface SweepResult { checked: number; images: number; tilesQueued: number; runs: { regionId: string; images: number; tilesQueued: number; lastSeen?: string }[] }

/**
 * Checks Autopilot runs for new images and queues the tiles under them.
 * Skips runs that are OFF (unless forced by "Run now") or still screening.
 */
export async function autopilotSweep(deps: {
  store: Store;
  search: (bounds: RegionBounds, since: string) => Promise<ImageItem[]>;
  enqueue: (job: RegionTileJob) => Promise<void>;
  now?: () => Date;
  /** Only this run ("Run now"). */
  regionId?: string;
  /** Check even if Autopilot is OFF for the run. */
  force?: boolean;
}): Promise<SweepResult> {
  const now = deps.now?.() ?? new Date();
  const out: SweepResult = { checked: 0, images: 0, tilesQueued: 0, runs: [] };
  const regions = (await deps.store.listRegions()).filter((r) => r.kind === 'district' && (!deps.regionId || r.id === deps.regionId));
  for (const region of regions) {
    if (!region.autopilot || (!region.autopilot.keepWatching && !deps.force)) continue;
    const tiles = await deps.store.getRegionTiles(region.id);
    if (tiles.some((t) => t.status === 'queued')) continue; // still screening: check next time
    out.checked++;
    const since = region.autopilot.lastSeen ?? region.createdAt;
    let items: ImageItem[];
    try {
      items = (await deps.search(region.bounds, since)).filter((i) => i.datetime > since && (i.cloud ?? 0) <= AUTOPILOT_MAX_IMAGE_CLOUD);
    } catch (err) {
      console.warn(`[Autopilot] ${region.id}: image search failed: ${(err as Error).message}`);
      continue;
    }
    // A tile under several new images is screened once (with the newest image)
    const byTile = new Map<number, ImageItem>();
    for (const item of items) for (const i of tilesUnderImage(tiles, item)) byTile.set(i, item);
    const requeue = tiles.filter((t) => byTile.has(t.index)).map((t) => ({ ...t, status: 'queued' as const, updatedAt: now.toISOString() }));
    if (requeue.length) await deps.store.saveRegionTiles(region.id, requeue);
    for (const t of requeue) {
      const item = byTile.get(t.index)!;
      await deps.enqueue({ kind: 'region_tile', aoi_id: tileAoiId(region.id, t.index), regionId: region.id, index: t.index, jobId: rescreenJobId(region.id, item.id, t.index), rescreen: true });
    }
    const newest = items.length ? items[items.length - 1].datetime : undefined;
    const updated: Region = { ...region, autopilot: { ...region.autopilot, ...(newest ? { lastSeen: newest } : {}), lastCheckAt: now.toISOString() } };
    await deps.store.saveRegion(updated);
    out.images += items.length;
    out.tilesQueued += requeue.length;
    out.runs.push({ regionId: region.id, images: items.length, tilesQueued: requeue.length, ...(newest ? { lastSeen: newest } : {}) });
    if (items.length) console.log(`[Autopilot] ${region.id}: ${items.length} new image(s) → ${requeue.length} tile(s) re-screened`);
  }
  return out;
}
