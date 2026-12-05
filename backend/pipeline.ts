import type { BandStack, BBox, Coords, NdviPoint, RecentPair, TimeseriesResult, WindowResult } from './data_fetcher/sentinel_fetcher';
import { excludeChanges } from './analysis/land_change';
import { SCAN_STAGES } from './scan_stages';
import { seasonalProfile, phenologyRisk, type SeasonalProfile } from './analysis/seasonal';
import { scoreConfidence, type ConfidenceResult } from './analysis/confidence';
import type { LandcoverReference } from './sources/landcover';
import type { BiomassCarbon } from './sources/biomass';
import type { RadarStack } from './data_fetcher/sentinel1_fetcher';
import type { DetectionResult, ImageGeometry } from './ai/yolo_engine';
import { analyzeLandChangeDetailed, sceneShifted, type LandChangeDetailed, type LandChangeResult } from './analysis/land_change';
import { analyzeRadarChange, type RadarChangeResult } from './analysis/radar_change';
import { assessLegality, type LegalAssessment } from './legal/assess';
import type { Boundary } from './legal/boundaries';
import { computePriority, inferDrivers, lostAreaSqKm, yoloCorroborated, type Driver, type Priority } from './analysis/drivers';
import { estimateCarbon, type CarbonEstimate } from './analysis/carbon';
import { assessRisk, type RiskResult } from './analysis/risk';
import type { IsroContext } from './sources/bhuvan';
import type { OsmContext, ExposureContext } from './sources/overpass';
import type { ProtectedArea } from './sources/wdpa';
import type { FireResult } from './sources/firms';
import type { TerrainResult, RainResult } from './sources/openmeteo';

// ---------------------------------------------------------------------------
// The record stored in Redis under area:<aoi_id>. The frontend polls it and
// stops as soon as status is 'done' or 'failed'.
// ---------------------------------------------------------------------------

export type JobStatus = 'queued' | 'processing' | 'done' | 'failed';
export type Trend = 'active_deforestation' | 'new_clearing' | 'stable' | 'insufficient_data';

/** Detections smaller than this (km²) are treated as speckle and ignored. 0.005 km² = 0.5 ha. */
export const MIN_PATCH_SQKM = Number(process.env.MIN_PATCH_SQKM) || 0.005;
/** A detection whose box comes within this many pixels of the border is cut off by the tile edge. */
const EDGE_MARGIN_PX = 3;

export type FrameDetection = DetectionResult & { edge?: boolean };

export interface Frame {
  label: string;
  status: WindowResult['status'];
  date: string | null;
  windowStart: string;
  windowEnd: string;
  sceneId: string | null;
  cloudFraction: number | null;
  imageBase64: string | null;
  detections: FrameDetection[];
  reason?: string;
}

/** Pass-to-pass change: the two newest clear Sentinel-2 images, typically 5–15 days apart. */
export interface RecentChange {
  previous: Frame;
  latest: Frame;
  gapDays: number;
  change: LandChangeResult | null;
  /** Loss between the two passes (km²); 0 when the pair isn't reliable. */
  lostSqKm: number;
  /** False when the whole tile shifted (haze/smoke) or too little of it was clear in both. */
  reliable: boolean;
  note?: string;
}

/** Fresh loss between consecutive passes above this (km²) is reported (0.3 ha by default). */
export { RECENT_PRIORITY_SQKM as RECENT_MIN_SQKM } from './analysis/drivers';
/** The pass-to-pass pair needs at least this share of the tile clear in both images. */
const RECENT_MIN_VALID = 0.5;

export interface AreaRecord {
  aoi_id: string;
  status: JobStatus;
  coords?: Coords;
  userId?: string;
  name?: string;
  /** Scan of simulated imagery from the forest simulator. */
  simulation?: boolean;
  /** Area found by an Autopilot district run. */
  autopilot?: { district: string; state: string };
  satellite?: string;
  /** [T0, T-30, T-60] in km²; null where the window had no usable image. */
  areas?: (number | null)[];
  timestamps?: (string | null)[];
  frames?: Frame[];
  /** Same season one year earlier. */
  baseline?: Frame;
  trend?: Trend;
  alert?: boolean;
  landChange?: LandChangeResult | null;
  /** New forest loss in km² (spectral year-over-year, else YOLO growth). */
  lostSqKm?: number;
  /** YOLO cleared-area growth vs the year-ago baseline (or T-60), km². */
  yoloGrowthSqKm?: number | null;
  /** False when spectral change contradicts a YOLO-only trend. */
  yoloCorroborated?: boolean;
  /** Change between the two newest clear passes — catches clearing done in days. */
  recent?: RecentChange | null;
  /** Sentinel-1 radar change — sees through cloud. */
  radar?: RadarChangeResult | null;
  /** Is the clearing inside a lease / approved diversion, or a restricted zone? */
  legal?: LegalAssessment | null;
  isro?: IsroContext | null;
  osm?: OsmContext | null;
  protectedAreas?: ProtectedArea[] | null;
  fires?: FireResult | null;
  drivers?: Driver[];
  carbon?: CarbonEstimate;
  risk?: RiskResult | null;
  priority?: Priority;
  priorityReasons?: string[];
  /** Optional data sources that failed for this scan (name → message). */
  sourceErrors?: Record<string, string>;
  bbox?: BBox;
  extentKm?: { width: number; height: number };
  /** 13-month NDVI history and the seasonal (deciduous) check. */
  seasonal?: SeasonalProfile | null;
  /** Independent land-cover reference used to drop cropland/built-up change. */
  landcover?: { sources: string[]; forestShare: number; agriUrbanShare: number } | null;
  /** Biomass carbon density measured at the tile. */
  biomass?: BiomassCarbon | null;
  /** How far to trust this verdict (0–100) and which independent signals agree. */
  confidence?: ConfidenceResult;
  /** Live progress while status is 'processing'. */
  progress?: ScanProgress;
  /** Wall-clock time per stage (ms), for the System page. */
  timings?: Record<string, number>;
  error?: string;
  updatedAt: string;
}

export interface ScanProgress { stage: string; step: number; total: number; }

export { SCAN_STAGES } from './scan_stages';

export interface MonitoringJob {
  aoi_id: string;
  coords: Coords;
  userId?: string;
  name?: string;
  /** Unique per request — lets workers skip a redelivered copy of the same job. */
  jobId?: string;
  /** Set when a region scan promoted this tile to a full scan. */
  regionId?: string;
  /** Forest-simulator pass: the record and its alerts are labelled as a simulation. */
  simulation?: boolean;
  /** Found by an Autopilot district run (alerts say "Found by Autopilot in <district>"). */
  autopilot?: { district: string; state: string };
}

export const newJobId = (aoi_id: string, now = Date.now()) => `${aoi_id}:${now}:${Math.random().toString(36).slice(2, 7)}`;

/** How long a claimed job id is remembered (longer than any realistic redelivery window). */
export const JOB_CLAIM_TTL_SECONDS = 6 * 60 * 60;

/**
 * Runs a job at most once per jobId, even if Kafka delivers it again
 * (at-least-once delivery + idempotent consumer = effectively once).
 */
export async function runJobOnce(
  job: MonitoringJob,
  claim: (jobId: string, ttlSeconds: number) => Promise<boolean>,
  run: (job: MonitoringJob) => Promise<unknown>
): Promise<'ran' | 'duplicate'> {
  if (job.jobId && !(await claim(job.jobId, JOB_CLAIM_TTL_SECONDS))) {
    console.log(`[Worker] Skipping duplicate delivery of ${job.jobId}`);
    return 'duplicate';
  }
  await run(job);
  return 'ran';
}

/** Optional enrichment sources. Each is independent; a failure is recorded, not fatal. */
export interface ContextSources {
  isro?: (coords: Coords, corners: Coords[]) => Promise<IsroContext>;
  protectedAreas?: (coords: Coords) => Promise<ProtectedArea[]>;
  osm?: (coords: Coords) => Promise<OsmContext>;
  fires?: (coords: Coords) => Promise<FireResult>;
  terrain?: (coords: Coords) => Promise<TerrainResult>;
  rainfall?: (coords: Coords) => Promise<RainResult>;
  exposure?: (coords: Coords) => Promise<ExposureContext>;
  elevations?: (points: Coords[]) => Promise<number[]>;
  /** Protected-area polygons (WDPA) intersecting the tile — for the legal check. */
  protectedBoundaries?: (bbox: BBox) => Promise<Boundary[]>;
  /** Leases, approved diversions and no-go zones uploaded by users. */
  userBoundaries?: (bbox: BBox) => Promise<Boundary[]>;
}

export interface PipelineDeps {
  fetchTimeseries: (coords: Coords) => Promise<TimeseriesResult>;
  detect: (imageBase64: string, geom: ImageGeometry) => Promise<DetectionResult[]>;
  store: { setAreaHistory: (aoi_id: string, data: AreaRecord) => Promise<void> };
  /** Band stack for land-change analysis; omit to skip it. */
  fetchBands?: (sceneId: string, bbox: BBox) => Promise<BandStack>;
  /** Two newest clear Sentinel-2 passes (pass-to-pass change); omit to skip. */
  fetchRecentPair?: (coords: Coords) => Promise<RecentPair | null>;
  /** Sentinel-1 radar stack (latest + same-orbit references); omit to skip. */
  fetchRadar?: (coords: Coords) => Promise<RadarStack | null>;
  context?: ContextSources;
  /** Called with the finished record (alerting, history). Errors are logged, never thrown. */
  afterScan?: (record: AreaRecord) => Promise<void>;
  /** Give up on any optional source after this long (ms). Default 20 s. */
  sourceTimeoutMs?: number;
  /**
   * Shorter budget for nice-to-have context (OpenStreetMap, exposure). Public
   * Overpass servers are often degraded; the scan moves on and the request keeps
   * running in the background to warm the cache for the next scan. Default 8 s.
   */
  contextTimeoutMs?: number;
  /** Independent land-cover maps for the tile (cropland/built-up exclusion). */
  fetchLandcover?: (coords: Coords, bbox: BBox, size: number) => Promise<LandcoverReference | null>;
  /** 13-month NDVI history for the seasonal check. */
  fetchNdviSeries?: (coords: Coords) => Promise<NdviPoint[]>;
  /** Biomass carbon density for the tile. */
  fetchBiomass?: (bbox: BBox) => Promise<BiomassCarbon>;
  /** Loss found by the previous scan of this area (km²) — persistence check. */
  previousLoss?: (aoi_id: string) => Promise<number | null>;
  /** Band-stack size in pixels (to fetch the land-cover mask at the same size up front). */
  bandSizePx?: number;
  /** Live progress callback (never awaited for long, errors ignored). */
  onProgress?: (aoi_id: string, progress: ScanProgress) => void;
  now?: () => Date;
}

/**
 * Active deforestation = every window has data and area grows T-60 → T-30 → T0.
 * New clearing = area appeared in T0 where both earlier windows had none — worth
 * a look, but unconfirmed until a later scan shows it again.
 */
export function computeTrend(areas: (number | null)[]): Trend {
  if (areas.length !== 3 || areas.some((a) => a == null)) return 'insufficient_data';
  const [t0, t30, t60] = areas as number[];
  if (t0 > t30 && t30 > t60) return 'active_deforestation';
  if (t0 > 0 && t30 === 0 && t60 === 0) return 'new_clearing';
  return 'stable';
}

/** Drops speckle below MIN_PATCH_SQKM and flags detections cut off by the tile border. */
export function cleanDetections(dets: DetectionResult[], imageSize: number, minSqKm = MIN_PATCH_SQKM): FrameDetection[] {
  return dets
    .filter((d) => d.area_sqkm >= minSqKm)
    .map((d) => {
      const { x, y, width, height } = d.bbox;
      const edge = x - width / 2 <= EDGE_MARGIN_PX || y - height / 2 <= EDGE_MARGIN_PX
        || x + width / 2 >= imageSize - EDGE_MARGIN_PX || y + height / 2 >= imageSize - EDGE_MARGIN_PX;
      return edge ? { ...d, edge: true } : d;
    });
}

/** Records a source's result, or its error message, without letting it throw or hang. */
async function safe<T>(name: string, errors: Record<string, string>, fn: (() => Promise<T>) | undefined, timeoutMs = 60000): Promise<T | null> {
  if (!fn) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs); }),
    ]);
  } catch (err) {
    errors[name] = (err as Error)?.message ?? String(err);
    console.warn(`[Worker] ${name} unavailable: ${errors[name]}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Nearest-neighbour resample of a 0/1 mask to another grid size (pure). */
export function resampleMask(mask: Uint8Array, w: number, h: number, W: number, H: number): Uint8Array {
  if (w === W && h === H) return mask;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) {
    const sy = Math.min(h - 1, Math.floor(((y + 0.5) * h) / H));
    for (let x = 0; x < W; x++) out[y * W + x] = mask[sy * w + Math.min(w - 1, Math.floor(((x + 0.5) * w) / W))];
  }
  return out;
}

const corners = (b: BBox): Coords[] => {
  // Sample 1/4 of the way in from each corner so all points sit inside the tile
  const dLat = (b.maxLat - b.minLat) / 4, dLng = (b.maxLng - b.minLng) / 4;
  return [
    { lat: b.maxLat - dLat, lng: b.minLng + dLng }, { lat: b.maxLat - dLat, lng: b.maxLng - dLng },
    { lat: b.minLat + dLat, lng: b.minLng + dLng }, { lat: b.minLat + dLat, lng: b.maxLng - dLng },
  ];
};

/**
 * Runs one monitoring job end to end. Never throws: any failure is written to
 * Redis as status 'failed' so the UI stops polling and shows the error, and so
 * Kafka doesn't redeliver the same poisoned message forever.
 */
export async function processMonitoringJob(job: MonitoringJob, deps: PipelineDeps): Promise<AreaRecord> {
  const now = () => (deps.now ? deps.now() : new Date()).toISOString();
  const base = {
    aoi_id: job.aoi_id, coords: job.coords,
    ...(job.userId ? { userId: job.userId } : {}),
    ...(job.name ? { name: job.name } : {}),
    ...(job.simulation ? { simulation: true } : {}),
    ...(job.autopilot ? { autopilot: job.autopilot } : {}),
  };

  try {
    await deps.store.setAreaHistory(job.aoi_id, { ...base, status: 'processing', updatedAt: now() });
    const ctx = deps.context ?? {};
    const errors: Record<string, string> = {};
    const limit = deps.sourceTimeoutMs ?? 20000;
    const ctxLimit = Math.min(limit, deps.contextTimeoutMs ?? 8000);
    const startedAt = Date.now();
    const timings: Record<string, number> = {};
    let mark = startedAt;
    const stage = (step: number, name?: string) => {
      const t = Date.now();
      if (name) timings[name] = t - mark;
      mark = t;
      if (step < SCAN_STAGES.length) {
        try { deps.onProgress?.(job.aoi_id, { stage: SCAN_STAGES[step], step: step + 1, total: SCAN_STAGES.length }); } catch { /* progress is best-effort */ }
      }
    };
    stage(0);

    // Context sources don't depend on imagery — start them alongside the satellite fetch
    const contextPromise = Promise.all([
      safe('osm', errors, ctx.osm && (() => ctx.osm!(job.coords)), ctxLimit),
      safe('fires', errors, ctx.fires && (() => ctx.fires!(job.coords)), limit),
      safe('terrain', errors, ctx.terrain && (() => ctx.terrain!(job.coords)), limit),
      safe('rainfall', errors, ctx.rainfall && (() => ctx.rainfall!(job.coords)), limit),
      safe('exposure', errors, ctx.exposure && (() => ctx.exposure!(job.coords)), ctxLimit),
      safe('protectedAreas', errors, ctx.protectedAreas && (() => ctx.protectedAreas!(job.coords)), limit),
    ]);

    const recentPairPromise = safe('recentPair', errors, deps.fetchRecentPair && (() => deps.fetchRecentPair!(job.coords)), limit);
    const radarPromise = safe('radar', errors, deps.fetchRadar && (() => deps.fetchRadar!(job.coords)), limit);

    // Accuracy inputs that only need the location — fetched alongside the imagery
    const ndviPromise = safe('ndviSeries', errors, deps.fetchNdviSeries && (() => deps.fetchNdviSeries!(job.coords)), limit);
    const previousLossPromise = deps.previousLoss ? deps.previousLoss(job.aoi_id).catch(() => null) : Promise.resolve(null);

    const series = await deps.fetchTimeseries(job.coords);
    const bandSize = deps.bandSizePx ?? 128;
    const landcoverPromise = safe('landcover', errors, deps.fetchLandcover && (() => deps.fetchLandcover!(job.coords, series.bbox, bandSize)), limit);
    const biomassPromise = safe('biomass', errors, deps.fetchBiomass && (() => deps.fetchBiomass!(series.bbox)), limit);
    stage(1, 'imagery');
    // Band stacks are fetched at most once per scene (T0 often is the newest pass too)
    const bandCache = new Map<string, Promise<BandStack>>();
    const bands = (sceneId: string) => {
      if (!bandCache.has(sceneId)) bandCache.set(sceneId, deps.fetchBands!(sceneId, series.bbox));
      return bandCache.get(sceneId)!;
    };
    const boundariesPromise = Promise.all([
      safe('protectedBoundaries', errors, ctx.protectedBoundaries && (() => ctx.protectedBoundaries!(series.bbox)), limit),
      safe('userBoundaries', errors, ctx.userBoundaries && (() => ctx.userBoundaries!(series.bbox)), limit),
    ]);
    const geom: ImageGeometry = {
      widthKm: series.extentKm.width,
      heightKm: series.extentKm.height,
      widthPx: series.imageSize,
      heightPx: series.imageSize,
    };

    const toFrame = async (w: WindowResult): Promise<Frame> => {
      // Only score clear images — a cloudy crop would under-report clearing.
      const detections = w.status === 'ok' && w.imageBase64
        ? cleanDetections(await deps.detect(w.imageBase64, geom), series.imageSize)
        : [];
      return {
        label: w.label,
        status: w.status,
        date: w.date,
        windowStart: w.windowStart,
        windowEnd: w.windowEnd,
        sceneId: w.sceneId,
        cloudFraction: w.cloudFraction,
        imageBase64: w.imageBase64,
        detections,
        ...(w.reason ? { reason: w.reason } : {}),
      };
    };

    const isroPromise = safe('isro', errors, ctx.isro && (() => ctx.isro!(job.coords, corners(series.bbox))), limit);
    const [frames, baseline] = await Promise.all([
      Promise.all(series.windows.map(toFrame)),
      series.baseline ? safe('baseline', errors, () => toFrame(series.baseline!)) : Promise.resolve(null),
    ]);

    stage(2, 'yolo');
    const areas = frames.map((f) =>
      f.status === 'ok' ? f.detections.reduce((sum, d) => sum + d.area_sqkm, 0) : null
    );
    const trend = computeTrend(areas);

    // Year-over-year land change: same-season baseline vs now (falls back to T-60)
    const t0 = frames[0];
    const before = baseline?.status === 'ok' ? baseline : frames.find((f) => f.label === 'T-60' && f.status === 'ok');
    // Isolated single changed pixels are mostly mis-registration — require one changed neighbour
    const rawLandChange: LandChangeDetailed | null = deps.fetchBands && t0?.status === 'ok' && t0.sceneId && before?.sceneId
      ? await safe('landChange', errors, async () => {
          const [b, a] = await Promise.all([bands(before.sceneId!), bands(t0.sceneId!)]);
          return analyzeLandChangeDetailed(b, a, series.extentKm, { before: before.date, after: t0.date }, { minNeighbours: 1 });
        })
      : null;

    // Accuracy filter 1: cropland / built-up per two independent land-cover maps
    const landcoverRef = await landcoverPromise;
    const applyReference = (d: LandChangeDetailed | null) => {
      if (!d || !landcoverRef) return d;
      const mask = resampleMask(landcoverRef.exclude, landcoverRef.width, landcoverRef.height, d.width, d.height);
      return excludeChanges(d, (i) => mask[i] === 1, 'Cropland or built-up in independent land-cover maps (harvest/ploughing, not deforestation)');
    };
    let landChangeDetailed = applyReference(rawLandChange);

    // Accuracy filter 2: deciduous leaf-off (whole canopy browner than last year)
    const ndviPoints = await ndviPromise;
    const seasonal = ndviPoints ? seasonalProfile(ndviPoints) : null;
    const phenologyFiltered = !!landChangeDetailed && phenologyRisk(seasonal, landChangeDetailed.result.ndviShift);
    if (phenologyFiltered && landChangeDetailed) {
      landChangeDetailed = excludeChanges(landChangeDetailed, (_i, cls) => cls === 'vegetation_loss',
        'Deciduous leaf-off: whole canopy browner than a year ago, so partial canopy thinning is not trusted');
    }
    const landChange = landChangeDetailed?.result ?? null;
    stage(3, 'landChange');

    // Pass-to-pass: newest clear image vs the clear one before it
    const pair = await recentPairPromise;
    let recentDetailed: LandChangeDetailed | null = null;
    let recent: RecentChange | null = null;
    if (pair) {
      const asFrame = (w: WindowResult): Frame => ({
        label: w.label, status: w.status, date: w.date, windowStart: w.windowStart, windowEnd: w.windowEnd,
        sceneId: w.sceneId, cloudFraction: w.cloudFraction, imageBase64: w.imageBase64, detections: [],
      });
      recentDetailed = deps.fetchBands && pair.previous.sceneId && pair.latest.sceneId
        ? await safe('recentChange', errors, async () => {
            const [b, a] = await Promise.all([bands(pair.previous.sceneId!), bands(pair.latest.sceneId!)]);
            return applyReference(analyzeLandChangeDetailed(b, a, series.extentKm, { before: pair.previous.date, after: pair.latest.date }, { minNeighbours: 2 }));
          })
        : null;
      const change = recentDetailed?.result ?? null;
      const shifted = !!change && sceneShifted(change);
      const reliable = !!change && !shifted && change.validShare >= RECENT_MIN_VALID;
      recent = {
        previous: asFrame(pair.previous),
        latest: asFrame(pair.latest),
        gapDays: pair.gapDays,
        change,
        lostSqKm: reliable ? lostAreaSqKm(change, null) : 0,
        reliable,
        ...(shifted ? { note: 'Whole tile changed brightness between the passes (haze or smoke) — pass-to-pass loss ignored' }
          : change && !reliable ? { note: 'Too little of the tile was clear in both passes' } : {}),
      };
    }

    // Radar: sees through cloud; 12-day revisit
    const radarStack = await radarPromise;
    const radar = radarStack ? await safe('radarChange', errors, async () => analyzeRadarChange(radarStack, series.extentKm)) : null;
    const opticalAvailable = !!landChange || !!recent?.reliable;

    stage(4, 'recentAndRadar');
    const [osm, fires, terrain, rainfall, exposure, protectedAreas] = await contextPromise;
    const isro = await isroPromise;

    // YOLO growth: T0 against the LARGEST earlier detection (year-ago, T-60, T-30).
    // The model flickers between dates (a mine pit can vanish in one image), so
    // comparing against a single date would report the whole pit as "new".
    const frameArea = (f: Frame | null | undefined) =>
      f?.status === 'ok' ? f.detections.reduce((sum, d) => sum + d.area_sqkm, 0) : null;
    const earlier = [baseline, ...frames.slice(1)].map(frameArea).filter((a): a is number => a != null);
    const reference = earlier.length ? Math.max(...earlier) : null;
    const yoloGrowthSqKm = areas[0] != null && reference != null ? Math.max(0, areas[0] - reference) : null;

    const drivers = inferDrivers({
      landChange,
      yoloGrowthSqKm,
      landuse: osm?.landuse ?? [],
      isroClasses: isro?.classes ?? [],
      fires: fires?.hotspots ?? [],
      radarLossSqKm: opticalAvailable ? null : radar?.lossSqKm ?? null,
    });
    const lostSqKm = lostAreaSqKm(landChange, yoloGrowthSqKm, opticalAvailable ? null : radar?.lossSqKm ?? null);

    // Legal check: overlay every changed pixel (year-over-year ∪ pass-to-pass) on the boundaries
    const [wdpaBounds, userBounds] = await boundariesPromise;
    const grid = landChangeDetailed ?? recentDetailed;
    let legal: LegalAssessment | null = null;
    if (grid) {
      const labels = new Uint8Array(grid.labels);
      if (landChangeDetailed && recentDetailed && recent?.reliable && recentDetailed.labels.length === labels.length) {
        recentDetailed.labels.forEach((v, i) => { if (v && !labels[i]) labels[i] = v; });
      }
      legal = assessLegality({
        labels, width: grid.width, height: grid.height, bbox: series.bbox,
        pixelAreaSqKm: grid.result.pixelAreaSqKm,
        boundaries: [...(wdpaBounds ?? []), ...(userBounds ?? [])],
        recordedForest: (isro?.classes ?? []).some((c) => /forest/i.test(c.level1)),
        extractive: drivers.some((d) => d.type === 'mining' || d.type === 'industrial'),
      });
    }
    const corroborated = yoloCorroborated(landChange);
    const biomass = await biomassPromise;
    const carbon = estimateCarbon(lostSqKm, undefined, biomass ? { tcPerHa: biomass.totalTcPerHa, source: biomass.source } : null);

    // Settlements below the AOI are the ones exposed to run-off and debris
    let downstream: string[] = [];
    if (exposure?.places.length && terrain && ctx.elevations) {
      const places = exposure.places.slice(0, 100);
      const elev = await safe('elevations', errors, () => ctx.elevations!(places), ctxLimit);
      if (elev) downstream = places.filter((_, i) => elev[i] < terrain.centreElevationM - 20).map((p) => p.name);
    }
    const extentSqKm = series.extentKm.width * series.extentKm.height;
    const risk = terrain || rainfall
      ? assessRisk({
          meanSlopeDeg: terrain?.meanSlopeDeg ?? null,
          maxSlopeDeg: terrain?.maxSlopeDeg ?? null,
          past7dRainMm: rainfall?.past7dMm ?? null,
          next3dRainMm: rainfall?.next3dMm ?? null,
          lossShare: extentSqKm ? Math.min(1, lostSqKm / extentSqKm) : 0,
          downstreamPlaces: downstream,
          rivers: exposure?.rivers ?? [],
        })
      : null;

    const { priority, reasons } = computePriority({
      trend, drivers, protectedAreas: protectedAreas ?? [], yoloCorroborated: corroborated,
      recent: recent?.reliable ? { lostSqKm: recent.lostSqKm, from: recent.previous.date, to: recent.latest.date, gapDays: recent.gapDays } : null,
      radarLossSqKm: radar?.lossSqKm ?? null,
      opticalAvailable,
      legal,
    });

    const confidence = scoreConfidence({
      landChange,
      recent: recent ? { reliable: recent.reliable, lostSqKm: recent.lostSqKm } : null,
      radarLossSqKm: radar?.lossSqKm ?? null,
      yoloGrowthSqKm,
      yoloCorroborated: corroborated,
      fireCount: fires?.hotspots.length ?? 0,
      drivers,
      previousLostSqKm: await previousLossPromise,
      phenologyFiltered,
      referenceApplied: !!landcoverRef && !!landChange,
      validShare: landChange?.validShare ?? null,
    });
    timings.context = Date.now() - mark;
    timings.total = Date.now() - startedAt;

    const record: AreaRecord = {
      ...base,
      status: 'done',
      satellite: series.satellite,
      areas,
      timestamps: frames.map((f) => f.date),
      frames,
      ...(baseline ? { baseline } : {}),
      trend,
      alert: priority === 'critical' || priority === 'high',
      landChange,
      lostSqKm,
      yoloGrowthSqKm,
      yoloCorroborated: corroborated,
      recent,
      radar,
      legal,
      isro,
      osm,
      protectedAreas,
      fires,
      drivers,
      carbon,
      risk,
      priority,
      priorityReasons: reasons,
      ...(Object.keys(errors).length ? { sourceErrors: errors } : {}),
      bbox: series.bbox,
      extentKm: series.extentKm,
      seasonal,
      landcover: landcoverRef ? { sources: landcoverRef.sources, forestShare: landcoverRef.forestShare, agriUrbanShare: landcoverRef.agriUrbanShare } : null,
      biomass,
      confidence,
      timings,
      updatedAt: now(),
    };
    await deps.store.setAreaHistory(job.aoi_id, record);

    console.log(
      `[Worker] ${job.aoi_id} done — areas ` +
      areas.map((a) => (a == null ? 'n/a' : a.toFixed(4))).join(' / ') +
      ` km² → ${trend}, priority ${priority}, confidence ${confidence.score} (${confidence.confirmation}), ${(timings.total / 1000).toFixed(1)} s` +
      (drivers.length ? `, drivers: ${drivers.map((d) => d.type).join(', ')}` : '') +
      (recent ? `, pass-to-pass ${recent.previous.date}→${recent.latest.date}: ${(recent.lostSqKm * 100).toFixed(2)} ha` : '') +
      (radar ? `, radar ${(radar.lossSqKm * 100).toFixed(2)} ha` : '') +
      (legal ? `, legal: ${legal.verdict}` : '')
    );
    if (record.alert) {
      console.log(`\x1b[31m[ALERT] ${priority.toUpperCase()} in AOI ${job.aoi_id}: ${reasons.join('; ')}\x1b[0m`);
    }

    if (deps.afterScan) {
      try { await deps.afterScan(record); } catch (err) { console.error(`[Worker] afterScan failed for ${job.aoi_id}:`, err); }
    }
    return record;
  } catch (err) {
    const message = (err as Error)?.message ?? String(err);
    console.error(`[Worker] ${job.aoi_id} failed: ${message}`);
    const record: AreaRecord = { ...base, status: 'failed', error: message, updatedAt: now() };
    try {
      await deps.store.setAreaHistory(job.aoi_id, record);
    } catch (storeErr) {
      console.error(`[Worker] Could not record failure for ${job.aoi_id}:`, storeErr);
    }
    // Failures go through afterScan too, so the watch records the attempt and backs off
    if (deps.afterScan) {
      try { await deps.afterScan(record); } catch (e) { console.error(`[Worker] afterScan failed for ${job.aoi_id}:`, e); }
    }
    return record;
  }
}
