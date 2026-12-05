import { THRESHOLDS, indices } from '../analysis/land_change';
import {
  bboxAround, buildTimeWindows, DEFAULT_MAX_CLOUD_FRACTION, fetchBands, selectClearestScene,
  type BandStack, type Coords, type HttpClient, type TimeWindow,
} from '../data_fetcher/sentinel_fetcher';
import { CELLS, GRID, TILE_KM } from './model';

// ---------------------------------------------------------------------------
// Seeding the simulator from the real tile: the newest clear Sentinel-2 image
// of the simulated 1.28 km tile says which 10 m cells are forest today (the
// pipeline's own "vegetated" NDVI threshold), and its true-colour picture
// becomes the ground under the 3D trees.
// ---------------------------------------------------------------------------

/** NDVI at or above this is forest — the same threshold the change rules use. */
export const REAL_FOREST_NDVI = THRESHOLDS.vegetatedNdvi;

export interface RealTile { bands: BandStack; imageBase64: string | null; date: string; sceneId: string; }

/** 1 = forest per NDVI; cloudy/no-data cells are assumed forest (this is a protected forest tile). */
export function forestMaskFromBands(b: BandStack): { mask: Uint8Array; forestShare: number } {
  if (b.width !== GRID || b.height !== GRID) throw new Error(`Expected ${GRID}×${GRID} bands`);
  const mask = new Uint8Array(CELLS);
  let forest = 0;
  for (let i = 0; i < CELLS; i++) {
    const isForest = !b.valid[i] || indices({ b02: b.b02[i], b03: b.b03[i], b04: b.b04[i], b08: b.b08[i], b11: b.b11[i], b12: b.b12[i] }).ndvi >= REAL_FOREST_NDVI;
    if (isForest) { mask[i] = 1; forest++; }
  }
  return { mask, forestShare: forest / CELLS };
}

/** Newest clear Sentinel-2 scene of the tile (last 30 days, else last 120) with its bands and true colour. */
export async function fetchRealTile(coords: Coords, http: HttpClient, now = new Date()): Promise<RealTile> {
  const bbox = bboxAround(coords, TILE_KM);
  const recent = buildTimeWindows(now)[0];
  const wider: TimeWindow = { label: 'T0', start: new Date(now.getTime() - 120 * 86400e3), end: now };
  for (const window of [recent, wider]) {
    const w = await selectClearestScene(coords, bbox, window, { imageSize: 512, maxCloudFraction: DEFAULT_MAX_CLOUD_FRACTION }, http);
    if (w.status === 'ok' && w.sceneId && w.date) {
      const bands = await fetchBands(w.sceneId, bbox, GRID, http);
      return { bands, imageBase64: w.imageBase64, date: w.date, sceneId: w.sceneId };
    }
  }
  throw new Error('no clear Sentinel-2 image of this tile in the last 120 days');
}
