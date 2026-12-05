import jpeg from 'jpeg-js';
import type { PixelBands } from '../analysis/land_change';
import type { BandStack, NdviPoint } from '../data_fetcher/sentinel_fetcher';
import type { Backscatter } from '../data_fetcher/sentinel1_fetcher';
import type { LandcoverReference } from '../sources/landcover';
import { COVER, GRID, CELLS, rng, valueNoise, type Cover, type World } from './model';

// ---------------------------------------------------------------------------
// Synthetic satellite data from the simulated forest.
//
// The simulator never changes a detection threshold. It produces data the way
// a satellite would see the forest, and the REAL pipeline (spectral change
// rules, radar rules, legal check, priority, alerts) judges it. Reflectances
// below are typical Sentinel-2 L2A surface reflectances (0–0.5) for each cover
// type; tests pin that every kind of damage lands in its intended class.
// ---------------------------------------------------------------------------

/** Clean reflectance per cover type (B02 blue, B03 green, B04 red, B08 NIR, B11/B12 SWIR). */
export const REFLECTANCE: Record<Cover, PixelBands> = {
  [COVER.FOREST]:    { b02: 0.025, b03: 0.05, b04: 0.03, b08: 0.33, b11: 0.15, b12: 0.07 },
  [COVER.FELLED]:    { b02: 0.06,  b03: 0.08, b04: 0.09, b08: 0.19, b11: 0.25, b12: 0.12 },
  [COVER.BARE]:      { b02: 0.12,  b03: 0.16, b04: 0.20, b08: 0.25, b11: 0.33, b12: 0.28 },
  [COVER.PIT_WATER]: { b02: 0.06,  b03: 0.07, b04: 0.05, b08: 0.02, b11: 0.01, b12: 0.008 },
  [COVER.BURNED]:    { b02: 0.04,  b03: 0.05, b04: 0.06, b08: 0.10, b11: 0.18, b12: 0.15 },
  [COVER.ROAD]:      { b02: 0.15,  b03: 0.16, b04: 0.17, b08: 0.22, b11: 0.28, b12: 0.24 },
  [COVER.GRASS]:     { b02: 0.07,  b03: 0.09, b04: 0.12, b08: 0.18, b11: 0.27, b12: 0.19 }, // dry glade
};

/** Green understory seen through gaps in the crown (thinner canopy → more of it). */
const UNDERSTORY: PixelBands = { b02: 0.035, b03: 0.06, b04: 0.05, b08: 0.26, b11: 0.2, b12: 0.1 };
const CLOUD: PixelBands = { b02: 0.38, b03: 0.38, b04: 0.38, b08: 0.4, b11: 0.3, b12: 0.25 };
const BANDS = ['b02', 'b03', 'b04', 'b08', 'b11', 'b12'] as const;
/** Per-pixel, per-band multiplicative noise (sensor + texture). */
const NOISE = 0.03;
/** 3×3 point-spread blur: centre, edge and corner weights (sum = 1). Mixes pixels at patch edges. */
const BLUR = { c: 0.7, e: 0.06, d: 0.015 };

const lerp = (a: PixelBands, b: PixelBands, t: number): PixelBands => ({
  b02: a.b02 + (b.b02 - a.b02) * t, b03: a.b03 + (b.b03 - a.b03) * t, b04: a.b04 + (b.b04 - a.b04) * t,
  b08: a.b08 + (b.b08 - a.b08) * t, b11: a.b11 + (b.b11 - a.b11) * t, b12: a.b12 + (b.b12 - a.b12) * t,
});

/** Reflectance of one cell before blur/noise: forest mixes crown and understory by canopy density. */
export function cellReflectance(cover: Cover, canopy: number): PixelBands {
  if (cover === COVER.FOREST) return lerp(UNDERSTORY, REFLECTANCE[COVER.FOREST], 0.4 + 0.6 * (canopy / 255));
  return REFLECTANCE[cover];
}

export interface SynthOptions {
  /** Scene seed: different passes get different noise. */
  seed: string;
  /** Share of the tile under cloud (0–1); cloudy pixels are bright and masked invalid. */
  cloudFraction?: number;
}

/** Cloud mask (1 = cloud) covering `fraction` of the tile, in natural-looking blobs. */
export function cloudMask(seed: string, fraction: number): Uint8Array {
  const mask = new Uint8Array(CELLS);
  if (fraction <= 0) return mask;
  const a = valueNoise(`${seed}:cloud1`, 4), b = valueNoise(`${seed}:cloud2`, 12);
  const field = a.map((v, i) => 0.7 * v + 0.3 * b[i]);
  const cut = [...field].sort((x, y) => x - y)[Math.min(CELLS - 1, Math.floor((1 - fraction) * CELLS))];
  for (let i = 0; i < CELLS; i++) if (field[i] >= cut) mask[i] = 1;
  return mask;
}

/** Sentinel-2-like band stack (128 × 128, reflectance 0–0.5) for the forest as it is. */
export function synthBands(world: World, opts: SynthOptions): BandStack {
  const clean: Record<(typeof BANDS)[number], Float32Array> = Object.fromEntries(BANDS.map((b) => [b, new Float32Array(CELLS)])) as any;
  for (let i = 0; i < CELLS; i++) {
    const p = cellReflectance(world.cover[i] as Cover, world.canopy[i]);
    for (const b of BANDS) clean[b][i] = p[b];
  }
  const clouds = cloudMask(opts.seed, opts.cloudFraction ?? 0);
  const r = rng(`${opts.seed}:noise`);
  const out: BandStack = {
    width: GRID, height: GRID,
    b02: new Float32Array(CELLS), b03: new Float32Array(CELLS), b04: new Float32Array(CELLS),
    b08: new Float32Array(CELLS), b11: new Float32Array(CELLS), b12: new Float32Array(CELLS),
    valid: new Uint8Array(CELLS),
  };
  for (let row = 0; row < GRID; row++) {
    for (let col = 0; col < GRID; col++) {
      const i = row * GRID + col;
      const cloud = clouds[i] === 1;
      out.valid[i] = cloud ? 0 : 1;
      for (const b of BANDS) {
        let v: number;
        if (cloud) v = CLOUD[b];
        else {
          // Light blur (edges clamp to the tile)
          let sum = 0;
          for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
            const rr = Math.min(GRID - 1, Math.max(0, row + dy)), cc = Math.min(GRID - 1, Math.max(0, col + dx));
            const w = dx === 0 && dy === 0 ? BLUR.c : dx === 0 || dy === 0 ? BLUR.e : BLUR.d;
            sum += w * clean[b][rr * GRID + cc];
          }
          v = sum;
        }
        const noise = 1 + NOISE * Math.sqrt(3) * (r() * 2 - 1); // uniform, σ = NOISE
        out[b][i] = Math.max(0, Math.min(0.5, v * noise));
      }
    }
  }
  return out;
}

/** True-colour JPEG (base64) of a band stack, upsampled to `size` px — "what the satellite saw". */
export function synthTrueColor(bands: BandStack, size = 512, quality = 85): string {
  const rgba = Buffer.alloc(size * size * 4);
  const tone = (v: number) => Math.round(255 * Math.min(1, Math.pow(Math.max(0, v) / 0.25, 0.8)));
  const at = (arr: Float32Array, x: number, y: number) => {
    // bilinear sample in source pixel coordinates
    const fx = Math.min(bands.width - 1.001, Math.max(0, x)), fy = Math.min(bands.height - 1.001, Math.max(0, y));
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    const w = bands.width;
    return (arr[y0 * w + x0] * (1 - tx) + arr[y0 * w + x0 + 1] * tx) * (1 - ty)
      + (arr[(y0 + 1) * w + x0] * (1 - tx) + arr[(y0 + 1) * w + x0 + 1] * tx) * ty;
  };
  const scale = bands.width / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const sx = (x + 0.5) * scale - 0.5, sy = (y + 0.5) * scale - 0.5;
      const o = (y * size + x) * 4;
      const valid = bands.valid[Math.min(bands.height - 1, Math.floor((y * bands.height) / size)) * bands.width + Math.min(bands.width - 1, Math.floor((x * bands.width) / size))];
      if (!valid) { rgba[o] = rgba[o + 1] = rgba[o + 2] = 236; rgba[o + 3] = 255; continue; }
      rgba[o] = tone(at(bands.b04, sx, sy));
      rgba[o + 1] = tone(at(bands.b03, sx, sy));
      rgba[o + 2] = tone(at(bands.b02, sx, sy));
      rgba[o + 3] = 255;
    }
  }
  return Buffer.from(jpeg.encode({ data: rgba, width: size, height: size }, quality).data).toString('base64');
}

// ── Sentinel-1 radar ─────────────────────────────────────────────────────────

/** Typical C-band backscatter (dB): VH cross-pol is the canopy signal. */
export const BACKSCATTER_DB: Record<Cover, { vh: number; vv: number }> = {
  [COVER.FOREST]:    { vh: -12, vv: -7 },
  [COVER.FELLED]:    { vh: -18, vv: -11 },
  [COVER.BARE]:      { vh: -20, vv: -12 },
  [COVER.PIT_WATER]: { vh: -26, vv: -20 },
  [COVER.BURNED]:    { vh: -19, vv: -12 },
  [COVER.ROAD]:      { vh: -20, vv: -13 },
  [COVER.GRASS]:     { vh: -18, vv: -11 },
};
/** Equivalent number of looks of an RTC pixel (speckle strength). */
const LOOKS = 4;
const fromDb = (db: number) => Math.pow(10, db / 10);

/** Sentinel-1-like VH/VV (linear gamma-nought) at `size` px (default 64 = 20 m pixels), with speckle. */
export function synthBackscatter(world: World, opts: { seed: string; size?: number }): Backscatter {
  const size = opts.size ?? 64;
  const n = size * size;
  const r = rng(`${opts.seed}:speckle`);
  const speckle = () => { let s = 0; for (let k = 0; k < LOOKS; k++) s += -Math.log(1 - r()); return s / LOOKS; };
  const vh = new Float32Array(n), vv = new Float32Array(n);
  const f = GRID / size;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sumVh = 0, sumVv = 0, k = 0;
      for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) {
        const i = Math.floor(y * f + dy) * GRID + Math.floor(x * f + dx);
        const cover = world.cover[i] as Cover;
        // Denser crowns scatter a little more (±1 dB)
        const canopyDb = cover === COVER.FOREST ? (world.canopy[i] / 255 - 0.85) * 3 : 0;
        sumVh += fromDb(BACKSCATTER_DB[cover].vh + canopyDb);
        sumVv += fromDb(BACKSCATTER_DB[cover].vv + canopyDb * 0.5);
        k++;
      }
      vh[y * size + x] = (sumVh / k) * speckle();
      vv[y * size + x] = (sumVv / k) * speckle();
    }
  }
  return { width: size, height: size, vh, vv, valid: new Uint8Array(n).fill(1) };
}

// ── other inputs ─────────────────────────────────────────────────────────────

/** 13 monthly NDVI points ending at `endDate`'s month — an evergreen canopy with a small seasonal wiggle. */
export function synthNdviSeries(world: World, endDate: string, seed: string): NdviPoint[] {
  const bands = synthBands(world, { seed: `${seed}:ndvi` });
  let sum = 0;
  for (let i = 0; i < CELLS; i++) sum += (bands.b08[i] - bands.b04[i]) / (bands.b08[i] + bands.b04[i] || 1);
  const mean = sum / CELLS;
  const r = rng(`${seed}:ndvi-months`);
  const [y, m] = endDate.split('-').map(Number);
  const points: NdviPoint[] = [];
  for (let k = 12; k >= 0; k--) {
    const d = new Date(Date.UTC(y, m - 1 - k, 15));
    const month = d.toISOString().slice(0, 7);
    const wiggle = 0.03 * Math.sin(((d.getUTCMonth() + 1) / 12) * 2 * Math.PI) + (r() - 0.5) * 0.02;
    points.push({ month, date: `${month}-15`, sceneId: `sim-ndvi-${month}`, ndvi: Math.min(0.95, mean + wiggle), validShare: 1 });
  }
  return points;
}

/** Land-cover reference for the simulated tile: all natural forest, nothing excluded as cropland. */
export function synthLandcover(world0: World, size = GRID): LandcoverReference {
  const n = size * size;
  let forest = 0;
  for (let i = 0; i < CELLS; i++) if (world0.cover[i] === COVER.FOREST) forest++;
  return {
    sources: ['Simulation: synthetic land cover (forest, no cropland)'],
    width: size, height: size,
    exclude: new Uint8Array(n),
    forestShare: forest / CELLS,
    agriUrbanShare: 0,
  };
}
