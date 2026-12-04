import 'dotenv/config';
import axios from 'axios';
import jpeg from 'jpeg-js';
import { processMonitoringJob, type AreaRecord } from '../backend/pipeline';
import { MemorySharedCache, cachingHttp, memo, cacheStats } from '../backend/distributed/shared_cache';
import {
  fetchTimeseriesImages, fetchBands, findRecentClearPair, fetchNdviSeries, DEFAULT_AOI_SIZE_KM, type Coords,
} from '../backend/data_fetcher/sentinel_fetcher';
import { fetchRadarStack } from '../backend/data_fetcher/sentinel1_fetcher';
import { detectDeforestationSegments, getRoboflowApiKey } from '../backend/ai/yolo_engine';
import { getIsroContext } from '../backend/sources/bhuvan';
import { getOsmContext, getExposureContext } from '../backend/sources/overpass';
import { getTerrain, getRainfall } from '../backend/sources/openmeteo';
import { getProtectedAreas, getProtectedBoundaries } from '../backend/sources/wdpa';
import { getLandcoverReference } from '../backend/sources/landcover';
import { getBiomassCarbon } from '../backend/sources/biomass';

// ---------------------------------------------------------------------------
// Live end-to-end check against the real services (no Kafka/Redis needed).
// Unit tests use fakes; this catches what they can't — blank imagery, a
// changed API, a dead mirror — before a demo does.
//
//   npm run smoke                              # coordinates of your choice:
//   npm run smoke -- 15.0583,76.6271 13.2,75.3
//
// Without coordinates it scans the areas on the Redis watchlist (if Redis is
// up). Each area is scanned twice: the second run must be faster (cache).
// ---------------------------------------------------------------------------

const BAND_SIZE_PX = Math.round((DEFAULT_AOI_SIZE_KM * 1000) / 10);
const BUDGET_MS = Number(process.env.SMOKE_BUDGET_MS) || 60000;

interface Check { name: string; ok: boolean; detail: string; warnOnly?: boolean; }

function uniqueColours(b64: string): number {
  const img = jpeg.decode(Buffer.from(b64, 'base64'), { useTArray: true });
  const seen = new Set<number>();
  for (let i = 0; i < img.data.length; i += 4 * 7) seen.add((img.data[i] >> 3 << 10) | (img.data[i + 1] >> 3 << 5) | (img.data[i + 2] >> 3));
  return seen.size;
}

async function targets(): Promise<{ name: string; coords: Coords }[]> {
  const args = process.argv.slice(2).filter((a) => /^-?\d+(\.\d+)?,-?\d+(\.\d+)?$/.test(a));
  if (args.length) return args.map((a) => { const [lat, lng] = a.split(',').map(Number); return { name: a, coords: { lat, lng } }; });
  try {
    const { RedisWatcherState } = await import('../backend/distributed/redis_wrapper');
    const store = new RedisWatcherState();
    const watches = await Promise.race([store.listWatches(), new Promise<never>((_, r) => setTimeout(() => r(new Error('Redis timeout')), 3000))]);
    await store.quit();
    if (watches.length) return watches.slice(0, 3).map((w) => ({ name: w.name, coords: w.coords }));
  } catch { /* no Redis — fall through */ }
  console.error('Give coordinates, e.g.  npm run smoke -- 15.0583,76.6271');
  process.exit(2);
}

async function main() {
  let detect: typeof detectDeforestationSegments;
  try {
    getRoboflowApiKey();
    detect = detectDeforestationSegments;
  } catch {
    console.warn('⚠  ROBOFLOW_API_KEY not set — YOLO step stubbed (no detections). Everything else is live.\n');
    detect = async () => [];
  }
  const cache = new MemorySharedCache();
  const http = cachingHttp(axios, cache);
  const ctxMemo = <A extends unknown[], T>(ns: string, fn: (...a: A) => Promise<T>) => memo(cache, ns, 3600, fn);
  const deps = {
    fetchTimeseries: (c: Coords) => fetchTimeseriesImages(c, {}, http),
    detect: memo(cache, 'yolo', 3600, detect),
    fetchBands: (id: string, bbox: any) => fetchBands(id, bbox, BAND_SIZE_PX, http),
    fetchRecentPair: (c: Coords) => findRecentClearPair(c, {}, http),
    fetchRadar: (c: Coords) => fetchRadarStack(c, {}, http),
    fetchLandcover: (c: Coords, bbox: any, size: number) => getLandcoverReference(c, bbox, size, http),
    fetchNdviSeries: (c: Coords) => fetchNdviSeries(c, {}, http),
    fetchBiomass: (bbox: any) => getBiomassCarbon(bbox, http),
    bandSizePx: BAND_SIZE_PX,
    store: { setAreaHistory: async () => {} },
    context: {
      isro: ctxMemo('isro', getIsroContext),
      protectedAreas: ctxMemo('wdpa', (c: Coords) => getProtectedAreas(c)),
      osm: ctxMemo('osm', (c: Coords) => getOsmContext(c)),
      exposure: ctxMemo('exposure', (c: Coords) => getExposureContext(c)),
      terrain: ctxMemo('terrain', (c: Coords) => getTerrain(c)),
      rainfall: ctxMemo('rain', (c: Coords) => getRainfall(c)),
      protectedBoundaries: ctxMemo('wdpab', (b: any) => getProtectedBoundaries(b)),
    },
  };

  let failed = 0;
  for (const t of await targets()) {
    console.log(`━━ ${t.name} (${t.coords.lat}, ${t.coords.lng})`);
    const t1 = Date.now();
    const rec: AreaRecord = await processMonitoringJob({ aoi_id: 'smoke', coords: t.coords }, deps);
    const cold = Date.now() - t1;
    const t2 = Date.now();
    await processMonitoringJob({ aoi_id: 'smoke', coords: t.coords }, deps);
    const warm = Date.now() - t2;

    const checks: Check[] = [];
    checks.push({ name: 'scan finished', ok: rec.status === 'done', detail: rec.error ?? rec.status });
    if (rec.status === 'done') {
      const okFrames = (rec.frames ?? []).filter((f) => f.status === 'ok');
      checks.push({ name: 'clear Sentinel-2 windows', ok: okFrames.length >= 1, detail: `${okFrames.length}/3 windows clear` });
      const t0 = rec.frames?.find((f) => f.imageBase64);
      const colours = t0?.imageBase64 ? uniqueColours(t0.imageBase64) : 0;
      checks.push({ name: 'imagery is not a flat colour', ok: colours > 50, detail: `${colours} distinct colours in ${t0?.label ?? '—'}` });
      checks.push({ name: 'year-over-year change computed', ok: !!rec.landChange, detail: rec.landChange ? `${Math.round(rec.landChange.validShare * 100)}% clear in both` : rec.sourceErrors?.landChange ?? 'no clear pair', warnOnly: !okFrames.length });
      checks.push({ name: 'independent land-cover mask', ok: !!rec.landcover, detail: rec.landcover?.sources.join(' + ') ?? rec.sourceErrors?.landcover ?? 'missing' });
      checks.push({ name: 'seasonal NDVI history', ok: (rec.seasonal?.points.length ?? 0) >= 6, detail: rec.seasonal ? `${rec.seasonal.points.length} months · ${rec.seasonal.note}` : rec.sourceErrors?.ndviSeries ?? 'missing' });
      checks.push({ name: 'local biomass carbon', ok: rec.carbon?.basis === 'local', detail: rec.biomass ? `${rec.biomass.totalTcPerHa.toFixed(1)} t C/ha` : rec.sourceErrors?.biomass ?? 'missing' });
      checks.push({ name: 'OpenStreetMap context', ok: !!rec.osm, detail: rec.sourceErrors?.osm ?? `${rec.osm?.landuse.length ?? 0} mapped features`, warnOnly: true });
      checks.push({ name: `cold scan under ${BUDGET_MS / 1000} s`, ok: cold <= BUDGET_MS, detail: `${(cold / 1000).toFixed(1)} s` });
      checks.push({ name: 'cached rescan faster', ok: warm < cold, detail: `${(warm / 1000).toFixed(1)} s` });
    }
    for (const c of checks) {
      const mark = c.ok ? '✓' : c.warnOnly ? '⚠' : '✗';
      if (!c.ok && !c.warnOnly) failed++;
      console.log(`  ${mark} ${c.name.padEnd(34)} ${c.detail}`);
    }
    if (rec.status === 'done') {
      console.log(`  → priority ${rec.priority} · loss ${((rec.lostSqKm ?? 0) * 100).toFixed(2)} ha · confidence ${rec.confidence?.score} (${rec.confidence?.confirmation})`);
      console.log(`  → stages ${Object.entries(rec.timings ?? {}).map(([k, v]) => `${k} ${(v / 1000).toFixed(1)}s`).join(' · ')}`);
      if (rec.landChange?.excluded?.length) console.log(`  → filtered: ${rec.landChange.excluded.map((e) => `${(e.sqKm * 100).toFixed(2)} ha (${e.reason.split(' (')[0]})`).join('; ')}`);
      if (rec.sourceErrors) console.log(`  → partial: ${Object.keys(rec.sourceErrors).join(', ')}`);
    }
  }
  console.log(`\ncache: ${Object.entries(cacheStats).map(([k, v]) => `${k} ${v.hits}/${v.hits + v.misses}`).join(' · ')}`);
  console.log(failed ? `\n${failed} check(s) failed` : '\nAll checks passed');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
