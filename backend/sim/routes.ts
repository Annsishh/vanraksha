import express from 'express';
import { newJobId, processMonitoringJob } from '../pipeline';
import type { AppRoute } from '../app';
import type { AlertEvent, Store, WatchEntry } from '../store';
import type { Coords } from '../data_fetcher/sentinel_fetcher';
import { CELL_M, GRID, PASS_DAYS, SIM_TOOLS, encodeMask, lossHa, type SimProtectedArea, type SimSessionInfo } from './model';
import { forestMaskFromBands, type RealTile } from './real_tile';
import {
  DEFAULT_SIM_COORDS, DEFAULT_SIM_NAME, MAX_PASSES, addCut, createSession, sceneIdFor, sessionWorld0, startPass, worldOnDay,
} from './session';
import { buildSimDeps, summarizePass, type SimPipelineReal } from './deps';
import { synthBands, synthTrueColor } from './synth';

// ---------------------------------------------------------------------------
// Forest simulator API — mounted only when SIM_ENABLED=true.
//
//   GET  /api/sim/config                      defaults (location, tools, grid)
//   POST /api/sim/sessions                    {name?, lat?, lng?} → new session + "SIM · …" watch
//   GET  /api/sim/sessions/:id                the session (cuts, clock, passes)
//   POST /api/sim/sessions/:id/events         {tool, cells} — cells = base64 uint32 cell indices
//   POST /api/sim/sessions/:id/pass           {cloudy?} — satellite pass through the REAL pipeline
//   GET  /api/sim/sessions/:id/scene/:day.jpg what the satellite saw on a sim day
//   POST /api/sim/sessions/:id/reset          fresh session (new area id), old watch removed
//   GET  /api/sim/sessions/:id/ground.jpg     the real Sentinel-2 picture a seeded forest came from
//
// Changing the simulation and running passes need an officer: a pass sends
// real (labelled) alerts to the configured channels.
// ---------------------------------------------------------------------------

/** The real scan pieces a pass reuses (context, biomass, alerting); the store is added here. */
export type SimRealDeps = Omit<SimPipelineReal, 'store'>;

export interface SimRouteDeps {
  store: Store;
  real: SimRealDeps;
  newId?: () => string;
  /** Newest clear Sentinel-2 image of a tile ({seedFromReal: true}); omit to always use the synthetic forest. */
  fetchRealTile?: (coords: Coords) => Promise<RealTile>;
}

const SESSION_ID = /^ses_[a-z0-9_]{2,24}$/;
const round2 = (v: number) => Math.round(v * 100) / 100;
/** Protected-area lookup at session creation gives up after this long (the pass looks again anyway). */
const PA_LOOKUP_MS = 15000;
/** Seeding from the real tile gives up after this long and keeps the synthetic forest. */
const REAL_TILE_MS = 30000;

const withTimeout = <T>(p: Promise<T>, ms: number) => new Promise<T>((resolve, reject) => {
  const t = setTimeout(() => reject(new Error('timed out')), ms);
  p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
});

const simWatch = (s: SimSessionInfo): WatchEntry => ({
  aoi_id: s.aoi_id, userId: 'simulator', name: s.name, coords: s.coords, createdAt: s.createdAt, simulation: true,
});

export function simRoutes(deps: SimRouteDeps): AppRoute {
  return ({ officer, now }) => {
    const r = express.Router();
    /** Sessions with a pass in progress (one pass per session at a time). */
    const running = new Set<string>();
    const load = (id: string) => (SESSION_ID.test(id) ? deps.store.getSimSession(id) : Promise.resolve(null));
    const fail = (res: express.Response, err: unknown) => res.status(503).json({ error: (err as Error)?.message ?? String(err) });

    const lookupProtectedAreas = async (coords: Coords): Promise<SimProtectedArea[]> => {
      if (!deps.real.context?.protectedAreas) return [];
      try {
        const pas = await withTimeout(deps.real.context.protectedAreas(coords), PA_LOOKUP_MS);
        return pas.map((p) => ({ name: p.name, kind: p.kind, strict: p.strict }));
      } catch (err) {
        console.warn(`[Sim] protected-area lookup failed: ${(err as Error).message}`);
        return [];
      }
    };

    /** The real tile's forest mask and picture, or why not. */
    const seedFromReal = async (coords: Coords) => {
      if (!deps.fetchRealTile) return { ok: false as const, error: 'not configured' };
      try {
        const tile = await withTimeout(deps.fetchRealTile(coords), REAL_TILE_MS);
        const { mask, forestShare } = forestMaskFromBands(tile.bands);
        return {
          ok: true as const, mask: encodeMask(mask), image: tile.imageBase64,
          realTile: { date: tile.date, sceneId: tile.sceneId, forestShare: Math.round(forestShare * 1000) / 1000 },
        };
      } catch (err) {
        console.warn(`[Sim] real tile not used: ${(err as Error).message}`);
        return { ok: false as const, error: (err as Error).message };
      }
    };

    r.get('/api/sim/config', (_req, res) => {
      res.json({ defaultCoords: DEFAULT_SIM_COORDS, defaultName: DEFAULT_SIM_NAME, passDays: PASS_DAYS, tools: SIM_TOOLS, grid: GRID, cellM: CELL_M });
    });

    r.post('/api/sim/sessions', officer, async (req, res) => {
      let coords = DEFAULT_SIM_COORDS;
      if (req.body?.lat != null || req.body?.lng != null) {
        const lat = Number(req.body?.lat), lng = Number(req.body?.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 85 || Math.abs(lng) > 180) {
          res.status(400).json({ error: 'lat must be in [-85, 85] and lng in [-180, 180]' });
          return;
        }
        coords = { lat, lng };
      }
      try {
        const name = typeof req.body?.name === 'string' ? req.body.name : undefined;
        const [protectedAreas, seeded] = await Promise.all([
          lookupProtectedAreas(coords),
          req.body?.seedFromReal === true ? seedFromReal(coords) : Promise.resolve(null),
        ]);
        let s = createSession({ id: deps.newId?.(), name, coords, now: now(), protectedAreas });
        if (seeded?.ok) s = { ...s, forestMask: seeded.mask, realTile: seeded.realTile };
        else if (seeded) s = { ...s, seedNote: `Real tile unavailable (${seeded.error}) — synthetic forest` };
        await deps.store.saveSimSession(s);
        if (seeded?.ok && seeded.image) await deps.store.saveSimGround(s.id, seeded.image);
        await deps.store.saveWatch(simWatch(s));
        console.log(`[Sim] Session ${s.id} at ${coords.lat}, ${coords.lng}: ${s.protectedAreas.map((p) => p.name).join(', ') || 'no protected area'}`);
        res.json(s);
      } catch (err) { fail(res, err); }
    });

    r.get('/api/sim/sessions/:id', async (req, res) => {
      try {
        const s = await load(req.params.id);
        if (!s) { res.status(404).json({ error: 'Simulation not found' }); return; }
        res.json(s);
      } catch (err) { fail(res, err); }
    });

    r.post('/api/sim/sessions/:id/events', officer, async (req, res) => {
      try {
        const s = await load(req.params.id);
        if (!s) { res.status(404).json({ error: 'Simulation not found' }); return; }
        let next: SimSessionInfo;
        try { next = addCut(s, req.body?.tool, String(req.body?.cells ?? '')); } catch (err) {
          res.status(400).json({ error: (err as Error).message });
          return;
        }
        await deps.store.saveSimSession(next);
        // Ground truth the next pass will see
        const canopyLostHa = round2(lossHa(sessionWorld0(next), worldOnDay(next, next.clockDay + 1)).total);
        res.json({ session: next, canopyLostHa });
      } catch (err) { fail(res, err); }
    });

    r.post('/api/sim/sessions/:id/pass', officer, async (req, res) => {
      const id = req.params.id;
      if (running.has(id)) { res.status(409).json({ error: 'A satellite pass is already running for this simulation' }); return; }
      running.add(id);
      try {
        const s = await load(id);
        if (!s) { res.status(404).json({ error: 'Simulation not found' }); return; }
        const cloudy = req.body?.cloudy === true;
        const passing = startPass(s);
        let events: AlertEvent[] = [];
        const record = await processMonitoringJob(
          { aoi_id: s.aoi_id, coords: s.coords, userId: 'simulator', name: s.name, simulation: true, jobId: newJobId(s.aoi_id) },
          buildSimDeps(passing, { ...deps.real, store: deps.store }, { cloudy, onEvents: (e) => { events = e; } }),
        );
        const summary = summarizePass(passing, record, events, cloudy);
        const saved: SimSessionInfo = { ...passing, passes: [...passing.passes, summary].slice(-MAX_PASSES) };
        await deps.store.saveSimSession(saved);
        console.log(`[Sim] ${id} pass day ${summary.day}: ${summary.priority} · ${summary.canopyLostHa} ha cut · ${summary.alerts.length} alert(s)`);
        res.json({ summary, session: saved });
      } catch (err) {
        fail(res, err);
      } finally {
        running.delete(id);
      }
    });

    r.get('/api/sim/sessions/:id/scene/:day.jpg', async (req, res) => {
      const day = Number(req.params.day);
      if (!Number.isInteger(day)) { res.status(400).json({ error: 'day must be a whole number' }); return; }
      try {
        const s = await load(req.params.id);
        if (!s) { res.status(404).json({ error: 'Simulation not found' }); return; }
        if (day < s.clockDay - 400 || day > s.clockDay + 2 * PASS_DAYS) { res.status(400).json({ error: 'day out of range' }); return; }
        const jpg = Buffer.from(synthTrueColor(synthBands(worldOnDay(s, day), { seed: sceneIdFor(s, day) })), 'base64');
        res.set('Cache-Control', 'private, max-age=60').type('image/jpeg').send(jpg);
      } catch (err) { fail(res, err); }
    });

    r.post('/api/sim/sessions/:id/reset', officer, async (req, res) => {
      try {
        const s = await load(req.params.id);
        if (!s) { res.status(404).json({ error: 'Simulation not found' }); return; }
        // A new session id = a new area id, so alert de-duplication doesn't swallow a repeat demo
        const fresh: SimSessionInfo = {
          ...createSession({ id: deps.newId?.(), name: s.name, coords: s.coords, now: now(), protectedAreas: s.protectedAreas }),
          // Same forest as before the cuts (real-tile seeding is kept)
          ...(s.forestMask ? { forestMask: s.forestMask, realTile: s.realTile } : {}),
          seed: s.seed,
        };
        await deps.store.saveSimSession(fresh);
        const ground = await deps.store.getSimGround(s.id);
        if (ground) await deps.store.saveSimGround(fresh.id, ground);
        await deps.store.saveWatch(simWatch(fresh));
        await deps.store.removeWatch(s.aoi_id);
        res.json(fresh);
      } catch (err) { fail(res, err); }
    });

    r.get('/api/sim/sessions/:id/ground.jpg', async (req, res) => {
      try {
        if (!/^ses_[a-z0-9_]{2,24}$/.test(req.params.id)) { res.status(404).json({ error: 'Not found' }); return; }
        const jpg = await deps.store.getSimGround(req.params.id);
        if (!jpg) { res.status(404).json({ error: 'This simulation uses the synthetic forest' }); return; }
        res.set('Cache-Control', 'private, max-age=3600').type('image/jpeg').send(Buffer.from(jpg, 'base64'));
      } catch (err) { fail(res, err); }
    });

    return r;
  };
}
