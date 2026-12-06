// ---------------------------------------------------------------------------
// Poaching risk map: the scoring rules. Exactly the four rules of the
// predictive-risk blueprint, applied to every 30 m cell of a forest:
//
//   gully / low ground                     +30
//   within 300 m of a stream or water      +30
//   under 70 %+ canopy                     +20
//   within 3 km of the forest edge or road +20
//
// Points add up to 100. They are rule-based points, NOT a measured
// probability: there is no patrol history yet to measure one against.
//
// Dependency-free: the dashboard and the phone import it for legends and
// reasons (CLAUDE.md: shared code in browser bundles must not pull Node deps).
// ---------------------------------------------------------------------------

export const RISK_RULES = {
  /** Cell size in metres (Copernicus DEM GLO-30). */
  cellM: 30,
  lowGround: {
    points: 30,
    /** "Surrounding ground" for the valley test and the pocket's ring of slopes. */
    windowM: 300,
    /** Valley or gully: at least this far below the mean ground within windowM (TPI, metres). */
    valleyTpiM: -5,
    /** Flat pocket: the cell itself no steeper than this… */
    pocketMaxSlopeDeg: 5,
    /** …while the ground around it (windowM) averages at least this steep. */
    pocketRingMinSlopeDeg: 10,
  },
  water: {
    points: 30,
    withinM: 300,
    /** Sentinel-2 NDWI (green − NIR) / (green + NIR) above this is open water. */
    ndwiMin: 0,
    /** A terrain stream starts where this much ground drains through a cell (km²). */
    streamCatchmentKm2: 0.5,
  },
  canopy: {
    points: 20,
    minPct: 70,
    /** Canopy % = NDVI scaled linearly: ndviZero → 0 %, ndviFull → 100 %. */
    ndviZero: 0.2,
    ndviFull: 0.8,
  },
  access: {
    points: 20,
    withinM: 3000,
  },
  /** The blueprint's "target" line. */
  targetPoints: 80,
} as const;

/** Score value of a cell that isn't scored (outside the forest, fields, villages, water, rock, no elevation data). */
export const NOT_SCORED = 255;

/** Per-cell flag bits stored with each part's grid. */
export const FLAG = {
  valley: 1,
  pocket: 2,
  /** The nearest water is open water seen by Sentinel-2 (NDWI). */
  waterNdwi: 4,
  /** The nearest water is a stream traced from the terrain. */
  waterTerrain: 8,
  /** ESA WorldCover says trees (or mangrove) here. */
  tree: 16,
  /** Sentinel-2 had a clear view (no cloud or shadow). */
  clear: 32,
  /** Two bits: what the nearest access point is (see ACCESS_KINDS). */
  accessShift: 6,
} as const;

export type AccessKind = 'edge' | 'road' | 'village';
/** Index 1..3 of the two access bits (0 = none found within the margin). */
export const ACCESS_KINDS: (AccessKind | null)[] = [null, 'edge', 'road', 'village'];

export const accessKindOf = (flags: number): AccessKind | null => ACCESS_KINDS[(flags >> FLAG.accessShift) & 3];

/** Canopy % from NDVI (0–100). */
export function canopyFromNdvi(ndvi: number): number {
  const { ndviZero, ndviFull } = RISK_RULES.canopy;
  const f = (ndvi - ndviZero) / (ndviFull - ndviZero);
  return Math.round(Math.max(0, Math.min(1, f)) * 100);
}

export interface CellFacts {
  lowGround: 'valley' | 'pocket' | null;
  /** Metres to the nearest water (null = none within reach / unknown). */
  waterM: number | null;
  /** Canopy % (null = no clear satellite view). */
  canopyPct: number | null;
  /** WorldCover says trees/mangrove (grass can be as green as trees, so only these count as canopy). */
  tree: boolean;
  /** Metres to the nearest forest edge, road or village (null = none within the margin). */
  accessM: number | null;
}

/** Which of the four rules a cell meets. */
export function rulesMet(c: CellFacts) {
  const r = RISK_RULES;
  return {
    lowGround: c.lowGround !== null,
    water: c.waterM !== null && c.waterM <= r.water.withinM,
    canopy: c.tree && c.canopyPct !== null && c.canopyPct >= r.canopy.minPct,
    access: c.accessM !== null && c.accessM <= r.access.withinM,
  };
}

/** The blueprint's points for one cell (0–100). */
export function cellPoints(c: CellFacts): number {
  const met = rulesMet(c);
  const r = RISK_RULES;
  return (met.lowGround ? r.lowGround.points : 0) + (met.water ? r.water.points : 0)
    + (met.canopy ? r.canopy.points : 0) + (met.access ? r.access.points : 0);
}

/** One-line legend of the rules, for the dashboard, the phone and Telegram. */
export const RULES_LEGEND = [
  `Gully or low ground +${RISK_RULES.lowGround.points}`,
  `Within ${RISK_RULES.water.withinM} m of a stream or water +${RISK_RULES.water.points}`,
  `Under ${RISK_RULES.canopy.minPct}%+ canopy +${RISK_RULES.canopy.points}`,
  `Within ${RISK_RULES.access.withinM / 1000} km of the forest edge, a road or a village +${RISK_RULES.access.points}`,
];

/** Said wherever the points are shown. */
export const HONESTY_LINE = 'Rule-based points from terrain, water, canopy and access. Not a measured probability: there is no patrol history yet to measure one against.';

export const distanceText = (m: number) => (m < 1000 ? `${Math.round(m / 10) * 10} m` : `${(m / 1000).toFixed(1)} km`);

const ACCESS_TEXT: Record<AccessKind, string> = { edge: 'forest edge', road: 'road', village: 'village' };
export const accessText = (kind: AccessKind | null, m: number | null) => (kind && m !== null ? `${ACCESS_TEXT[kind]} ${distanceText(m)}` : 'no road or edge within 3 km');

/** "valley · stream 120 m (terrain) · canopy 82 % · road 1.9 km" — the facts behind a cell's points. */
export function reasonsText(c: CellFacts & { waterSource: 'ndwi' | 'terrain' | null; accessKind: AccessKind | null }): string[] {
  const met = rulesMet(c);
  const out: string[] = [];
  if (c.lowGround === 'valley') out.push('valley or gully');
  else if (c.lowGround === 'pocket') out.push('flat pocket below steep ground');
  if (met.water && c.waterM !== null) {
    const what = c.waterSource === 'ndwi' ? 'open water' : 'stream (traced from terrain)';
    out.push(c.waterM < 15 ? (c.waterSource === 'ndwi' ? 'at open water' : `on a ${what}`) : `${what} ${distanceText(c.waterM)}`);
  }
  if (c.canopyPct !== null) out.push(c.tree ? `canopy ${c.canopyPct}%` : `green cover ${c.canopyPct}% (grass or scrub, not trees)`);
  else out.push('canopy unknown (cloud)');
  if (met.access) out.push(accessText(c.accessKind, c.accessM));
  return out;
}

/** The four factors of a cell and the points each gave ("Low ground +30", …), for showing how a score was made. */
export function pointsBreakdown(c: CellFacts & { accessKind?: AccessKind | null }): { factor: string; detail: string; points: number }[] {
  const met = rulesMet(c);
  const r = RISK_RULES;
  return [
    { factor: 'Low ground', detail: c.lowGround === 'valley' ? 'valley / gully' : c.lowGround === 'pocket' ? 'flat pocket' : 'not low', points: met.lowGround ? r.lowGround.points : 0 },
    { factor: 'Water', detail: c.waterM === null ? 'none near' : distanceText(c.waterM), points: met.water ? r.water.points : 0 },
    { factor: 'Canopy', detail: c.canopyPct === null ? 'unknown (cloud)' : c.tree ? `${c.canopyPct}%` : 'grass or scrub, not trees', points: met.canopy ? r.canopy.points : 0 },
    { factor: 'Access', detail: accessText(c.accessKind ?? null, c.accessM), points: met.access ? r.access.points : 0 },
  ];
}
