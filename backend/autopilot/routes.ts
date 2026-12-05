import express from 'express';
import type { AppRoute } from '../app';
import type { Store } from '../store';
import type { BBox } from '../data_fetcher/sentinel_fetcher';
import { newJobId } from '../pipeline';
import { regionProgress, tileAoiId, REGION_TILE_KM, type Region, type RegionTile, type RegionTileJob } from '../regions';
import { getDistrict, listStates, searchDistricts, type District } from './districts';
import { AUTOPILOT_MAX_TILES, AUTOPILOT_MIN_FOREST, planDistrict, type CoverRaster, type DistrictPlan } from './plan';
import { AUTOPILOT_CHECK_MINUTES, autopilotSweep, type ImageItem } from './watch';
import type { RegionBounds } from '../regions';

// ---------------------------------------------------------------------------
// Autopilot API (AUTOPILOT_ENABLED, on by default).
//
//   GET  /api/districts/states          demo states with bundled district boundaries
//   GET  /api/districts?state=&q=       districts of a state (searchable, no geometry)
//   GET  /api/districts/:id             one district with its outline
//   POST /api/autopilot/plan  {districtId}             tiles, forest tiles, km², time
//   POST /api/autopilot       {districtId, keepWatching?}   (officer) start a run
//   GET  /api/autopilot/:id             progress + compact tile list
//
// A run is a region of kind "district": its forest tiles go on the existing
// region-tile-jobs topic, the existing region workers screen them, and flagged
// tiles become normal watches with full scans (up to AUTOPILOT_MAX_PROMOTIONS).
// ---------------------------------------------------------------------------

export const AUTOPILOT_MAX_PROMOTIONS = Number(process.env.AUTOPILOT_MAX_PROMOTIONS) || 25;
/** Plans are reused for this long, so "Start" doesn't fetch the land cover again. */
const PLAN_CACHE_MS = 30 * 60e3;

export interface AutopilotRouteDeps {
  store: Store;
  producer: { send: (message: any, topic?: string) => Promise<void>; sendMany?: (messages: any[], topic?: string) => Promise<void> };
  regionTopic?: string;
  /** Coarse land cover for the forest mask (ESA WorldCover in production). */
  fetchRasters?: (area: BBox) => Promise<CoverRaster[]>;
  /** New Sentinel-2 images over a district (Autopilot ON / Run now). */
  searchImages?: (bounds: RegionBounds, since: string) => Promise<ImageItem[]>;
  now?: () => Date;
  newId?: () => string;
}

/** Screening throughput of recent region runs (tiles per minute), if any finished. */
async function measuredTilesPerMinute(store: Store): Promise<number | null> {
  const regions = (await store.listRegions()).slice(0, 5);
  for (const r of regions) {
    const tiles = await store.getRegionTiles(r.id);
    if (tiles.length < 8 || tiles.some((t) => t.status === 'queued')) continue;
    const last = Math.max(...tiles.map((t) => Date.parse(t.updatedAt) || 0));
    const minutes = (last - Date.parse(r.createdAt)) / 60e3;
    if (minutes > 0.05) return tiles.length / minutes;
  }
  return null;
}

const districtInfo = (d: District) => ({ id: d.id, name: d.name, state: d.state });

export function autopilotRoutes(deps: AutopilotRouteDeps): AppRoute {
  return ({ officer, now: appNow }) => {
    const r = express.Router();
    const now = deps.now ?? appNow;
    const plans = new Map<string, { at: number; plan: Promise<DistrictPlan> }>();

    const planFor = (d: District): Promise<DistrictPlan> => {
      const key = `${d.id}|${AUTOPILOT_MIN_FOREST}`;
      const hit = plans.get(key);
      if (hit && Date.now() - hit.at < PLAN_CACHE_MS) return hit.plan;
      const plan = (async () => planDistrict({
        rings: d.rings,
        minForest: AUTOPILOT_MIN_FOREST,
        maxTiles: AUTOPILOT_MAX_TILES,
        fetchRasters: deps.fetchRasters ?? (async () => []),
        tilesPerMinute: await measuredTilesPerMinute(deps.store).catch(() => null),
      }))();
      plans.set(key, { at: Date.now(), plan });
      plan.catch(() => plans.delete(key)); // don't cache failures
      return plan;
    };

    /** A run of this district that still has tiles waiting to be screened. */
    const runningRunFor = async (districtId: string): Promise<Region | null> => {
      for (const reg of await deps.store.listRegions()) {
        if (reg.kind !== 'district' || reg.district?.id !== districtId) continue;
        if ((await deps.store.getRegionTiles(reg.id)).some((t) => t.status === 'queued')) return reg;
      }
      return null;
    };

    /** The area to watch: a bundled district, or an uploaded monitoring area (division / range). */
    const district = async (req: express.Request, res: express.Response): Promise<District | null> => {
      const boundaryId = typeof req.body?.boundaryId === 'string' ? req.body.boundaryId : '';
      if (boundaryId) {
        const b = (await deps.store.listBoundaries()).find((x) => x.id === boundaryId);
        if (!b) { res.status(404).json({ error: 'Boundary not found' }); return null; }
        if (b.kind !== 'monitoring_area') { res.status(400).json({ error: 'Only a monitoring area (division / range) can be watched by Autopilot' }); return null; }
        return { id: `boundary-${b.id}`, name: b.name, state: '', bbox: b.bbox, rings: b.rings };
      }
      const id = typeof req.body?.districtId === 'string' ? req.body.districtId : '';
      if (!id) { res.status(400).json({ error: 'districtId or boundaryId is required' }); return null; }
      const d = getDistrict(id);
      if (!d) { res.status(404).json({ error: 'District not found' }); return null; }
      return d;
    };

    r.get('/api/districts/states', (_req, res) => { res.json(listStates()); });

    r.get('/api/districts', (req, res) => {
      const state = typeof req.query.state === 'string' ? req.query.state : '';
      if (!state) { res.status(400).json({ error: 'state is required, e.g. /api/districts?state=Karnataka' }); return; }
      res.json(searchDistricts(state, typeof req.query.q === 'string' ? req.query.q : ''));
    });

    r.get('/api/districts/:id', (req, res) => {
      const d = getDistrict(req.params.id);
      if (!d) { res.status(404).json({ error: 'District not found' }); return; }
      res.json(d);
    });

    r.post('/api/autopilot/plan', async (req, res) => {
      const d = await district(req, res);
      if (!d) return;
      try {
        const p = await planFor(d);
        res.json({
          district: districtInfo(d), outline: d.rings,
          totalTiles: p.totalTiles, forestTiles: p.forestTiles, areaSqKm: Math.round(p.areaSqKm),
          minForest: p.minForest, landcover: p.landcover, estMinutes: p.estMinutes, tileKm: REGION_TILE_KM,
          maxTiles: AUTOPILOT_MAX_TILES,
        });
      } catch (err) {
        res.status(400).json({ error: (err as Error).message });
      }
    });

    r.post('/api/autopilot', officer, async (req, res) => {
      const d = await district(req, res);
      if (!d) return;
      // One run per district at a time (three parallel runs of one district drew HTTP 429s from Planetary Computer)
      const running = await runningRunFor(d.id);
      if (running) {
        res.status(409).json({ error: `Autopilot is already screening ${d.name} — open the running run`, regionId: running.id });
        return;
      }
      let p: DistrictPlan;
      try { p = await planFor(d); } catch (err) { res.status(400).json({ error: (err as Error).message }); return; }
      const created = now().toISOString();
      const id = deps.newId?.() ?? `reg_${Math.random().toString(36).slice(2, 10)}`;
      const region: Region = {
        id, kind: 'district', name: `Autopilot · ${[d.name, d.state].filter(Boolean).join(', ')}`,
        userId: typeof req.body?.userId === 'string' ? req.body.userId.slice(0, 64) : 'autopilot',
        bounds: p.bounds, rows: p.rows, cols: p.cols, tileKm: REGION_TILE_KM, tileCount: p.tiles.length, createdAt: created,
        district: districtInfo(d), outline: d.rings, maxPromotions: AUTOPILOT_MAX_PROMOTIONS,
        autopilot: {
          totalTiles: p.totalTiles, forestTiles: p.forestTiles, areaSqKm: Math.round(p.areaSqKm), minForest: p.minForest,
          landcover: p.landcover, keepWatching: req.body?.keepWatching !== false, // Autopilot ON unless asked not to
        },
      };
      try {
        await deps.store.saveRegion(region);
        const tiles: RegionTile[] = p.tiles.map((t) => ({
          regionId: id, index: t.index, row: t.row, col: t.col, center: t.center, bbox: t.bbox, status: 'queued', updatedAt: created,
          ...(t.forestMask ? { forestMask: t.forestMask } : {}),
        }));
        await deps.store.saveRegionTiles(id, tiles);
        const jobs: RegionTileJob[] = tiles.map((t) => ({ kind: 'region_tile', aoi_id: tileAoiId(id, t.index), regionId: id, index: t.index, jobId: newJobId(tileAoiId(id, t.index)) }));
        const topic = deps.regionTopic ?? 'region-tile-jobs';
        if (deps.producer.sendMany) await deps.producer.sendMany(jobs, topic);
        else for (const j of jobs) await deps.producer.send(j, topic);
        console.log(`[Autopilot] ${id}: ${d.name}, ${d.state} — ${tiles.length} forest tiles of ${p.totalTiles} queued`);
        res.json({ region, progress: regionProgress(tiles) });
      } catch (err) {
        res.status(503).json({ error: `Could not start Autopilot: ${(err as Error).message}` });
      }
    });

    /** Autopilot runs (newest first) with progress — the cards on the Watchlist and Dashboard. */
    r.get('/api/autopilot', async (_req, res) => {
      try {
        const runs = (await deps.store.listRegions()).filter((reg) => reg.kind === 'district').slice(0, 20);
        res.json(await Promise.all(runs.map(async (reg) => {
          const { outline: _o, ...region } = reg;
          const tiles = await deps.store.getRegionTiles(reg.id);
          return { region, progress: regionProgress(tiles), fullScans: tiles.filter((t) => t.aoi_id).length };
        })));
      } catch (err) {
        res.status(503).json({ error: (err as Error).message });
      }
    });

    /** Autopilot ON/OFF for a run: {keepWatching}. */
    r.patch('/api/autopilot/:id', officer, async (req, res) => {
      try {
        const region = await deps.store.getRegion(req.params.id);
        if (!region?.autopilot) { res.status(404).json({ error: 'Not found' }); return; }
        if (typeof req.body?.keepWatching !== 'boolean') { res.status(400).json({ error: 'keepWatching must be true or false' }); return; }
        const updated = { ...region, autopilot: { ...region.autopilot, keepWatching: req.body.keepWatching } };
        await deps.store.saveRegion(updated);
        res.json({ keepWatching: updated.autopilot.keepWatching, checkEveryMinutes: AUTOPILOT_CHECK_MINUTES });
      } catch (err) { res.status(503).json({ error: (err as Error).message }); }
    });

    /** "Run now": look for new images over this district at once. */
    r.post('/api/autopilot/:id/check', officer, async (req, res) => {
      if (!deps.searchImages) { res.status(503).json({ error: 'Image search is not configured' }); return; }
      try {
        const region = await deps.store.getRegion(req.params.id);
        if (!region?.autopilot) { res.status(404).json({ error: 'Not found' }); return; }
        const out = await autopilotSweep({
          store: deps.store, search: deps.searchImages, now,
          enqueue: (job) => deps.producer.send(job, deps.regionTopic ?? 'region-tile-jobs'),
          regionId: region.id, force: true,
        });
        if (!out.checked) { res.status(409).json({ error: 'The run is still screening — try again when it has finished' }); return; }
        res.json(out.runs[0]);
      } catch (err) { res.status(503).json({ error: (err as Error).message }); }
    });

    r.get('/api/autopilot/:id', async (req, res) => {
      try {
        const region = await deps.store.getRegion(req.params.id);
        if (!region) { res.status(404).json({ error: 'Not found' }); return; }
        const tiles = await deps.store.getRegionTiles(region.id);
        const { outline: _outline, ...compact } = region;
        res.json({
          region: compact,
          progress: regionProgress(tiles),
          tiles: tiles.map((t) => ({
            i: t.index, row: t.row, col: t.col, s: t.status,
            lat: Math.round(t.center.lat * 1e5) / 1e5, lng: Math.round(t.center.lng * 1e5) / 1e5,
            ...(t.lostSqKm != null ? { lossHa: Math.round(t.lostSqKm * 10000) / 100 } : {}),
            ...(t.flagged ? { flagged: true } : {}),
            ...(t.aoi_id ? { watchId: t.aoi_id } : {}),
          })),
        });
      } catch (err) {
        res.status(503).json({ error: (err as Error).message });
      }
    });

    return r;
  };
}
