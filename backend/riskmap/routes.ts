import express from 'express';
import { randomBytes } from 'crypto';
import type { AppRoute } from '../app';
import type { Store } from '../store';
import type { Boundary } from '../legal/boundaries';
import { pointInRings } from '../autopilot/districts';
import { decodeGrid, renderHeatmap } from './codec';
import { csvName, spotsCsv, storedBrief } from './brief';
import { MIN_BOX_KM, boxSizeKm, planForest, ringsBox } from './plan';
import { gridKey, rankAndStore, rankingKey, storedRanking } from './rank';
import { firmsKey, queueParts } from './sweep';
import type { RiskJob } from './job';
import { DEMO_PARK, localDate, type Box, type LatLng, type RiskForest, type RiskSettings, type RiskSummary } from './model';

// ---------------------------------------------------------------------------
// Night watch API (the poaching risk map). Officers only: every route, reads,
// pictures and the CSV too. Nothing here goes on /api/stream (public), into
// alerts or citizen reports, or to the assistant.
//
//   GET    /api/riskmap                      forests, parts, tonight's spots, triggers
//   GET    /api/riskmap/protected?lat&lng    national parks / sanctuaries at a point (WDPA)
//   POST   /api/riskmap/forests              add a forest: a box ({ bounds }) or a park ({ protectedArea })
//   POST   /api/riskmap/demo                 the saved demo park (Bandipur, top 5 spots); created once
//   POST   /api/riskmap/forests/:id/remap    map it again now
//   DELETE /api/riskmap/forests/:id          remove (kept in Postgres)
//   GET    /api/riskmap/parts/:id/heatmap.png  one part's points as a picture
//   GET    /api/riskmap/forests/:id/spots.csv  every spot of tonight's top 1 %
// ---------------------------------------------------------------------------

export const SUMMARY_SPOTS = 200;
export const TRIGGER_DAYS = 14;

export interface RiskRouteDeps {
  store: Store;
  settings: RiskSettings;
  enqueue: (job: RiskJob) => Promise<void>;
  /** WDPA protected areas touching a point. */
  protectedAt: (p: LatLng) => Promise<Boundary[]>;
  now?: () => Date;
}

const newForestId = () => `rf_${randomBytes(6).toString('hex')}`;
const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().replace(/\s+/g, ' ').slice(0, max) : '');
const finite = (...v: unknown[]) => v.every((x) => typeof x === 'number' && Number.isFinite(x));

export async function buildRiskSummary(store: Store, settings: RiskSettings, now: Date, opts: { spots?: number; outlines?: boolean } = {}): Promise<RiskSummary> {
  const date = localDate(now, settings.tzOffsetMin);
  const forests = (await store.listRiskForests()).filter((f) => !f.removedAt).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const states = new Map((await store.listRiskParts()).map((s) => [s.id, s]));
  const limit = opts.spots ?? SUMMARY_SPOTS;
  const views = await Promise.all(forests.map(async (forest) => {
    const ranking = await storedRanking(store, forest.id);
    return {
      forest: opts.outlines === false ? { ...forest, rings: undefined } : forest,
      parts: forest.parts.map((p) => ({ ...p, state: states.get(p.id) ?? null })),
      ranking: ranking ? { ...ranking, spots: ranking.spots.slice(0, limit) } : null,
      brief: await storedBrief(store, date, forest.id),
      firms: await store.getRiskBlob(firmsKey(forest.id)).then((raw) => (raw ? JSON.parse(raw) : null)).catch(() => null),
    };
  }));
  // Every alert seen OR found in the last 14 days: what went to Telegram must show here too
  const cut = now.getTime() - TRIGGER_DAYS * 86400e3;
  const triggers = (await store.listRiskTriggers(new Date(cut - 16 * 86400e3).toISOString()))
    .filter((t) => Date.parse(t.at) >= cut || Date.parse(t.foundAt) >= cut);
  return { at: now.toISOString(), settings, date, forests: views, triggers: triggers.map((t) => ({ ...t, notice: t.notice ? { ...t.notice, text: undefined } : undefined })) };
}

/** Bounds as {south, west, north, east}; null when malformed. */
function parseBounds(b: any): Box | null {
  if (!b || !finite(b.south, b.west, b.north, b.east)) return null;
  const box = { minLat: b.south, minLng: b.west, maxLat: b.north, maxLng: b.east };
  if (box.minLat >= box.maxLat || box.minLng >= box.maxLng || box.minLat < -85 || box.maxLat > 85 || box.minLng < -180 || box.maxLng > 180) return null;
  return box;
}

export function riskMapRoutes(deps: RiskRouteDeps): AppRoute {
  return ({ officer, now: appNow }) => {
    const r = express.Router();
    const now = () => deps.now?.() ?? appNow();
    const fail = (res: express.Response, err: unknown) => res.status(503).json({ error: (err as Error).message });

    r.get('/api/riskmap', officer, async (req, res) => {
      try {
        const n = Number(req.query.spots);
        res.json(await buildRiskSummary(deps.store, deps.settings, now(), {
          spots: Number.isInteger(n) && n >= 0 && n <= 2000 ? n : SUMMARY_SPOTS,
          outlines: req.query.outlines !== '0',
        }));
      } catch (err) { fail(res, err); }
    });

    r.get('/api/riskmap/protected', officer, async (req, res) => {
      const p = { lat: Number(req.query.lat), lng: Number(req.query.lng) };
      if (!finite(p.lat, p.lng) || Math.abs(p.lat) > 85 || Math.abs(p.lng) > 180) return void res.status(400).json({ error: 'lat and lng are required' });
      try {
        const found = (await deps.protectedAt(p)).filter((b) => b.kind === 'protected_area' && pointInRings(p.lng, p.lat, b.rings));
        res.json({
          areas: found.map((b) => {
            const plan = planForest({ id: 'preview', bbox: ringsBox(b.rings), rings: b.rings }, deps.settings.maxParts);
            const size = boxSizeKm(ringsBox(b.rings));
            return {
              id: b.id, name: b.name, detail: b.detail ?? null,
              widthKm: Number(size.widthKm.toFixed(1)), heightKm: Number(size.heightKm.toFixed(1)),
              parts: 'error' in plan ? plan.partsNeeded ?? null : plan.parts.length,
              tooBig: 'error' in plan, error: 'error' in plan ? plan.error : null,
            };
          }),
        });
      } catch (err) { fail(res, err); }
    });

    r.post('/api/riskmap/forests', officer, async (req, res) => {
      const b = req.body ?? {};
      const t = now();
      try {
        const active = (await deps.store.listRiskForests()).filter((f) => !f.removedAt);
        if (active.length >= deps.settings.maxForests) return void res.status(400).json({ error: `Up to ${deps.settings.maxForests} forests can be watched; remove one first` });
        const id = newForestId();
        let base: Pick<RiskForest, 'name' | 'kind' | 'bbox' | 'rings' | 'detail' | 'wdpaId'>;
        if (b.protectedArea) {
          const p = { lat: Number(b.protectedArea.lat), lng: Number(b.protectedArea.lng) };
          if (!finite(p.lat, p.lng) || typeof b.protectedArea.id !== 'string') return void res.status(400).json({ error: 'protectedArea needs id, lat and lng' });
          // The outline comes from WDPA again, never from the browser
          const area = (await deps.protectedAt(p)).find((x) => x.id === b.protectedArea.id && x.kind === 'protected_area');
          if (!area) return void res.status(400).json({ error: 'That protected area was not found at this point' });
          base = { name: cleanText(b.name, 80) || area.name, kind: 'protected_area', bbox: ringsBox(area.rings), rings: area.rings, detail: area.detail, wdpaId: area.id };
        } else {
          const box = parseBounds(b.bounds);
          if (!box) return void res.status(400).json({ error: 'bounds {south, west, north, east} are required' });
          const size = boxSizeKm(box);
          if (size.widthKm < MIN_BOX_KM || size.heightKm < MIN_BOX_KM) return void res.status(400).json({ error: `The box must be at least ${MIN_BOX_KM} km wide and tall` });
          const name = cleanText(b.name, 80) || `Forest near ${((box.minLat + box.maxLat) / 2).toFixed(3)}, ${((box.minLng + box.maxLng) / 2).toFixed(3)}`;
          base = { name, kind: 'box', bbox: box };
        }
        const plan = planForest({ id, bbox: base.bbox, rings: base.rings }, deps.settings.maxParts);
        if ('error' in plan) return void res.status(400).json({ error: plan.error });
        const forest: RiskForest = {
          id, ...base, cellDegLng: plan.cellDegLng, cellDegLat: plan.cellDegLat, parts: plan.parts,
          createdAt: t.toISOString(), ...(cleanText(b.by, 60) ? { createdBy: cleanText(b.by, 60) } : {}),
        };
        await deps.store.saveRiskForest(forest);
        await queueParts(deps.store, forest, forest.parts.map((p) => p.id), deps.enqueue, t);
        res.status(201).json({ forest });
      } catch (err) { fail(res, err); }
    });

    // The demo park: created once and kept (a second click opens the saved one)
    r.post('/api/riskmap/demo', officer, async (_req, res) => {
      try {
        const existing = (await deps.store.listRiskForests()).find((f) => f.demo && !f.removedAt);
        if (existing) {
          // Saved earlier under an older name or spot setting: update it in place (the map itself is kept)
          if (existing.name !== DEMO_PARK.name || existing.detail !== DEMO_PARK.detail || existing.spotLevels !== DEMO_PARK.levels || existing.spotLimit) {
            const updated: RiskForest = { ...existing, name: DEMO_PARK.name, detail: DEMO_PARK.detail, spotLevels: DEMO_PARK.levels, spotLimit: undefined };
            await deps.store.saveRiskForest(updated);
            await rankAndStore(deps.store, updated.id, { topShare: deps.settings.topShare, now: now() });
            return void res.json({ forest: updated, existing: true });
          }
          await rankAndStore(deps.store, existing.id, { topShare: deps.settings.topShare, now: now() });
          return void res.json({ forest: existing, existing: true });
        }
        const t = now();
        const c = DEMO_PARK.centre, half = DEMO_PARK.sizeKm / 2;
        const bbox: Box = {
          minLat: c.lat - half / 111.0, maxLat: c.lat + half / 111.0,
          minLng: c.lng - half / (111.32 * Math.cos((c.lat * Math.PI) / 180)), maxLng: c.lng + half / (111.32 * Math.cos((c.lat * Math.PI) / 180)),
        };
        const id = `rf_demo_${randomBytes(3).toString('hex')}`;
        const plan = planForest({ id, bbox }, deps.settings.maxParts);
        if ('error' in plan) return void res.status(400).json({ error: plan.error });
        const forest: RiskForest = {
          id, name: DEMO_PARK.name, kind: 'box', bbox, detail: DEMO_PARK.detail,
          cellDegLng: plan.cellDegLng, cellDegLat: plan.cellDegLat, parts: plan.parts,
          createdAt: t.toISOString(), demo: true, spotLevels: DEMO_PARK.levels,
        };
        await deps.store.saveRiskForest(forest);
        await queueParts(deps.store, forest, forest.parts.map((p) => p.id), deps.enqueue, t);
        res.status(201).json({ forest });
      } catch (err) { fail(res, err); }
    });

    r.post('/api/riskmap/forests/:id/remap', officer, async (req, res) => {
      try {
        const forest = await deps.store.getRiskForest(req.params.id);
        if (!forest || forest.removedAt) return void res.status(404).json({ error: 'Forest not found' });
        const t = now();
        const states = new Map((await deps.store.listRiskParts()).map((s) => [s.id, s]));
        // A part being mapped right now (and not stale) is left alone
        const ids = forest.parts.filter((p) => {
          const s = states.get(p.id);
          return !(s?.status === 'mapping' && s.startedAt && t.getTime() - Date.parse(s.startedAt) < 45 * 60e3);
        }).map((p) => p.id);
        res.json({ queued: await queueParts(deps.store, forest, ids, deps.enqueue, t) });
      } catch (err) { fail(res, err); }
    });

    r.delete('/api/riskmap/forests/:id', officer, async (req, res) => {
      try {
        const forest = await deps.store.getRiskForest(req.params.id);
        if (!forest || forest.removedAt) return void res.status(404).json({ error: 'Forest not found' });
        const by = cleanText(req.query.by, 60);
        await deps.store.saveRiskForest({ ...forest, removedAt: now().toISOString(), ...(by ? { removedBy: by } : {}) });
        await deps.store.deleteRiskBlobs([...forest.parts.map((p) => gridKey(p.id)), rankingKey(forest.id)]);
        await deps.store.deleteRiskParts(forest.parts.map((p) => p.id));
        res.json({ removed: forest.id });
      } catch (err) { fail(res, err); }
    });

    r.get('/api/riskmap/parts/:id/heatmap.png', officer, async (req, res) => {
      try {
        const b64 = await deps.store.getRiskBlob(gridKey(req.params.id));
        if (!b64) return void res.status(404).json({ error: 'This part has no map yet' });
        res.setHeader('Content-Type', 'image/png');
        res.setHeader('Cache-Control', 'private, max-age=300');
        res.send(renderHeatmap(decodeGrid(b64)));
      } catch (err) { fail(res, err); }
    });

    r.get('/api/riskmap/forests/:id/spots.csv', officer, async (req, res) => {
      try {
        const forest = await deps.store.getRiskForest(req.params.id);
        if (!forest || forest.removedAt) return void res.status(404).json({ error: 'Forest not found' });
        const ranking = await storedRanking(deps.store, forest.id);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${csvName(forest, localDate(now(), deps.settings.tzOffsetMin))}"`);
        res.send(spotsCsv(ranking?.spots ?? []));
      } catch (err) { fail(res, err); }
    });

    return r;
  };
}
