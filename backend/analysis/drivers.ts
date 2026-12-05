import type { LandChangeResult } from './land_change';
import type { LanduseFeature } from '../sources/overpass';
import type { ProtectedArea } from '../sources/wdpa';
import type { IsroLulcClass } from '../sources/bhuvan';
import type { FireHotspot } from '../sources/firms';
import { RADAR_MIN_SQKM } from './radar_change';
import type { LegalAssessment } from '../legal/assess';

// ---------------------------------------------------------------------------
// Turns "what changed" (spectral classes + YOLO) and "what is mapped here"
// (OSM, ISRO LULC, FIRMS) into named causes with evidence, then a priority.
// ---------------------------------------------------------------------------

export type DriverType = 'logging' | 'mining' | 'industrial' | 'fire' | 'flooding' | 'regrowth';
export type Confidence = 'high' | 'medium' | 'low';

export interface Driver {
  type: DriverType;
  label: string;
  area_sqkm: number;
  confidence: Confidence;
  evidence: string[];
}

export interface DriverContext {
  landChange: LandChangeResult | null;
  /**
   * Growth in YOLO-segmented cleared area, T0 vs the year-ago baseline (or T-60), km².
   * YOLO measures all cleared land in view — old clearings and mine pits included —
   * so only its growth says anything about new loss. Null if it can't be compared.
   */
  yoloGrowthSqKm: number | null;
  landuse: LanduseFeature[];
  isroClasses: IsroLulcClass[];
  fires: FireHotspot[];
  /** Sentinel-1 radar loss (km²) — pass only when no clear optical image exists. */
  radarLossSqKm?: number | null;
}

/** Ignore classes smaller than this (km²) or this share of the clear area — speckle, not change. */
export const MIN_DRIVER_SQKM = 0.005;
export const MIN_DRIVER_SHARE = 0.005;

const isroMatches = (classes: IsroLulcClass[], re: RegExp) =>
  classes.filter((c) => re.test(`${c.level1} ${c.level2 ?? ''}`)).map((c) => `ISRO LULC: ${c.level1}${c.level2 ? ` / ${c.level2}` : ''}`);

const ha = (sqkm: number) => `${(sqkm * 100).toFixed(1)} ha`;

export function inferDrivers(ctx: DriverContext): Driver[] {
  const drivers: Driver[] = [];
  const lc = ctx.landChange;
  const significant = (c: keyof LandChangeResult['classes']) =>
    !!lc && lc.classes[c].area_sqkm >= MIN_DRIVER_SQKM && lc.classes[c].share >= MIN_DRIVER_SHARE;
  const period = lc?.beforeDate && lc?.afterDate ? ` between ${lc.beforeDate} and ${lc.afterDate}` : '';

  const miningOsm = ctx.landuse.filter((f) => f.kind === 'mining').map((f) => `OSM ${f.tag}${f.name ? ` (${f.name})` : ''}`);
  const miningIsro = isroMatches(ctx.isroClasses, /min(e|ing)|quarr/i);
  const miningMapped = miningOsm.length + miningIsro.length > 0;
  // Next to a mapped mine, with no satellite fire detection, a dark "burn" is
  // far more likely to be ore, coal or spoil (both are dark with a big NBR drop).
  const darkSpoil = miningMapped && !ctx.fires.length && significant('burned');

  // Mining / excavation: forest → bare soil or rock (or dark spoil at a mapped mine)
  if (significant('bare_soil') || darkSpoil) {
    const bare = lc!.classes.bare_soil.area_sqkm;
    const dark = darkSpoil ? lc!.classes.burned.area_sqkm : 0;
    const area = bare + dark;
    const osm = miningOsm;
    const isro = miningIsro;
    const evidence = [
      ...(bare ? [`${ha(bare)} of forest turned to bare soil/rock${period}`] : []),
      ...(dark ? [`${ha(dark)} turned to a dark surface (ore, coal or spoil — no fire detected)`] : []),
      ...osm, ...isro,
    ];
    drivers.push(osm.length || isro.length
      ? { type: 'mining', label: 'Mining expansion', area_sqkm: area, confidence: 'high', evidence }
      : { type: 'mining', label: 'Excavation / bare soil (possible mining or land clearing)', area_sqkm: area, confidence: 'medium', evidence });
  }

  // Industrialisation / construction: forest → flat bright built surfaces
  if (significant('built_up')) {
    const area = lc!.classes.built_up.area_sqkm;
    const osm = ctx.landuse.filter((f) => f.kind === 'industrial' || f.kind === 'construction')
      .map((f) => `OSM ${f.tag}${f.name ? ` (${f.name})` : ''}`);
    const isro = isroMatches(ctx.isroClasses, /built|industr/i);
    const evidence = [`${ha(area)} of forest turned to built-up surface${period}`, ...osm, ...isro];
    drivers.push({
      type: 'industrial',
      label: osm.length ? 'Industrial / construction expansion' : 'New built-up surface (construction, roads or industry)',
      area_sqkm: area,
      confidence: osm.length || isro.length ? 'high' : 'medium',
      evidence,
    });
  }

  // Fire
  if ((significant('burned') && !darkSpoil) || ctx.fires.length) {
    const area = lc?.classes.burned.area_sqkm ?? 0;
    const evidence: string[] = [];
    if (significant('burned') && !darkSpoil) evidence.push(`${ha(area)} burn scar (large NBR drop)${period}`);
    if (ctx.fires.length) {
      const f = ctx.fires[0];
      evidence.push(`${ctx.fires.length} NASA FIRMS hotspot(s), nearest ${f.distanceKm.toFixed(1)} km on ${f.date}`);
    }
    drivers.push({
      type: 'fire',
      label: ctx.fires.length && !significant('burned') ? 'Active fire nearby' : 'Forest fire scar',
      area_sqkm: darkSpoil ? 0 : area,
      confidence: significant('burned') && ctx.fires.length ? 'high' : 'medium',
      evidence,
    });
  }

  // Logging / clearing: canopy loss that stays partly green. YOLO growth
  // corroborates it; YOLO alone only counts when there is no spectral check.
  const yoloGrew = (ctx.yoloGrowthSqKm ?? 0) >= MIN_DRIVER_SQKM;
  if (significant('vegetation_loss') || (yoloGrew && !lc)) {
    const spectral = lc?.classes.vegetation_loss.area_sqkm ?? 0;
    const evidence: string[] = [];
    if (significant('vegetation_loss')) evidence.push(`${ha(spectral)} canopy loss${period}`);
    if (yoloGrew) evidence.push(`YOLOv11 cleared-area segmentation grew by ${ha(ctx.yoloGrowthSqKm!)}`);
    drivers.push({
      type: 'logging',
      label: 'Tree-cover loss (logging / clearing)',
      area_sqkm: lc ? spectral : ctx.yoloGrowthSqKm!,
      confidence: significant('vegetation_loss') && yoloGrew ? 'high' : lc ? 'medium' : 'low',
      evidence,
    });
  }

  // Cloud-season fallback: radar sees canopy loss through cloud
  if (!lc && !yoloGrew && (ctx.radarLossSqKm ?? 0) >= RADAR_MIN_SQKM) {
    drivers.push({
      type: 'logging', label: 'Canopy loss seen by radar (through cloud)', area_sqkm: ctx.radarLossSqKm!,
      confidence: 'medium',
      evidence: [`Sentinel-1 VH backscatter fell ≥ 3 dB over ${ha(ctx.radarLossSqKm!)} of canopy`, 'No clear optical image to confirm — clouds'],
    });
  }

  if (significant('water')) {
    const area = lc!.classes.water.area_sqkm;
    drivers.push({ type: 'flooding', label: 'New surface water (flooding, reservoir or pit lake)', area_sqkm: area,
      confidence: 'medium', evidence: [`${ha(area)} of land now open water${period}`] });
  }

  if (significant('regrowth')) {
    const area = lc!.classes.regrowth.area_sqkm;
    drivers.push({ type: 'regrowth', label: 'Vegetation regrowth', area_sqkm: area, confidence: 'medium',
      evidence: [`${ha(area)} of bare/sparse land turned green${period}`] });
  }

  const order: DriverType[] = ['mining', 'industrial', 'fire', 'logging', 'flooding', 'regrowth'];
  return drivers.sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type));
}

/**
 * New forest loss (km²). Spectral year-over-year change when available — every
 * loss class except water and regrowth. Otherwise YOLO area growth, never the
 * YOLO total (which counts old clearings and existing mine pits as "lost").
 */
export function lostAreaSqKm(lc: LandChangeResult | null, yoloGrowthSqKm: number | null, radarLossSqKm: number | null = null): number {
  if (lc) {
    return lc.classes.vegetation_loss.area_sqkm + lc.classes.bare_soil.area_sqkm
      + lc.classes.built_up.area_sqkm + lc.classes.burned.area_sqkm;
  }
  if (yoloGrowthSqKm != null) return Math.max(0, yoloGrowthSqKm);
  return Math.max(0, radarLossSqKm ?? 0);
}

/**
 * A YOLO-only signal (new_clearing / active_deforestation trend) is believed
 * when spectral change agrees, or when there is no spectral check to disagree.
 */
export function yoloCorroborated(lc: LandChangeResult | null): boolean {
  return !lc || lostAreaSqKm(lc, null) >= MIN_DRIVER_SQKM;
}

export type Priority = 'low' | 'medium' | 'high' | 'critical';

/** Pass-to-pass loss that raises priority to high (km²). 0.003 km² = 0.3 ha. */
export const RECENT_PRIORITY_SQKM = Number(process.env.RECENT_MIN_SQKM) || 0.003;
/** Radar-only loss (under cloud) that is high priority on its own (km²). */
export const RADAR_HIGH_SQKM = 0.05;

export function computePriority(input: {
  trend: string;
  drivers: Driver[];
  protectedAreas: ProtectedArea[];
  /** False when spectral change contradicts the YOLO trend. Defaults to true. */
  yoloCorroborated?: boolean;
  /** Reliable pass-to-pass loss between the two newest clear images. */
  recent?: { lostSqKm: number; from: string | null; to: string | null; gapDays: number } | null;
  /** Sentinel-1 radar loss, km². */
  radarLossSqKm?: number | null;
  /** A clear optical comparison exists (year-over-year or pass-to-pass). Defaults to true. */
  opticalAvailable?: boolean;
  legal?: Pick<LegalAssessment, 'verdict' | 'headline'> | null;
}): { priority: Priority; reasons: string[] } {
  const reasons: string[] = [];
  const threats = input.drivers.filter((d) => d.type !== 'regrowth');
  const strong = threats.filter((d) => d.confidence === 'high');
  const strict = input.protectedAreas.filter((p) => p.strict);
  const corroborated = input.yoloCorroborated ?? true;
  const yoloTrend = input.trend === 'active_deforestation' || input.trend === 'new_clearing';
  const activeTrend = input.trend === 'active_deforestation' && corroborated;

  if (input.trend === 'active_deforestation') reasons.push('Clearing grew in every 30-day window');
  if (input.trend === 'new_clearing') reasons.push('New clearing appeared in the latest image');
  if (yoloTrend && !corroborated) reasons.push('YOLO detection not confirmed by year-over-year spectral change — likely noise');
  for (const d of threats) reasons.push(`${d.label} (${d.confidence} confidence)`);
  if (strict.length) reasons.push(`Inside ${strict.map((p) => `${p.name} (${p.kind})`).join(', ')}`);

  // Fresh clearing between consecutive passes — the activity may still be going on
  const fresh = !!input.recent && input.recent.lostSqKm >= RECENT_PRIORITY_SQKM;
  if (fresh) {
    const r = input.recent!;
    reasons.unshift(`Fresh clearing: ${(r.lostSqKm * 100).toFixed(1)} ha lost between ${r.from} and ${r.to} (${r.gapDays} days) — activity may be ongoing`);
  }

  // Radar: a fallback under cloud, a second opinion otherwise
  const optical = input.opticalAvailable ?? true;
  const radar = input.radarLossSqKm ?? 0;
  const radarSignal = radar >= RADAR_MIN_SQKM;
  const radarHa = `${(radar * 100).toFixed(1)} ha`;
  if (radarSignal && !optical) reasons.push(`Sentinel-1 radar: ${radarHa} canopy loss while clouds blocked optical imagery`);
  else if (radarSignal && threats.length) reasons.push(`Sentinel-1 radar also shows ${radarHa} of canopy loss`);
  else if (radarSignal) reasons.push(`Radar-only signal (${radarHa}) not seen in clear optical imagery — unconfirmed`);

  const legal = input.legal;
  if (legal?.verdict === 'likely_illegal') reasons.unshift(`Likely illegal: ${legal.headline}`);
  if (legal?.verdict === 'permitted') reasons.push(`Likely permitted: ${legal.headline}`);

  const anyThreat = threats.length > 0 || (yoloTrend && corroborated) || fresh || (radarSignal && !optical);
  let priority: Priority = 'low';
  if (anyThreat) priority = 'medium';
  if (activeTrend || strong.length > 0 || fresh || legal?.verdict === 'likely_illegal'
      || (radarSignal && !optical && radar >= RADAR_HIGH_SQKM)
      || threats.some((d) => (d.type === 'mining' || d.type === 'industrial') && d.area_sqkm >= 0.02)) priority = 'high';
  // Clearing inside its lease / approved diversion is expected — keep it visible, not urgent
  const permitted = legal?.verdict === 'permitted';
  if (permitted && priority === 'high' && !fresh) priority = 'medium';
  if (strict.length && anyThreat && !permitted) priority = 'critical';
  if (!anyThreat) reasons.push('No significant change detected');
  return { priority, reasons };
}
