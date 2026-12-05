import { PNG } from 'pngjs';
import type { BBox } from '../data_fetcher/sentinel_fetcher';
import { CHANGE_CLASSES, type ChangeClass } from '../analysis/land_change';
import { KIND_LABEL, PERMITTED_KINDS, RESTRICTED_KINDS, bboxesOverlap, type Boundary } from './boundaries';

// ---------------------------------------------------------------------------
// "Is this clearing allowed?" — overlays each changed pixel on the legal
// boundaries. The verdict is a lead for an officer, not a legal finding:
// boundary data can be incomplete, so the absence of a permit on file is
// reported as "unverified", never as proof of legality.
// ---------------------------------------------------------------------------

export type LegalVerdict = 'likely_illegal' | 'permitted' | 'unverified' | 'no_loss';

/** Loss smaller than this (km²) inside a zone is not reported. 0.005 km² = 0.5 ha. */
export const LEGAL_MIN_SQKM = 0.005;
/** Clearing within this distance outside a lease counts as "beyond the lease boundary". */
export const LEASE_BUFFER_M = 300;
/** Share of loss that must fall inside permitted areas for a "permitted" verdict. */
const PERMITTED_SHARE = 0.8;

const LOSS_CLASSES: ChangeClass[] = ['vegetation_loss', 'built_up', 'bare_soil', 'burned'];
const LOSS_CODES = new Set(LOSS_CLASSES.map((c) => CHANGE_CLASSES.indexOf(c) + 1));

export interface BoundaryHit {
  id: string;
  name: string;
  kind: Boundary['kind'];
  source: Boundary['source'];
  detail?: string;
  /** Share of the tile this boundary covers. */
  coverShare: number;
  lossSqKm: number;
}

export interface LegalAssessment {
  verdict: LegalVerdict;
  headline: string;
  reasons: string[];
  lossSqKm: number;
  insidePermittedSqKm: number;
  insideRestrictedSqKm: number;
  beyondPermittedSqKm: number;
  /** Loss not covered by any known boundary. */
  unknownSqKm: number;
  boundaries: BoundaryHit[];
  /** Transparent PNG with boundary outlines (blue = permitted, magenta = restricted, grey = context). */
  overlayBase64: string | null;
  note: string;
}

/** Even-odd scanline fill of all rings onto a width×height grid over `bbox` (pixel centres). */
export function rasterize(boundary: Pick<Boundary, 'rings'>, bbox: BBox, width: number, height: number): Uint8Array {
  const mask = new Uint8Array(width * height);
  const dLng = (bbox.maxLng - bbox.minLng) / width;
  const dLat = (bbox.maxLat - bbox.minLat) / height;
  // Only edges that span the tile's latitudes matter (crossings left of the tile still count for parity)
  const edges: [number, number, number, number][] = [];
  for (const ring of boundary.rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [x1, y1] = ring[j], [x2, y2] = ring[i];
      if (Math.max(y1, y2) < bbox.minLat || Math.min(y1, y2) > bbox.maxLat || y1 === y2) continue;
      edges.push([x1, y1, x2, y2]);
    }
  }
  const xs: number[] = [];
  for (let row = 0; row < height; row++) {
    const lat = bbox.maxLat - (row + 0.5) * dLat;
    xs.length = 0;
    for (const [x1, y1, x2, y2] of edges) {
      if ((y1 > lat) !== (y2 > lat)) xs.push(x1 + ((lat - y1) / (y2 - y1)) * (x2 - x1));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      // columns whose centre lies in [xs[k], xs[k+1])
      const c0 = Math.max(0, Math.ceil((xs[k] - bbox.minLng) / dLng - 0.5));
      const c1 = Math.min(width - 1, Math.ceil((xs[k + 1] - bbox.minLng) / dLng - 0.5) - 1);
      for (let c = c0; c <= c1; c++) mask[row * width + c] = 1;
    }
  }
  return mask;
}

/** Pixels within `radius` (chessboard distance) of the mask, excluding the mask itself. */
export function ringAround(mask: Uint8Array, width: number, height: number, radius: number): Uint8Array {
  // Separable max filter: rows then columns
  const tmp = new Uint8Array(mask.length), out = new Uint8Array(mask.length);
  for (let y = 0; y < height; y++) {
    let last = -Infinity;
    const row = y * width;
    for (let x = 0; x < width; x++) { if (mask[row + x]) last = x; if (x - last <= radius) tmp[row + x] = 1; }
    last = Infinity;
    for (let x = width - 1; x >= 0; x--) { if (mask[row + x]) last = x; if (last - x <= radius) tmp[row + x] = 1; }
  }
  for (let x = 0; x < width; x++) {
    let last = -Infinity;
    for (let y = 0; y < height; y++) { if (tmp[y * width + x]) last = y; if (y - last <= radius) out[y * width + x] = 1; }
    last = Infinity;
    for (let y = height - 1; y >= 0; y--) { if (tmp[y * width + x]) last = y; if (last - y <= radius) out[y * width + x] = 1; }
  }
  for (let i = 0; i < mask.length; i++) if (mask[i]) out[i] = 0;
  return out;
}

const OUTLINE: Record<'permitted' | 'restricted' | 'context', [number, number, number]> = {
  permitted: [0x33, 0x8c, 0xed],  // blue
  restricted: [0xe2, 0x4d, 0x8b], // magenta
  context: [0xd0, 0xd0, 0xd0],    // light grey
};

const groupOf = (b: Boundary) =>
  PERMITTED_KINDS.includes(b.kind) ? 'permitted' : RESTRICTED_KINDS.includes(b.kind) ? 'restricted' : 'context';

/** Boundary outlines as a transparent PNG at `size`×`size` (drawn above the satellite image). */
export function renderBoundaryOverlay(boundaries: Boundary[], bbox: BBox, size = 256): string | null {
  if (!boundaries.length) return null;
  const png = new PNG({ width: size, height: size });
  // Draw context first so restricted/permitted outlines win where they coincide
  const order = [...boundaries].sort((a, b) => ['context', 'restricted', 'permitted'].indexOf(groupOf(a)) - ['context', 'restricted', 'permitted'].indexOf(groupOf(b)));
  for (const b of order) {
    const m = rasterize(b, bbox, size, size);
    const [r, g, bl] = OUTLINE[groupOf(b)];
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!m[i]) continue;
      const edge = x === 0 || y === 0 || x === size - 1 || y === size - 1
        || !m[i - 1] || !m[i + 1] || !m[i - size] || !m[i + size]
        || (x > 1 && !m[i - 2]) || (x < size - 2 && !m[i + 2]) || (y > 1 && !m[i - 2 * size]) || (y < size - 2 && !m[i + 2 * size]);
      const onTileBorder = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      if (edge && !onTileBorder) {
        png.data[i * 4] = r; png.data[i * 4 + 1] = g; png.data[i * 4 + 2] = bl; png.data[i * 4 + 3] = 255;
      }
    }
  }
  return PNG.sync.write(png).toString('base64');
}

const ha = (sqkm: number) => `${(sqkm * 100).toFixed(1)} ha`;

export function assessLegality(input: {
  /** Per-pixel change codes (0 = none, k = CHANGE_CLASSES[k-1]). */
  labels: Uint8Array;
  width: number;
  height: number;
  bbox: BBox;
  pixelAreaSqKm: number;
  boundaries: Boundary[];
  /** ISRO LULC records this place as forest. */
  recordedForest?: boolean;
  /** Mining or industrial expansion was inferred (affects the "beyond lease" wording). */
  extractive?: boolean;
}): LegalAssessment {
  const { labels, width, height, bbox, pixelAreaSqKm } = input;
  const n = width * height;
  const relevant = input.boundaries.filter((b) => bboxesOverlap(b.bbox, bbox));
  const masks = relevant.map((b) => rasterize(b, bbox, width, height));

  const permitted = new Uint8Array(n), restricted = new Uint8Array(n);
  relevant.forEach((b, k) => {
    const target = groupOf(b) === 'permitted' ? permitted : groupOf(b) === 'restricted' ? restricted : null;
    if (target) for (let i = 0; i < n; i++) if (masks[k][i]) target[i] = 1;
  });
  const bufferPx = Math.max(1, Math.round(LEASE_BUFFER_M / ((((bbox.maxLat - bbox.minLat) * 111000) / height))));
  const nearPermitted = ringAround(permitted, width, height, bufferPx);

  let loss = 0, inPermitted = 0, inRestricted = 0, beyond = 0, unknown = 0;
  const perBoundary = new Array(relevant.length).fill(0);
  for (let i = 0; i < n; i++) {
    if (!LOSS_CODES.has(labels[i])) continue;
    loss++;
    masks.forEach((m, k) => { if (m[i]) perBoundary[k]++; });
    // An approved diversion inside a reserved forest is legal: permitted wins.
    if (permitted[i]) inPermitted++;
    else if (restricted[i]) inRestricted++;
    else if (nearPermitted[i]) beyond++;
    else unknown++;
  }
  const km = (px: number) => px * pixelAreaSqKm;
  const hits: BoundaryHit[] = relevant.map((b, k) => ({
    id: b.id, name: b.name, kind: b.kind, source: b.source, ...(b.detail ? { detail: b.detail } : {}),
    coverShare: masks[k].reduce((s, v) => s + v, 0) / n,
    lossSqKm: km(perBoundary[k]),
  })).filter((h) => h.coverShare > 0);

  const lossSqKm = km(loss), permittedSqKm = km(inPermitted), restrictedSqKm = km(inRestricted);
  const beyondSqKm = km(beyond), unknownSqKm = km(unknown);
  const reasons: string[] = [];
  const named = (kinds: Boundary['kind'][]) => hits.filter((h) => kinds.includes(h.kind) && h.lossSqKm >= LEGAL_MIN_SQKM)
    .map((h) => `${h.name} (${KIND_LABEL[h.kind]})`);

  let verdict: LegalVerdict;
  let headline: string;
  if (lossSqKm < LEGAL_MIN_SQKM) {
    verdict = 'no_loss';
    headline = 'No significant clearing to check';
  } else if (restrictedSqKm >= LEGAL_MIN_SQKM) {
    verdict = 'likely_illegal';
    const where = named(RESTRICTED_KINDS).join(', ') || 'a restricted zone';
    headline = `${ha(restrictedSqKm)} cleared inside ${where} with no approved diversion on file`;
  } else if (beyondSqKm >= LEGAL_MIN_SQKM) {
    verdict = 'likely_illegal';
    const leases = hits.filter((h) => PERMITTED_KINDS.includes(h.kind)).map((h) => h.name).join(', ');
    headline = `${ha(beyondSqKm)} ${input.extractive ? 'of mining/industrial clearing ' : 'cleared '}within ${LEASE_BUFFER_M} m outside the boundary of ${leases}`;
  } else if (permittedSqKm >= PERMITTED_SHARE * lossSqKm) {
    verdict = 'permitted';
    headline = `${ha(permittedSqKm)} of ${ha(lossSqKm)} cleared lies inside ${named(PERMITTED_KINDS).join(', ') || 'a permitted area'}`;
  } else {
    verdict = 'unverified';
    headline = `${ha(unknownSqKm)} cleared outside any boundary on file — permission unknown`;
  }

  if (permittedSqKm >= LEGAL_MIN_SQKM && verdict !== 'permitted') reasons.push(`${ha(permittedSqKm)} lies inside permitted areas (${named(PERMITTED_KINDS).join(', ')})`);
  if (unknownSqKm >= LEGAL_MIN_SQKM && verdict !== 'unverified') reasons.push(`${ha(unknownSqKm)} lies outside every boundary on file`);
  if (input.recordedForest && (verdict === 'unverified' || verdict === 'likely_illegal')) {
    reasons.push('ISRO LULC records this land as forest — any non-forest use needs Forest (Conservation) Act approval; check PARIVESH for a diversion');
  }
  const context = hits.filter((h) => h.kind === 'context');
  if (context.length) reasons.push(`Also inside ${context.map((h) => `${h.name}${h.detail ? ` (${h.detail})` : ''}`).join(', ')}`);
  if (!hits.some((h) => PERMITTED_KINDS.includes(h.kind)) && lossSqKm >= LEGAL_MIN_SQKM) {
    reasons.push('No mining lease or approved diversion is on file for this tile — upload one under Boundaries to check permits');
  }

  return {
    verdict, headline, reasons,
    lossSqKm, insidePermittedSqKm: permittedSqKm, insideRestrictedSqKm: restrictedSqKm,
    beyondPermittedSqKm: beyondSqKm, unknownSqKm,
    boundaries: hits,
    overlayBase64: renderBoundaryOverlay(relevant, bbox),
    note: 'Lead for verification, not a legal finding. Boundaries are only as complete as the data on file.',
  };
}
