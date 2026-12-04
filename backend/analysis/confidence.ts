import type { LandChangeResult } from './land_change';
import { lostAreaSqKm, MIN_DRIVER_SQKM, RECENT_PRIORITY_SQKM, type Driver } from './drivers';
import { RADAR_MIN_SQKM } from './radar_change';

// ---------------------------------------------------------------------------
// How much to believe a scan's verdict, as a 0–100 score with every factor
// spelled out. The point is independence: Sentinel-2 spectral change,
// pass-to-pass change, Sentinel-1 radar, YOLO segmentation, NASA FIRMS and a
// repeat on the previous scan are separate instruments or separate dates.
//   confirmed  ≥ 2 independent signals agree there is loss
//   suspected  exactly 1 signal
//   none       no loss signal (the score then rates the "no change" verdict)
// ---------------------------------------------------------------------------

export type Confirmation = 'confirmed' | 'suspected' | 'none';

export interface ConfidenceFactor { label: string; points: number; }

export interface ConfidenceResult {
  score: number;
  level: 'high' | 'medium' | 'low';
  confirmation: Confirmation;
  /** Independent instruments/dates that saw loss. */
  signals: string[];
  factors: ConfidenceFactor[];
  /** What the score is about. */
  subject: 'loss' | 'no_loss';
}

export interface ConfidenceInput {
  landChange: LandChangeResult | null;
  recent: { reliable: boolean; lostSqKm: number } | null;
  radarLossSqKm: number | null;
  yoloGrowthSqKm: number | null;
  yoloCorroborated: boolean;
  fireCount: number;
  drivers: Driver[];
  /** Loss on the previous scan of this area (km²), if any. */
  previousLostSqKm: number | null;
  /** Deciduous leaf-off was detected and canopy-thinning pixels were dropped. */
  phenologyFiltered: boolean;
  /** An independent land-cover map was applied (cropland/built-up excluded). */
  referenceApplied: boolean;
  /** Share of the tile clear in the year-over-year pair. */
  validShare: number | null;
}

/**
 * Never claim certainty: this is an evidence score from rules, not a probability
 * validated against ground truth (measured precision lives on the Accuracy page).
 */
export const MAX_SCORE = 95;
const clamp = (v: number) => Math.max(0, Math.min(MAX_SCORE, Math.round(v)));

export function scoreConfidence(i: ConfidenceInput): ConfidenceResult {
  const signals: string[] = [];
  const factors: ConfidenceFactor[] = [];
  const add = (label: string, points: number) => factors.push({ label, points });

  const spectral = i.landChange ? lostAreaSqKm(i.landChange, null) : 0;
  if (spectral >= MIN_DRIVER_SQKM) signals.push('Sentinel-2 year-over-year change');
  if (i.recent?.reliable && i.recent.lostSqKm >= RECENT_PRIORITY_SQKM) signals.push('Sentinel-2 pass-to-pass change');
  if ((i.radarLossSqKm ?? 0) >= RADAR_MIN_SQKM) signals.push('Sentinel-1 radar backscatter drop');
  if ((i.yoloGrowthSqKm ?? 0) >= MIN_DRIVER_SQKM && i.yoloCorroborated) signals.push('YOLOv11 segmentation growth');
  if (i.fireCount > 0 && i.drivers.some((d) => d.type === 'fire')) signals.push('NASA FIRMS fire hotspot');
  if ((i.previousLostSqKm ?? 0) >= MIN_DRIVER_SQKM && spectral >= MIN_DRIVER_SQKM) signals.push('Seen again on the previous scan');

  const loss = signals.length > 0;
  const confirmation: Confirmation = signals.length >= 2 ? 'confirmed' : signals.length === 1 ? 'suspected' : 'none';

  // Data quality applies to both verdicts
  const valid = i.validShare;
  if (valid != null) {
    if (valid >= 0.85) add(`${Math.round(valid * 100)}% of the tile cloud-free in both images`, 20);
    else if (valid >= 0.5) add(`${Math.round(valid * 100)}% of the tile cloud-free`, 10);
    else add(`Only ${Math.round(valid * 100)}% of the tile cloud-free`, -10);
  } else {
    add('No clear year-over-year image pair', -10);
  }
  if (i.referenceApplied) add('Cropland and built-up excluded using independent 10 m land-cover maps', 10);

  if (loss) {
    add(`${signals.length} independent signal${signals.length > 1 ? 's' : ''}: ${signals.join(', ')}`, Math.min(signals.length, 4) * 18);
    if (i.drivers.some((d) => d.confidence === 'high' && d.type !== 'regrowth')) add('Cause backed by mapped context (OSM / ISRO / FIRMS)', 10);
    if (i.phenologyFiltered) add('Deciduous leaf-off season — canopy-thinning pixels discounted', -10);
    if ((i.yoloGrowthSqKm ?? 0) >= MIN_DRIVER_SQKM && !i.yoloCorroborated) add('YOLO growth contradicted by spectral change', -10);
    if (signals.length === 1 && signals[0] === 'Sentinel-1 radar backscatter drop') add('Radar alone — no optical confirmation', -10);
  } else {
    add('No loss signal from any instrument', 30);
    if ((i.radarLossSqKm ?? 0) > 0 && (i.radarLossSqKm ?? 0) < RADAR_MIN_SQKM) add('Radar agrees: no significant backscatter drop', 10);
    if (i.recent?.reliable) add('Newest pass pair also shows no fresh loss', 10);
  }

  const score = clamp(25 + factors.reduce((a, f) => a + f.points, 0));
  return {
    score,
    level: score >= 70 ? 'high' : score >= 45 ? 'medium' : 'low',
    confirmation,
    signals,
    factors,
    subject: loss ? 'loss' : 'no_loss',
  };
}
