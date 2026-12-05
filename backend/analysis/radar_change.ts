import { PNG } from 'pngjs';
import type { Backscatter, RadarStack } from '../data_fetcher/sentinel1_fetcher';
import { isoDate } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Forest-loss signal from Sentinel-1 radar.
//
// Tree canopy scatters the radar wave many times inside the crown, which gives
// a strong cross-polarised (VH) return, typically −11 to −15 dB. Felled or
// bare ground reflects it away: VH falls to −18 to −25 dB. A drop of several
// dB in VH at a pixel that was canopy-like is the standard radar loss signal
// (the idea behind the RADD alerts). Rules are thresholds, not a trained model.
// ---------------------------------------------------------------------------

export const RADAR_THRESHOLDS = {
  /** Reference VH (dB) at or above this looks like vegetation canopy. */
  canopyVhDb: -17,
  /** VH drop (dB) from the reference mean that counts as canopy loss. */
  dropDb: 3,
  /** Changed pixels need this many changed neighbours (radar speckle is single-pixel). */
  minNeighbours: 3,
};

/** Radar loss below this (km²) is speckle, not a finding. 0.01 km² = 1 ha. */
export const RADAR_MIN_SQKM = 0.01;

export interface RadarChangeResult {
  latestDate: string;
  referenceDates: string[];
  orbit: string;
  validShare: number;
  pixelAreaSqKm: number;
  /** Pixels whose VH fell ≥ dropDb below the reference while they looked like canopy. */
  lossSqKm: number;
  lossShare: number;
  canopyShare: number;
  meanVhDbReference: number | null;
  meanVhDbLatest: number | null;
  /** Grey-scale VH images (PNG base64) for display, and the loss overlay. */
  latestImageBase64: string;
  referenceImageBase64: string;
  changeMapBase64: string;
  method: string;
}

const toDb = (v: number) => 10 * Math.log10(v);

/** 3×3 mean in linear power over valid pixels — damps speckle before comparing dates. */
export function boxcar(values: Float32Array, valid: Uint8Array, width: number, height: number): Float32Array {
  const out = new Float32Array(values.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0, n = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
        const j = yy * width + xx;
        if (valid[j]) { sum += values[j]; n++; }
      }
      out[y * width + x] = n ? sum / n : 0;
    }
  }
  return out;
}

/** dB image → grey PNG, −25 dB black to −5 dB white. */
function renderDb(db: Float32Array, valid: Uint8Array, width: number, height: number): string {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    const g = valid[i] ? Math.max(0, Math.min(255, Math.round(((db[i] + 25) / 20) * 255))) : 0;
    png.data[i * 4] = g; png.data[i * 4 + 1] = g; png.data[i * 4 + 2] = g; png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png).toString('base64');
}

/** Same yellow as the optical canopy-loss class so both maps read alike. */
const LOSS_RGB = [0xd2, 0x8e, 0x05];

export function analyzeRadarChange(stack: RadarStack, extentKm: { width: number; height: number }, t = RADAR_THRESHOLDS): RadarChangeResult {
  const latest: Backscatter = stack.latest.data;
  const refs = stack.references.map((r) => r.data);
  const { width, height } = latest;
  if (refs.some((r) => r.width !== width || r.height !== height)) throw new Error('Radar images have mismatched sizes');
  const n = width * height;

  const valid = new Uint8Array(n);
  for (let i = 0; i < n; i++) valid[i] = latest.valid[i] && refs.every((r) => r.valid[i]) ? 1 : 0;

  const latestSmooth = boxcar(latest.vh, valid, width, height);
  const refMean = new Float32Array(n);
  for (const r of refs) {
    const s = boxcar(r.vh, valid, width, height);
    for (let i = 0; i < n; i++) refMean[i] += s[i] / refs.length;
  }

  const latestDb = new Float32Array(n), refDb = new Float32Array(n);
  const raw = new Uint8Array(n);
  let validCount = 0, canopy = 0, sumRef = 0, sumLatest = 0;
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    validCount++;
    latestDb[i] = toDb(latestSmooth[i]);
    refDb[i] = toDb(refMean[i]);
    sumRef += refDb[i]; sumLatest += latestDb[i];
    if (refDb[i] >= t.canopyVhDb) {
      canopy++;
      if (refDb[i] - latestDb[i] >= t.dropDb) raw[i] = 1;
    }
  }

  const loss = new Uint8Array(n);
  let lossCount = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    if (!raw[i]) continue;
    let k = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < width && yy < height && raw[yy * width + xx]) k++;
    }
    if (k >= t.minNeighbours) { loss[i] = 1; lossCount++; }
  }

  const map = new PNG({ width, height });
  for (let i = 0; i < n; i++) {
    if (!loss[i]) continue;
    map.data[i * 4] = LOSS_RGB[0]; map.data[i * 4 + 1] = LOSS_RGB[1]; map.data[i * 4 + 2] = LOSS_RGB[2]; map.data[i * 4 + 3] = 200;
  }

  const pixelAreaSqKm = (extentKm.width / width) * (extentKm.height / height);
  const s = stack.latest.scene;
  return {
    latestDate: isoDate(s.datetime),
    referenceDates: stack.references.map((r) => isoDate(r.scene.datetime)),
    orbit: `${s.orbitState ?? 'unknown'} orbit ${s.relativeOrbit ?? '?'}`,
    validShare: n ? validCount / n : 0,
    pixelAreaSqKm,
    lossSqKm: lossCount * pixelAreaSqKm,
    lossShare: validCount ? lossCount / validCount : 0,
    canopyShare: validCount ? canopy / validCount : 0,
    meanVhDbReference: validCount ? sumRef / validCount : null,
    meanVhDbLatest: validCount ? sumLatest / validCount : null,
    latestImageBase64: renderDb(latestDb, valid, width, height),
    referenceImageBase64: renderDb(refDb, valid, width, height),
    changeMapBase64: PNG.sync.write(map).toString('base64'),
    method: `Sentinel-1 RTC VH backscatter: drop ≥ ${t.dropDb} dB vs the mean of ${refs.length} earlier same-orbit pass(es), at pixels that looked like canopy (≥ ${t.canopyVhDb} dB) — indicative`,
  };
}
