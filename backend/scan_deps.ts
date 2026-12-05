import axios from 'axios';
import type { ContextSources, PipelineDeps, AreaRecord } from './pipeline';
import { cachingHttp, memo, pointKey, sha1, type SharedCache } from './distributed/shared_cache';
import { retryingHttp } from './distributed/retry_http';
import {
  fetchTimeseriesImages, fetchBands, findRecentClearPair, fetchNdviSeries, DEFAULT_AOI_SIZE_KM,
  type HttpClient,
} from './data_fetcher/sentinel_fetcher';
import { fetchRadarStack } from './data_fetcher/sentinel1_fetcher';
import { detectDeforestationSegments } from './ai/yolo_engine';
import { getIsroContext, stateAt } from './sources/bhuvan';
import { getOsmContext, getExposureContext } from './sources/overpass';
import { getFireHotspots } from './sources/firms';
import { getTerrain, getRainfall, getElevations } from './sources/openmeteo';
import { getProtectedAreas, getProtectedBoundaries } from './sources/wdpa';
import { getLandcoverReference, coverAtPoint, findItem } from './sources/landcover';
import { getBiomassCarbon } from './sources/biomass';
import { onScanComplete } from './alerts/evaluate';
import type { AlertEvent, Store } from './store';

// ---------------------------------------------------------------------------
// The real scan dependencies in one place: the shared Redis cache, cached
// context lookups (ISRO, WDPA, OSM, terrain…), YOLO, the Sentinel fetchers
// and the after-scan step (metrics + alerting). Used by the Kafka scan worker,
// and by the forest simulator, which swaps only the imagery sources so that a
// simulated pass takes the same code path as a real scan.
// ---------------------------------------------------------------------------

/** Bands are 10 m/pixel natively → one pixel per 10 m of tile. */
export const BAND_SIZE_PX = Math.round((DEFAULT_AOI_SIZE_KM * 1000) / 10);
const DAY = 24 * 3600;

export interface ScanEnvironment {
  store: Store;
  /** Shared cache (Redis in production) for satellite crops and slow lookups. */
  cache: SharedCache;
  /** Publishes alert events (to the Kafka events topic in production). */
  publish: (event: AlertEvent) => Promise<void>;
  /** Plain HTTP client; defaults to axios. Responses are cached through `cache`. */
  http?: HttpClient;
}

export function buildScanDeps(env: ScanEnvironment) {
  const { store, cache, publish } = env;
  // Immutable satellite crops are cached; rate limits (429) and brief outages are retried with backoff
  const http: HttpClient = cachingHttp(retryingHttp(env.http ?? axios), cache);
  const lcItem = memo(cache, 'lcitem', 30 * DAY, (collection: string, c: { lat: number; lng: number }) => findItem(collection, c, http),
    (collection, c) => `${collection}|${pointKey(c, 2)}`);
  const detect = memo(cache, 'yolo', 30 * DAY, detectDeforestationSegments,
    (img, geom) => `${sha1(img)}|${JSON.stringify(geom)}`);
  const ctx = {
    isro: memo(cache, 'isro', 30 * DAY, getIsroContext, (c) => pointKey(c)),
    protectedAreas: memo(cache, 'wdpa', 30 * DAY, (c: { lat: number; lng: number }) => getProtectedAreas(c), (c) => pointKey(c)),
    protectedBoundaries: memo(cache, 'wdpab', 30 * DAY, (b: Parameters<typeof getProtectedBoundaries>[0]) => getProtectedBoundaries(b)),
    osm: memo(cache, 'osm', 7 * DAY, (c: { lat: number; lng: number }) => getOsmContext(c), (c) => pointKey(c)),
    exposure: memo(cache, 'exposure', 7 * DAY, (c: { lat: number; lng: number }) => getExposureContext(c), (c) => pointKey(c)),
    terrain: memo(cache, 'terrain', 30 * DAY, (c: { lat: number; lng: number }) => getTerrain(c), (c) => pointKey(c)),
    rainfall: memo(cache, 'rain', 3 * 3600, (c: { lat: number; lng: number }) => getRainfall(c), (c) => pointKey(c, 2)),
    elevations: memo(cache, 'elev', 30 * DAY, (p: { lat: number; lng: number }[]) => getElevations(p)),
    biomass: memo(cache, 'biomass', 365 * DAY, (b: Parameters<typeof getBiomassCarbon>[0]) => getBiomassCarbon(b, http)),
    coverAt: memo(cache, 'cover', 30 * DAY, (c: { lat: number; lng: number }) => coverAtPoint(c, http, lcItem), (c) => pointKey(c)),
    stateAt: memo(cache, 'state', 365 * DAY, (c: { lat: number; lng: number }) => stateAt(c), (c) => pointKey(c, 2)),
  };

  /** Context sources for the pipeline (where it is, what is protected, what is mapped). */
  const context: ContextSources = {
    isro: (coords, corners) => ctx.isro(coords, corners),
    protectedAreas: ctx.protectedAreas,
    osm: ctx.osm,
    fires: (coords) => getFireHotspots(coords),
    terrain: ctx.terrain,
    rainfall: ctx.rainfall,
    exposure: ctx.exposure,
    elevations: ctx.elevations,
    protectedBoundaries: ctx.protectedBoundaries,
    // Monitoring areas (Autopilot divisions/ranges) say where to look, not what is legal
    userBoundaries: async (bbox) => (await store.boundariesIn(bbox)).filter((b) => b.kind !== 'monitoring_area'),
  };

  /**
   * After every scan: System-page metrics (real scans only), then alert
   * evaluation and publishing. Returns the alert events raised.
   */
  const afterScan = async (record: AreaRecord, started: number): Promise<AlertEvent[]> => {
    if (!record.simulation) {
      const ms = record.timings?.total ?? Date.now() - started;
      const status = record.status === 'done' ? 'done' : 'failed';
      await Promise.all([
        store.recordScanMetric({ aoi_id: record.aoi_id, at: new Date().toISOString(), status, ms, timings: record.timings, priority: record.priority }),
        store.incrCounter(status === 'done' ? 'scans_done' : 'scans_failed'),
      ]).catch((err) => console.warn('[Metrics] could not record scan:', err.message));
    }
    return onScanComplete(record, { store, publisher: { publish } });
  };

  /** Full real-imagery dependencies for one job (call per job: `started` times the scan). */
  const pipelineDeps = (): PipelineDeps => {
    const started = Date.now();
    return {
      fetchTimeseries: (coords) => fetchTimeseriesImages(coords, {}, http),
      detect,
      fetchBands: (sceneId, bbox) => fetchBands(sceneId, bbox, BAND_SIZE_PX, http),
      fetchRecentPair: (coords) => findRecentClearPair(coords, {}, http),
      fetchRadar: (coords) => fetchRadarStack(coords, {}, http),
      fetchLandcover: (coords, bbox, size) => getLandcoverReference(coords, bbox, size, http, lcItem),
      fetchNdviSeries: (coords) => fetchNdviSeries(coords, {}, http),
      fetchBiomass: (bbox) => ctx.biomass(bbox),
      previousLoss: async (id) => (await store.getScanSummaries(id, 1))[0]?.lostSqKm ?? null,
      bandSizePx: BAND_SIZE_PX,
      onProgress: (aoi_id, progress) => {
        void store.publishLive({ type: 'scan', aoi_id, status: 'processing', progress, at: new Date().toISOString() });
      },
      store,
      context,
      afterScan: async (record) => { await afterScan(record, started); },
    };
  };

  return { http, lcItem, detect, ctx, context, afterScan, pipelineDeps };
}

export type ScanDeps = ReturnType<typeof buildScanDeps>;
