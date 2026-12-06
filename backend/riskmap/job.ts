import type { Store } from '../store';
import type { HttpClient } from '../data_fetcher/sentinel_fetcher';
import type { SharedCache } from '../distributed/shared_cache';
import { fetchCover, fetchDem, fetchOptical, fetchOsm, rasterizeOsm, type GridSpec, type Optical, type OsmAccess } from './layers';
import { paddedGrid, partOutline } from './plan';
import { gridStats, scorePart } from './score';
import { encodeGrid } from './codec';
import { gridKey, rankAndStore } from './rank';
import { liveRadar, radarCheck, type RadarSource, type TriggerCandidate } from './triggers';
import type { PartSources, RiskForest, RiskPartPlan, RiskPartState } from './model';

// ---------------------------------------------------------------------------
// The Kafka worker's jobs (topic risk-map-jobs, one at a time so Planetary
// Computer isn't flooded):
//   map    fetch one part's layers, score its 30 m cells, store the grid and
//          re-rank the forest
//   radar  compare the newest Sentinel-1 pass with the previous one from the
//          same orbit, near the forest's top-1 % cells
// Kafka delivers at least once, so each job id is claimed once (Redis). A job
// never throws: a part always ends "ready" or "failed" with the reason, so the
// dashboard always reaches a final state (CLAUDE.md Error Log).
// ---------------------------------------------------------------------------

export interface RiskJob { jobId: string; kind: 'map' | 'radar'; forestId: string; partId: string }

export const JOB_CLAIM_SECONDS = 6 * 3600;

export interface LayerSource {
  dem(g: GridSpec): Promise<{ z: Float32Array; valid: Uint8Array; source: string }>;
  optical(g: GridSpec, now: Date): Promise<Optical | null>;
  cover(g: GridSpec): Promise<{ values: Uint8Array; source: string }>;
  osm(g: GridSpec): Promise<OsmAccess>;
}

/** The real layers. Use a retrying http WITHOUT the crop cache: these crops are big (Error Log: a 310 MB Redis dump). */
export function liveLayers(http: HttpClient, cache?: SharedCache | null): LayerSource {
  return {
    dem: (g) => fetchDem(g, http),
    optical: (g, now) => fetchOptical(g, now, http),
    cover: (g) => fetchCover(g, http),
    osm: (g) => fetchOsm(g, http, cache),
  };
}

export interface RiskJobDeps {
  store: Store;
  layers: LayerSource;
  radar?: RadarSource;
  publishTrigger?: (c: TriggerCandidate) => Promise<void>;
  topShare: number;
  now?: () => Date;
  log?: Pick<Console, 'log' | 'warn'>;
}

const errorText = (err: unknown) => ((err as Error)?.message ?? String(err)).slice(0, 300);

/** Maps one part. Returns its final state (also stored). */
export async function mapPart(forest: RiskForest, plan: RiskPartPlan, deps: RiskJobDeps): Promise<RiskPartState> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? console;
  const started = now();
  const before = (await deps.store.getRiskPart(plan.id)) ?? { id: plan.id, forestId: forest.id, status: 'queued' as const };
  await deps.store.saveRiskPart({ ...before, status: 'mapping', startedAt: started.toISOString(), error: undefined });
  try {
    const g = paddedGrid(forest, plan);
    const [dem, cover, optical, osm] = await Promise.allSettled([
      deps.layers.dem(g), deps.layers.cover(g), deps.layers.optical(g, started), deps.layers.osm(g),
    ]);
    if (dem.status === 'rejected') throw new Error(`Elevation: ${errorText(dem.reason)}`);
    if (cover.status === 'rejected') throw new Error(`Land cover: ${errorText(cover.reason)}`);
    const notes: string[] = [];
    const opt = optical.status === 'fulfilled' ? optical.value : null;
    if (optical.status === 'rejected') notes.push(`Sentinel-2 failed (${errorText(optical.reason)}): canopy and open water were not checked`);
    else if (!opt) notes.push('No Sentinel-2 scene in the last 90 days: canopy and open water were not checked');
    const roads = osm.status === 'fulfilled' ? rasterizeOsm(osm.value, g) : null;
    if (osm.status === 'rejected') notes.push('OpenStreetMap was unavailable: access uses forest edges and built-up land only (roads and villages left out)');

    const grid = scorePart({
      width: g.width, height: g.height, pad: g.pad, innerWidth: plan.width, innerHeight: plan.height,
      z: dem.value.z, demValid: dem.value.valid, cover: cover.value.values,
      ndvi: opt?.ndvi ?? null, ndwi: opt?.ndwi ?? null, clear: opt?.clear ?? null,
      roads: roads?.roads ?? null, villages: roads?.villages ?? null,
      outline: partOutline(forest, plan),
    });
    const stats = gridStats(grid);
    if (opt && stats.scored && stats.clearShare < 0.5) {
      notes.push(`Sentinel-2 (${opt.scene.date}) saw only ${Math.round(stats.clearShare * 100)}% of the cells clearly: canopy and open water are missing under the clouds`);
    }
    if (!stats.scored) notes.push('No natural land with elevation data in this part (fields, villages, water or outside the outline)');
    const sources: PartSources = {
      dem: dem.value.source,
      sentinel2: opt ? { sceneId: opt.scene.sceneId, date: opt.scene.date, clearShare: Number(stats.clearShare.toFixed(3)) } : null,
      worldcover: cover.value.source,
      osm: osm.status === 'fulfilled'
        ? { ok: true, roads: osm.value.roads.length, villages: osm.value.villages.length + osm.value.residential.length }
        : { ok: false, roads: 0, villages: 0, error: errorText(osm.reason).slice(0, 160) },
      notes,
    };
    await deps.store.setRiskBlob(gridKey(plan.id), encodeGrid(grid));
    const done = now();
    const state: RiskPartState = {
      ...before, id: plan.id, forestId: forest.id, status: 'ready',
      startedAt: started.toISOString(), mappedAt: done.toISOString(), failures: 0, error: undefined, failedAt: undefined,
      sources, stats: { ...stats, clearShare: Number(stats.clearShare.toFixed(3)), seconds: Math.round((done.getTime() - started.getTime()) / 1000) },
    };
    await deps.store.saveRiskPart(state);
    await rankAndStore(deps.store, forest.id, { topShare: deps.topShare, now: done });
    log.log(`[RiskMap] ${forest.name} · ${plan.id}: ${stats.scored} cells scored, ${stats.target} at 80+ (${state.stats!.seconds} s)`);
    return state;
  } catch (err) {
    const state: RiskPartState = {
      ...before, id: plan.id, forestId: forest.id, status: 'failed',
      failedAt: now().toISOString(), error: errorText(err), failures: (before.failures ?? 0) + 1,
    };
    await deps.store.saveRiskPart(state).catch(() => {});
    log.warn(`[RiskMap] ${forest.name} · ${plan.id} not mapped: ${state.error}`);
    return state;
  }
}

/** Runs one Kafka job. Never throws. */
export async function processRiskJob(job: RiskJob, deps: RiskJobDeps): Promise<'done' | 'failed' | 'skipped' | 'duplicate'> {
  const log = deps.log ?? console;
  try {
    if (!job?.jobId || !job.forestId || !job.partId) return 'skipped';
    if (!(await deps.store.claimJob(`riskmap:${job.jobId}`, JOB_CLAIM_SECONDS))) return 'duplicate';
    const forest = await deps.store.getRiskForest(job.forestId);
    const plan = forest?.parts.find((p) => p.id === job.partId);
    if (!forest || forest.removedAt || !plan) return 'skipped';
    if (job.kind === 'radar') {
      const state = await deps.store.getRiskPart(plan.id);
      if (!state || state.status !== 'ready' || !deps.radar || !deps.publishTrigger) return 'skipped';
      const radar = await radarCheck(forest, plan, state, { ...deps, radar: deps.radar, publishTrigger: deps.publishTrigger });
      const latest = (await deps.store.getRiskPart(plan.id)) ?? state;
      await deps.store.saveRiskPart({ ...latest, radar });
      return radar.error ? 'failed' : 'done';
    }
    const state = await mapPart(forest, plan, deps);
    return state.status === 'ready' ? 'done' : 'failed';
  } catch (err) {
    log.warn(`[RiskMap] Job ${job?.jobId} failed: ${errorText(err)}`);
    return 'failed';
  }
}

export { liveRadar };
