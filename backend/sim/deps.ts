import type { AreaRecord, ContextSources, PipelineDeps } from '../pipeline';
import type { AlertEvent } from '../store';
import {
  bboxAround, DEFAULT_MAX_CLOUD_FRACTION,
  type BandStack, type RecentPair, type TimeseriesResult, type TimeWindow, type WindowResult,
} from '../data_fetcher/sentinel_fetcher';
import type { RadarStack, S1Scene } from '../data_fetcher/sentinel1_fetcher';
import { PASS_DAYS, TILE_KM, lossHa, type SimPassSummary, type SimSessionInfo, type World } from './model';
import { parseSceneDay, sceneIdFor, sessionDate, sessionWorld0, worldOnDay } from './session';
import { synthBackscatter, synthBands, synthLandcover, synthNdviSeries, synthTrueColor } from './synth';

// ---------------------------------------------------------------------------
// PipelineDeps for a simulated satellite pass.
//
// Only the IMAGERY is simulated: every Sentinel-2 window, the pass-to-pass
// pair, the Sentinel-1 stack, the land-cover reference and the NDVI history
// answer with the simulated forest as it was on that window's date. Everything
// that judges the imagery is the real thing: protected areas and boundaries
// (WDPA), uploaded leases, ISRO context, biomass, the spectral and radar rules,
// the legal check, priority, confidence, alert evaluation and the notifier.
//
//   T-365, T-60, T-30, PREVIOUS  → the forest before this pass's cuts
//   T0, LATEST                   → the forest at the pass (cuts included)
//
// Record timestamps use the real clock; scene dates use the sim calendar.
// ---------------------------------------------------------------------------

/** Share of the tile under cloud on a "monsoon" pass. */
export const CLOUDY_FRACTION = 0.85;
/** Sentinel-1 passes relative to the Sentinel-2 pass (days before): latest, then same-orbit references (12-day repeat). */
const S1_LATEST_OFFSET = 1;
const S1_REFERENCE_OFFSETS = [13, 25];
const S1_ORBIT = 63;

export interface SimPipelineReal {
  store: PipelineDeps['store'];
  context?: ContextSources;
  fetchBiomass?: PipelineDeps['fetchBiomass'];
  previousLoss?: PipelineDeps['previousLoss'];
  onProgress?: PipelineDeps['onProgress'];
  /** The real after-scan step (alert evaluation + publishing); returns the events it raised. */
  afterScan?: (record: AreaRecord) => Promise<AlertEvent[] | void>;
}

export interface SimPassOptions {
  /** Monsoon pass: no clear optical image (newest pass cloudy, no clear pair); radar still sees the ground. */
  cloudy?: boolean;
  /** Receives the alert events raised by this pass. */
  onEvents?: (events: AlertEvent[]) => void;
}

export function buildSimDeps(s: SimSessionInfo, real: SimPipelineReal, opts: SimPassOptions = {}): PipelineDeps {
  const bbox = bboxAround(s.coords, TILE_KM);
  const passDay = s.clockDay;
  const cloudsOn = (day: number) => (opts.cloudy && day === passDay ? CLOUDY_FRACTION : 0);

  const worlds = new Map<number, World>();
  const world = (day: number) => {
    if (!worlds.has(day)) worlds.set(day, worldOnDay(s, day));
    return worlds.get(day)!;
  };
  const bandCache = new Map<number, BandStack>();
  const bands = (day: number) => {
    if (!bandCache.has(day)) bandCache.set(day, synthBands(world(day), { seed: sceneIdFor(s, day), cloudFraction: cloudsOn(day) }));
    return bandCache.get(day)!;
  };

  const window = (label: TimeWindow['label'], day: number, spanDays = 30): WindowResult => {
    const cloudFraction = cloudsOn(day);
    const clear = cloudFraction <= DEFAULT_MAX_CLOUD_FRACTION;
    return {
      label,
      windowStart: sessionDate(s, day - spanDays),
      windowEnd: sessionDate(s, day),
      status: clear ? 'ok' : 'no_data',
      date: sessionDate(s, day),
      sceneId: sceneIdFor(s, day),
      cloudFraction,
      imageBase64: synthTrueColor(bands(day)),
      ...(clear ? {} : { reason: `Clouds cover ${Math.round(cloudFraction * 100)}% of the tile (monsoon pass)` }),
    };
  };

  const s1Scene = (day: number): S1Scene => ({
    id: `sim-s1-${s.id}-${day}`, datetime: `${sessionDate(s, day)}T00:45:00Z`, orbitState: 'descending', relativeOrbit: S1_ORBIT,
  });
  const s1 = (day: number) => ({ scene: s1Scene(day), data: synthBackscatter(world(day), { seed: `${s.id}:s1:${day}` }) });

  return {
    fetchTimeseries: async (): Promise<TimeseriesResult> => ({
      satellite: 'Simulation · synthetic Sentinel-2 L2A from the forest simulator',
      bbox,
      extentKm: { width: TILE_KM, height: TILE_KM },
      imageSize: 512,
      windows: [window('T0', passDay), window('T-30', passDay - 30), window('T-60', passDay - 60)],
      baseline: window('T-365', passDay - 365),
    }),
    // YOLO is never run on synthetic pictures — the spectral and radar rules judge them
    detect: async () => [],
    fetchBands: async (sceneId) => bands(parseSceneDay(s, sceneId)),
    fetchRecentPair: async (): Promise<RecentPair | null> => {
      // Monsoon: weeks of cloud, so (like the real fetcher) no two clear passes to compare
      if (opts.cloudy) return null;
      return { latest: window('LATEST', passDay, PASS_DAYS), previous: window('PREVIOUS', passDay - PASS_DAYS, PASS_DAYS), gapDays: PASS_DAYS };
    },
    fetchRadar: async (): Promise<RadarStack> => ({
      latest: s1(passDay - S1_LATEST_OFFSET),
      references: S1_REFERENCE_OFFSETS.map((d) => s1(passDay - d)),
    }),
    fetchLandcover: async (_coords, _bbox, size) => synthLandcover(sessionWorld0(s), size),
    fetchNdviSeries: async () => synthNdviSeries(world(passDay), sessionDate(s, passDay), s.seed),
    fetchBiomass: real.fetchBiomass,
    previousLoss: real.previousLoss,
    bandSizePx: 128,
    onProgress: real.onProgress,
    store: real.store,
    context: real.context,
    afterScan: async (record) => {
      const events = (await real.afterScan?.(record)) || [];
      opts.onEvents?.(events);
    },
  };
}

const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;

/** What the simulator shows after a pass: the real pipeline's verdict next to the ground truth. */
export function summarizePass(s: SimSessionInfo, record: AreaRecord, events: AlertEvent[], cloudy = false): SimPassSummary {
  return {
    day: s.clockDay,
    date: sessionDate(s, s.clockDay),
    status: record.status === 'done' ? 'done' : 'failed',
    ...(record.error ? { error: record.error } : {}),
    ...(cloudy ? { cloudy: true } : {}),
    priority: record.priority ?? null,
    priorityReasons: record.priorityReasons ?? [],
    drivers: (record.drivers ?? []).map((d) => ({ type: d.type, label: d.label, areaHa: round(d.area_sqkm * 100), confidence: d.confidence })),
    legal: record.legal ? { verdict: record.legal.verdict, headline: record.legal.headline } : null,
    confidence: record.confidence
      ? { score: record.confidence.score, confirmation: record.confidence.confirmation, signals: record.confidence.signals } : null,
    lostHa: round((record.lostSqKm ?? 0) * 100),
    recentLostHa: record.recent ? round(record.recent.lostSqKm * 100) : null,
    radarLossHa: record.radar ? round(record.radar.lossSqKm * 100) : null,
    co2Tonnes: record.carbon ? Math.round(record.carbon.co2Tonnes) : null,
    canopyLostHa: round(lossHa(sessionWorld0(s), worldOnDay(s, s.clockDay)).total),
    alerts: events.map((e) => ({ id: e.id, type: e.type, severity: e.severity, title: e.title })),
  };
}
