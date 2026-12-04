import type { NdviPoint } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Seasonal profile of a tile from its 13-month NDVI history.
//
// India's dry-deciduous forests (teak, sal, much of the Deccan and central
// India) shed leaves for weeks to months before the monsoon. Comparing with
// the same season last year removes most of that, but a late or early leaf
// drop still makes the whole canopy look "thinner" than a year ago. The
// spectral rules then report it as canopy loss (vegetation_loss).
//
// Logging thins *patches*; leaf-off browns the *whole* tile. So the check is:
//   tile has a strong seasonal cycle (deciduous)  AND
//   the whole canopy is browner than last year (median NDVI shift over forest)
// → partial canopy-loss pixels are untrustworthy and are dropped. Conversion
// to bare soil, built-up or burn scars is never explained by leaf-off and is
// always kept.
// ---------------------------------------------------------------------------

/** p90 − p10 of monthly NDVI above which a tile counts as strongly seasonal. */
export const DECIDUOUS_AMPLITUDE = 0.2;
/** Tile-wide median NDVI drop over forest pixels that signals a phenology shift. */
export const PHENOLOGY_SHIFT = -0.05;

export interface SeasonalProfile {
  points: NdviPoint[];
  /** Seasonal swing (p90 − p10 of monthly NDVI). */
  amplitude: number | null;
  deciduous: boolean;
  meanNdvi: number | null;
  /** Newest point and the point ~12 months earlier. */
  latest: NdviPoint | null;
  yearAgo: NdviPoint | null;
  /** latest.ndvi − yearAgo.ndvi. */
  anomaly: number | null;
  /** Anomaly divided by the tile's normal month-to-month variability. */
  zScore: number | null;
  /** Months of the year (1–12) where NDVI sits in the bottom third of its range — the leaf-off season. */
  lowMonths: number[];
  note: string;
}

const quantile = (v: number[], q: number) => {
  const s = [...v].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
};

const monthsBetween = (a: string, b: string) => {
  const [ya, ma] = a.split('-').map(Number);
  const [yb, mb] = b.split('-').map(Number);
  return (yb - ya) * 12 + (mb - ma);
};

export function seasonalProfile(points: NdviPoint[]): SeasonalProfile {
  const pts = [...points].filter((p) => Number.isFinite(p.ndvi)).sort((a, b) => a.month.localeCompare(b.month));
  const empty: SeasonalProfile = {
    points: pts, amplitude: null, deciduous: false, meanNdvi: null, latest: null, yearAgo: null,
    anomaly: null, zScore: null, lowMonths: [], note: 'Not enough clear months to build a seasonal profile',
  };
  if (pts.length < 4) return empty;

  const values = pts.map((p) => p.ndvi);
  const amplitude = quantile(values, 0.9) - quantile(values, 0.1);
  const meanNdvi = values.reduce((a, b) => a + b, 0) / values.length;
  const latest = pts[pts.length - 1];
  // Closest point 11–13 months before the latest
  const yearAgo = pts.filter((p) => {
    const d = monthsBetween(p.month, latest.month);
    return d >= 11 && d <= 13;
  }).sort((a, b) => Math.abs(monthsBetween(a.month, latest.month) - 12) - Math.abs(monthsBetween(b.month, latest.month) - 12))[0] ?? null;
  const anomaly = yearAgo ? latest.ndvi - yearAgo.ndvi : null;

  // Normal variability: spread of month-to-month changes (√2 corrects for differencing)
  const diffs = pts.slice(1).map((p, i) => p.ndvi - pts[i].ndvi);
  const sd = diffs.length > 1
    ? Math.sqrt(diffs.reduce((a, d) => a + d * d, 0) / diffs.length) / Math.SQRT2
    : null;
  const zScore = anomaly != null && sd ? anomaly / Math.max(sd, 0.03) : null;

  // Bottom third of the NDVI range (a percentile breaks when most months share one value)
  const lo = Math.min(...values), hi = Math.max(...values);
  const lowCut = lo + (hi - lo) / 3;
  const lowMonths = [...new Set(pts.filter((p) => p.ndvi <= lowCut).map((p) => Number(p.month.slice(5, 7))))].sort((a, b) => a - b);
  const deciduous = amplitude >= DECIDUOUS_AMPLITUDE;

  const note = deciduous
    ? `Strongly seasonal canopy (NDVI swings ${amplitude.toFixed(2)} over the year; lowest in months ${lowMonths.join(', ')})`
    : `Stable canopy through the year (NDVI swing ${amplitude.toFixed(2)})`;
  return { points: pts, amplitude, deciduous, meanNdvi, latest, yearAgo, anomaly, zScore, lowMonths, note };
}

/**
 * True when partial canopy-loss pixels in a year-over-year comparison are
 * probably leaf-off timing rather than cutting.
 */
export function phenologyRisk(profile: SeasonalProfile | null, tileNdviShift: number | undefined): boolean {
  if (!profile?.deciduous) return false;
  return (tileNdviShift ?? 0) <= PHENOLOGY_SHIFT;
}
