// ---------------------------------------------------------------------------
// Indicative flood & landslide risk for the area around a clearing.
// Transparent points system — every point comes with a human-readable reason.
// It is a screening aid, not an engineering assessment.
// ---------------------------------------------------------------------------

export type RiskLevel = 'low' | 'medium' | 'high';

export interface RiskInputs {
  meanSlopeDeg: number | null;
  maxSlopeDeg: number | null;
  past7dRainMm: number | null;
  next3dRainMm: number | null;
  /** Share of the AOI that lost vegetation (0–1). */
  lossShare: number;
  /** Settlements within 10 km that sit lower than the AOI. */
  downstreamPlaces: string[];
  rivers: string[];
}

export interface RiskResult {
  level: RiskLevel;
  score: number;
  maxScore: number;
  reasons: string[];
  downstreamPlaces: string[];
  rivers: string[];
  inputs: Omit<RiskInputs, 'downstreamPlaces' | 'rivers'>;
  note: string;
}

const band = (v: number | null, steps: [number, number][]) => {
  if (v == null) return 0;
  for (const [threshold, pts] of steps) if (v >= threshold) return pts;
  return 0;
};

export function assessRisk(i: RiskInputs): RiskResult {
  const reasons: string[] = [];
  let score = 0;

  const slopePts = band(i.meanSlopeDeg, [[25, 3], [15, 2], [8, 1]]);
  score += slopePts;
  if (slopePts) reasons.push(`Steep terrain: mean slope ${i.meanSlopeDeg!.toFixed(0)}° (max ${i.maxSlopeDeg?.toFixed(0) ?? '?'}°)`);

  const rain = Math.max(i.past7dRainMm ?? 0, i.next3dRainMm ?? 0);
  const rainPts = band(rain, [[150, 3], [50, 2], [10, 1]]);
  score += rainPts;
  if (rainPts) reasons.push(`Rain: ${(i.past7dRainMm ?? 0).toFixed(0)} mm past 7 days, ${(i.next3dRainMm ?? 0).toFixed(0)} mm forecast next 3 days`);

  const lossPts = band(i.lossShare, [[0.1, 3], [0.03, 2], [0.005, 1]]);
  score += lossPts;
  if (lossPts) reasons.push(`${(i.lossShare * 100).toFixed(1)}% of the area lost vegetation — less soil held by roots`);

  const exposurePts = i.downstreamPlaces.length >= 5 ? 2 : i.downstreamPlaces.length >= 1 ? 1 : 0;
  score += exposurePts;
  if (exposurePts) reasons.push(`${i.downstreamPlaces.length} settlement(s) downhill within 10 km`);
  if (i.rivers.length) reasons.push(`Drains toward: ${i.rivers.slice(0, 3).join(', ')}`);

  const level: RiskLevel = score >= 7 ? 'high' : score >= 4 ? 'medium' : 'low';
  return {
    level, score, maxScore: 11, reasons,
    downstreamPlaces: i.downstreamPlaces,
    rivers: i.rivers,
    inputs: {
      meanSlopeDeg: i.meanSlopeDeg, maxSlopeDeg: i.maxSlopeDeg,
      past7dRainMm: i.past7dRainMm, next3dRainMm: i.next3dRainMm, lossShare: i.lossShare,
    },
    note: 'Indicative screening score (slope, rainfall, vegetation loss, settlements downhill). Not an engineering assessment.',
  };
}
