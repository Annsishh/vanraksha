import { PNG } from 'pngjs';
import type { BandStack } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Year-over-year land-change classification from Sentinel-2 bands.
//
// The YOLO model only answers "is this deforestation?". These spectral rules
// say what the forest turned into, which is what separates logging from
// mining, construction/industry, fire and flooding. They are transparent
// thresholds on standard indices (NDVI, NBR, MNDWI, NDBI, BSI), not a trained
// model, so every pixel's label can be explained.
// ---------------------------------------------------------------------------

export type ChangeClass =
  | 'vegetation_loss'   // canopy gone or thinned, ground still partly green (logging, clearing to crops/grass)
  | 'bare_soil'         // forest → exposed soil/rock (excavation, mining, cleared land)
  | 'built_up'          // forest → flat bright surfaces (roofs, concrete, industrial sites, roads)
  | 'burned'            // forest → dark char with a large NBR drop (fire scar)
  | 'water'             // land → water (flooding, new reservoir, mine pit lake)
  | 'regrowth';         // bare/sparse → green

/** Fixed display order — adjacent colours validated for colour-vision deficiency on a dark surface. */
export const CHANGE_CLASSES: ChangeClass[] = ['vegetation_loss', 'built_up', 'bare_soil', 'water', 'burned', 'regrowth'];

/** RGB per class for the change-map overlay (same hexes the UI legend uses). */
export const CHANGE_COLORS: Record<ChangeClass, [number, number, number]> = {
  vegetation_loss: [0xd2, 0x8e, 0x05], // #d28e05 yellow
  built_up: [0x98, 0x87, 0xef],        // #9887ef violet
  bare_soil: [0xe7, 0x66, 0x24],       // #e76624 orange
  water: [0x33, 0x8c, 0xed],           // #338ced blue
  burned: [0xe2, 0x4d, 0x8b],          // #e24d8b magenta
  regrowth: [0x0a, 0xac, 0x23],        // #0aac23 green
};

export const THRESHOLDS = {
  /** NDVI at or above this counts as vegetated/forest before the change. */
  vegetatedNdvi: 0.45,
  /** Minimum NDVI drop for a pixel to count as lost vegetation. */
  ndviDrop: 0.2,
  /** After-NDVI below this means essentially no vegetation left. */
  nonVegetatedNdvi: 0.25,
  /** MNDWI above this is open water. */
  water: 0.1,
  /** dNBR above this is a moderate-or-worse burn (USGS severity scale). */
  burnDnbr: 0.27,
  /** After-NBR below this is consistent with char (green vegetation sits well above it). */
  burnedNbr: 0.1,
  /** Mean visible reflectance below this is dark (char); above `brightSurface` is bright. */
  darkSurface: 0.07,
  brightSurface: 0.12,
  /** Blue/red ratio above this is a spectrally flat surface (concrete, metal) rather than soil. */
  flatSpectrum: 0.75,
  /** Sparse-before NDVI and gain needed to call regrowth. */
  sparseNdvi: 0.3,
  regrowthGain: 0.2,
};

const ratio = (a: number, b: number) => (a + b === 0 ? 0 : (a - b) / (a + b));

export interface PixelBands { b02: number; b03: number; b04: number; b08: number; b11: number; b12: number; }

export const indices = (p: PixelBands) => ({
  ndvi: ratio(p.b08, p.b04),
  nbr: ratio(p.b08, p.b12),
  mndwi: ratio(p.b03, p.b11),
  ndbi: ratio(p.b11, p.b08),
  bsi: ratio(p.b11 + p.b04, p.b08 + p.b02),
  brightness: (p.b02 + p.b03 + p.b04) / 3,
});

/** Classifies one pixel's change between two dates, or null for no meaningful change. */
export function classifyPixel(before: PixelBands, after: PixelBands, t = THRESHOLDS): ChangeClass | null {
  const b = indices(before);
  const a = indices(after);

  if (a.mndwi > t.water && b.mndwi <= t.water) return 'water';

  if (b.ndvi >= t.vegetatedNdvi) {
    const lost = b.ndvi - a.ndvi >= t.ndviDrop && a.ndvi < t.vegetatedNdvi;
    if (!lost) return null;
    // Char keeps some NDVI (~0.3), so test for a burn before partial loss.
    // Burned ground is dark with a low NBR; bright soil also has a big NBR drop.
    if (b.nbr - a.nbr > t.burnDnbr && a.nbr < t.burnedNbr && a.brightness < t.darkSurface) return 'burned';
    if (a.ndvi >= t.nonVegetatedNdvi) return 'vegetation_loss';
    const flat = after.b04 > 0 && after.b02 / after.b04 > t.flatSpectrum;
    if (flat && a.brightness > t.brightSurface && a.ndbi > 0) return 'built_up';
    return 'bare_soil';
  }

  if (b.ndvi < t.sparseNdvi && a.ndvi - b.ndvi >= t.regrowthGain) return 'regrowth';
  return null;
}

export interface ClassArea { pixels: number; area_sqkm: number; share: number; }

export interface LandChangeResult {
  beforeDate: string | null;
  afterDate: string | null;
  /** Share of the crop clear in both images. */
  validShare: number;
  pixelAreaSqKm: number;
  classes: Record<ChangeClass, ClassArea>;
  /** Forest share (NDVI ≥ vegetatedNdvi) before and after, over valid pixels. */
  forestShareBefore: number;
  forestShareAfter: number;
  /** Median NDVI change over pixels that were forest before (≈0 when only some patches changed). */
  ndviShift?: number;
  /** PNG (RGBA, transparent where unchanged), base64 — overlay for the after image. */
  changeMapBase64: string;
  method: string;
  /** Changed pixels removed by accuracy filters (cropland reference, deciduous leaf-off), km² by reason. */
  excluded?: { reason: string; sqKm: number }[];
}

const pixelAt = (s: BandStack, i: number): PixelBands => ({
  b02: s.b02[i], b03: s.b03[i], b04: s.b04[i], b08: s.b08[i], b11: s.b11[i], b12: s.b12[i],
});

export interface ChangeOptions {
  /**
   * Keep a changed pixel only if at least this many of its 8 neighbours changed
   * too. 0 keeps everything; 2 removes speckle (used for pass-to-pass change,
   * where single pixels are mostly haze edges or mis-registration).
   */
  minNeighbours?: number;
}

/** Per-pixel labels as a compact array: 0 = no change, k = CHANGE_CLASSES[k - 1]. */
export interface LandChangeDetailed { result: LandChangeResult; labels: Uint8Array; width: number; height: number; }

const median = (v: number[]) => {
  if (!v.length) return 0;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
};

/** Runs classifyPixel over a crop pair; also returns the per-pixel labels (for legal overlays). */
export function analyzeLandChangeDetailed(
  before: BandStack,
  after: BandStack,
  extentKm: { width: number; height: number },
  dates: { before: string | null; after: string | null } = { before: null, after: null },
  opts: ChangeOptions = {}
): LandChangeDetailed {
  if (before.width !== after.width || before.height !== after.height) {
    throw new Error('Before/after band stacks must be the same size');
  }
  const { width, height } = before;
  const total = width * height;
  const pixelAreaSqKm = (extentKm.width / width) * (extentKm.height / height);
  const raw = new Uint8Array(total);
  const shifts: number[] = [];
  let valid = 0, forestBefore = 0, forestAfter = 0;

  for (let i = 0; i < total; i++) {
    if (!before.valid[i] || !after.valid[i]) continue;
    valid++;
    const pb = pixelAt(before, i);
    const pa = pixelAt(after, i);
    const nb = indices(pb).ndvi, na = indices(pa).ndvi;
    if (nb >= THRESHOLDS.vegetatedNdvi) { forestBefore++; shifts.push(na - nb); }
    if (na >= THRESHOLDS.vegetatedNdvi) forestAfter++;
    const cls = classifyPixel(pb, pa);
    if (cls) raw[i] = CHANGE_CLASSES.indexOf(cls) + 1;
  }

  // Speckle filter: drop changed pixels without enough changed neighbours
  const minN = opts.minNeighbours ?? 0;
  const labels = minN > 0 ? new Uint8Array(total) : raw;
  if (minN > 0) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (!raw[i]) continue;
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = x + dx, yy = y + dy;
          if (xx >= 0 && yy >= 0 && xx < width && yy < height && raw[yy * width + xx]) n++;
        }
        if (n >= minN) labels[i] = raw[i];
      }
    }
  }

  const counts = new Array(CHANGE_CLASSES.length + 1).fill(0);
  for (let i = 0; i < total; i++) counts[labels[i]]++;
  const classes = Object.fromEntries(CHANGE_CLASSES.map((c, k) => [c, {
    pixels: counts[k + 1],
    area_sqkm: counts[k + 1] * pixelAreaSqKm,
    share: valid ? counts[k + 1] / valid : 0,
  }])) as Record<ChangeClass, ClassArea>;

  const result: LandChangeResult = {
    beforeDate: dates.before,
    afterDate: dates.after,
    validShare: total ? valid / total : 0,
    pixelAreaSqKm,
    classes,
    forestShareBefore: valid ? forestBefore / valid : 0,
    forestShareAfter: valid ? forestAfter / valid : 0,
    ndviShift: median(shifts),
    changeMapBase64: renderChangeMap(Array.from(labels, (k) => (k ? CHANGE_CLASSES[k - 1] : null)), width, height),
    method: 'Sentinel-2 spectral change rules (NDVI, NBR, MNDWI, NDBI, BSI) — indicative',
  };
  return { result, labels, width, height };
}

/**
 * Drops changed pixels for which `drop(i, cls)` is true and recomputes the
 * class areas and change map. Used by the accuracy filters: an independent
 * land-cover map (cropland harvest is not deforestation) and the seasonal
 * check (deciduous leaf-off is not logging). The dropped area is recorded
 * under `excluded` so the report can say what was filtered and why.
 */
export function excludeChanges(d: LandChangeDetailed, drop: (i: number, cls: ChangeClass) => boolean, reason: string): LandChangeDetailed {
  const { width, height } = d;
  const labels = new Uint8Array(d.labels);
  let removed = 0;
  for (let i = 0; i < labels.length; i++) {
    if (labels[i] && drop(i, CHANGE_CLASSES[labels[i] - 1])) { labels[i] = 0; removed++; }
  }
  if (!removed) return d;
  const r = d.result;
  const validPixels = Math.round(r.validShare * width * height);
  const counts = new Array(CHANGE_CLASSES.length + 1).fill(0);
  for (let i = 0; i < labels.length; i++) counts[labels[i]]++;
  const classes = Object.fromEntries(CHANGE_CLASSES.map((c, k) => [c, {
    pixels: counts[k + 1],
    area_sqkm: counts[k + 1] * r.pixelAreaSqKm,
    share: validPixels ? counts[k + 1] / validPixels : 0,
  }])) as Record<ChangeClass, ClassArea>;
  return {
    width, height, labels,
    result: {
      ...r,
      classes,
      changeMapBase64: renderChangeMap(Array.from(labels, (k) => (k ? CHANGE_CLASSES[k - 1] : null)), width, height),
      excluded: [...(r.excluded ?? []), { reason, sqKm: removed * r.pixelAreaSqKm }],
    },
  };
}

/** Runs classifyPixel over a crop pair and summarises areas per class. */
export function analyzeLandChange(
  before: BandStack,
  after: BandStack,
  extentKm: { width: number; height: number },
  dates: { before: string | null; after: string | null } = { before: null, after: null },
  opts: ChangeOptions = {}
): LandChangeResult {
  return analyzeLandChangeDetailed(before, after, extentKm, dates, opts).result;
}

/**
 * Median NDVI change over forest pixels beyond which the whole tile shifted —
 * haze, smoke or a sensor/illumination difference — rather than trees falling.
 */
export const SCENE_SHIFT_LIMIT = 0.1;

/** True when a pair of images can't be trusted for pixel-level loss (tile-wide NDVI shift). */
export const sceneShifted = (lc: LandChangeResult) => Math.abs(lc.ndviShift ?? 0) > SCENE_SHIFT_LIMIT;

/** Colour-coded transparent PNG of the per-pixel change labels. */
export function renderChangeMap(labels: (ChangeClass | null)[], width: number, height: number): string {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const cls = labels[i];
    const [r, g, b] = cls ? CHANGE_COLORS[cls] : [0, 0, 0];
    png.data[i * 4] = r;
    png.data[i * 4 + 1] = g;
    png.data[i * 4 + 2] = b;
    png.data[i * 4 + 3] = cls ? 170 : 0;
  }
  return PNG.sync.write(png).toString('base64');
}
