import { rasterize } from '../legal/assess';
import { RISK_RULES } from './rules';
import type { Box, LatLng, RiskForest, RiskPartPlan, Ring } from './model';

// ---------------------------------------------------------------------------
// Splits a forest into parts and places its 30 m cells. All parts of a forest
// share one grid (same cell size, cells line up across part edges). Each part
// is up to PART_CELLS × PART_CELLS (≈ 10 × 10 km) and is fetched with a
// PAD_CELLS margin (3 km): distances to water, roads and the forest edge, and
// the ground draining into a stream, all reach across the part's edge.
// ---------------------------------------------------------------------------

/** Largest part side in cells (≈ 10 km; a 10 km box is 334 cells, so a little slack avoids 1-cell slivers). */
export const PART_CELLS = 345;
export const PAD_CELLS = Math.ceil(RISK_RULES.access.withinM / RISK_RULES.cellM); // 100
/** A drawn box must be at least this wide and tall (km). */
export const MIN_BOX_KM = 0.5;

const KM_PER_DEG_LAT = 111.0;
const kmPerDegLng = (lat: number) => 111.32 * Math.cos((lat * Math.PI) / 180);

export function cellDegrees(midLat: number): { cellDegLng: number; cellDegLat: number } {
  const km = RISK_RULES.cellM / 1000;
  return { cellDegLng: km / kmPerDegLng(midLat), cellDegLat: km / KM_PER_DEG_LAT };
}

export function boxSizeKm(b: Box): { widthKm: number; heightKm: number } {
  const midLat = (b.minLat + b.maxLat) / 2;
  return { widthKm: (b.maxLng - b.minLng) * kmPerDegLng(midLat), heightKm: (b.maxLat - b.minLat) * KM_PER_DEG_LAT };
}

export function ringsBox(rings: Ring[]): Box {
  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
  for (const r of rings) for (const [lng, lat] of r) {
    if (lng < minLng) minLng = lng; if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
  }
  return { minLng, minLat, maxLng, maxLat };
}

const touchesRings = (b: Box, rings: Ring[]) =>
  rasterize({ rings }, b, 48, 48).some((v) => v === 1)
  || rings.some((r) => r.some(([lng, lat]) => lng >= b.minLng && lng <= b.maxLng && lat >= b.minLat && lat <= b.maxLat));

export type PlanResult =
  | { ok: true; parts: RiskPartPlan[]; cellDegLng: number; cellDegLat: number; cols: number; rows: number }
  | { ok: false; error: string; partsNeeded?: number };

/** Parts covering the box (and, for a protected area, touching its outline). */
export function planForest(input: { id: string; bbox: Box; rings?: Ring[] }, maxParts: number): PlanResult {
  const b = input.bbox;
  if (![b.minLng, b.minLat, b.maxLng, b.maxLat].every(Number.isFinite) || b.maxLng <= b.minLng || b.maxLat <= b.minLat) {
    return { ok: false, error: 'The area has no size' };
  }
  const { cellDegLng, cellDegLat } = cellDegrees((b.minLat + b.maxLat) / 2);
  const cols = Math.max(1, Math.ceil((b.maxLng - b.minLng) / cellDegLng - 1e-9));
  const rows = Math.max(1, Math.ceil((b.maxLat - b.minLat) / cellDegLat - 1e-9));
  const nx = Math.ceil(cols / PART_CELLS), ny = Math.ceil(rows / PART_CELLS);
  if (!input.rings && nx * ny > maxParts) return { ok: false, error: `This area needs ${nx * ny} parts of 10 × 10 km; the limit is ${maxParts}. Draw a smaller box.`, partsNeeded: nx * ny };
  if (nx * ny > maxParts * 8) return { ok: false, error: `This area is too big (${nx * ny} parts of 10 × 10 km; the limit is ${maxParts}).`, partsNeeded: nx * ny };
  // Even split: a 20 km box is two parts of 10 km, never 10 km + a sliver
  const starts = (total: number, k: number) => Array.from({ length: k + 1 }, (_, i) => Math.round((i * total) / k));
  const xs = starts(cols, nx), ys = starts(rows, ny);
  const parts: RiskPartPlan[] = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const col0 = xs[i], row0 = ys[j];
      const width = xs[i + 1] - col0, height = ys[j + 1] - row0;
      const minLng = b.minLng + col0 * cellDegLng, maxLat = b.maxLat - row0 * cellDegLat;
      const bbox: Box = { minLng, maxLng: minLng + width * cellDegLng, maxLat, minLat: maxLat - height * cellDegLat };
      if (input.rings && !touchesRings(bbox, input.rings)) continue;
      parts.push({ id: `${input.id}_p${j}_${i}`, bbox, width, height });
    }
  }
  if (!parts.length) return { ok: false, error: 'The outline has no area' };
  if (parts.length > maxParts) {
    return { ok: false, error: `This area needs ${parts.length} parts of 10 × 10 km; the limit is ${maxParts}. Draw a box around the part you patrol instead.`, partsNeeded: parts.length };
  }
  return { ok: true, parts, cellDegLng, cellDegLat, cols, rows };
}

/** The part's grid with the margin all round (what the layers are fetched for). */
export function paddedGrid(forest: Pick<RiskForest, 'cellDegLng' | 'cellDegLat'>, part: RiskPartPlan, pad = PAD_CELLS) {
  return {
    bbox: {
      minLng: part.bbox.minLng - pad * forest.cellDegLng, maxLng: part.bbox.maxLng + pad * forest.cellDegLng,
      minLat: part.bbox.minLat - pad * forest.cellDegLat, maxLat: part.bbox.maxLat + pad * forest.cellDegLat,
    },
    width: part.width + 2 * pad,
    height: part.height + 2 * pad,
    pad,
  };
}

/** 1 for each cell of the part inside the forest (all cells for a drawn box). */
export function partOutline(forest: Pick<RiskForest, 'rings'>, part: RiskPartPlan): Uint8Array {
  if (!forest.rings?.length) return new Uint8Array(part.width * part.height).fill(1);
  return rasterize({ rings: forest.rings }, part.bbox, part.width, part.height);
}

/** Centre of cell `index` of a part. */
export function cellCentre(part: RiskPartPlan, index: number): LatLng {
  const col = index % part.width, row = (index - col) / part.width;
  const dLng = (part.bbox.maxLng - part.bbox.minLng) / part.width, dLat = (part.bbox.maxLat - part.bbox.minLat) / part.height;
  return { lat: part.bbox.maxLat - (row + 0.5) * dLat, lng: part.bbox.minLng + (col + 0.5) * dLng };
}

/** Fractional (col, row) of a point in a part's grid (may be outside it). */
export function cellCoords(part: RiskPartPlan, p: LatLng): { col: number; row: number } {
  const dLng = (part.bbox.maxLng - part.bbox.minLng) / part.width, dLat = (part.bbox.maxLat - part.bbox.minLat) / part.height;
  return { col: (p.lng - part.bbox.minLng) / dLng, row: (part.bbox.maxLat - p.lat) / dLat };
}
