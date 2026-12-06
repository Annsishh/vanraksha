import { RISK_RULES } from './rules';
import { d8Accumulation, fillDepressions, hornSlopeDeg, windowMean } from './grid';

// ---------------------------------------------------------------------------
// Terrain layers from the 30 m elevation model (Copernicus DEM GLO-30):
//   · low ground: valleys and gullies (lower than the ground around them) and
//     flat pockets with steep ground around them: blueprint rule 1
//   · streams: where enough ground drains through a cell for water to run,
//     traced downhill. Sentinel-2 can't see streams under thick forest, so
//     these count as water for rule 2 alongside the open water it does see.
// The DEM is a surface model: in thick forest part of the tree height is in
// it, so a large clearing can look like a dip. Said in the UI.
// ---------------------------------------------------------------------------

export const LOW_NONE = 0;
export const LOW_VALLEY = 1;
export const LOW_POCKET = 2;

/** 1 = valley or gully, 2 = flat pocket, 0 = neither (or no elevation data). */
export function lowGround(z: Float32Array, valid: Uint8Array, w: number, h: number, cellM: number = RISK_RULES.cellM): Uint8Array {
  const rule = RISK_RULES.lowGround;
  const smooth = windowMean(z, valid, w, h, 1); // damps the DEM's 1–2 m noise
  const r = Math.max(1, Math.round(rule.windowM / cellM));
  const around = windowMean(smooth, valid, w, h, r);
  const slope = hornSlopeDeg(smooth, valid, w, h, cellM);
  const ringSlope = windowMean(slope, valid, w, h, r);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) {
    if (!valid[i]) continue;
    const tpi = smooth[i] - around[i];
    if (tpi <= rule.valleyTpiM) out[i] = LOW_VALLEY;
    else if (slope[i] <= rule.pocketMaxSlopeDeg && ringSlope[i] >= rule.pocketRingMinSlopeDeg) out[i] = LOW_POCKET;
  }
  return out;
}

/** 1 where at least `catchmentKm2` of ground drains through the cell (a stream, often seasonal). */
export function terrainStreams(
  z: Float32Array, valid: Uint8Array, w: number, h: number,
  cellM: number = RISK_RULES.cellM, catchmentKm2: number = RISK_RULES.water.streamCatchmentKm2,
): Uint8Array {
  const filled = fillDepressions(z, valid, w, h);
  const acc = d8Accumulation(filled, valid, w, h);
  const cellsNeeded = (catchmentKm2 * 1e6) / (cellM * cellM);
  const out = new Uint8Array(w * h);
  for (let i = 0; i < out.length; i++) if (valid[i] && acc[i] >= cellsNeeded) out[i] = 1;
  return out;
}
