import express from 'express';
import cors from 'cors';
import multer from 'multer';
import exifr from 'exifr';
import { newJobId, type MonitoringJob } from './pipeline';
import type { Coords } from './data_fetcher/sentinel_fetcher';
import type { CitizenReport, ReportCategory, Store, WatchEntry } from './store';
import { estimateCarbon } from './analysis/carbon';
import { planRegion, regionProgress, validateBounds, tileAoiId, REGION_TILE_KM, type Region, type RegionTile, type RegionTileJob } from './regions';
import { parseLang, previewAll, LANGUAGES, LANGUAGE_NAMES, type Lang } from './alerts/i18n';
import type { DeliveryResult } from './alerts/channels';
import { parseBoundaryFile, parseGeoJson, ringsBBox, USER_KINDS, type Boundary, type BoundaryKind } from './legal/boundaries';

export interface AppDeps {
  store: Store;
  /** Kafka producer; `topic` defaults to the monitoring-request topic. */
  producer: { send: (message: any, topic?: string) => Promise<void> };
  /** Topic for region tile jobs (fan-out). */
  regionTopic?: string;
  newId?: () => string;
  /** Extra health facts (Kafka state, enabled features). */
  health?: () => Promise<Record<string, unknown>>;
  /** Alert channels, for the language settings and the "send test alert" button. */
  alerts?: {
    languages: () => Record<string, Lang>;
    sendTest: (lang?: Lang) => Promise<DeliveryResult[]>;
  };
  now?: () => Date;
}

/** Minimum gap between two test alerts. */
export const TEST_ALERT_COOLDOWN_MS = 30_000;

const COORDS_ERROR = 'coords must be "lat, lng" or { lat, lng } with lat in [-90, 90] and lng in [-180, 180]';
export const REPORT_CATEGORIES: ReportCategory[] = ['logging', 'mining', 'fire', 'encroachment', 'construction', 'other'];
export const MAX_PHOTO_BYTES = 8 * 1024 * 1024;
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
/** Reports within this distance attach to a watched AOI. */
export const REPORT_LINK_KM = 2;

/** Accepts "lat, lng" or { lat, lng }; returns null if invalid or out of range. */
export function parseCoords(raw: unknown): Coords | null {
  let lat: number;
  let lng: number;
  if (typeof raw === 'string') {
    const parts = raw.split(',').map((s) => s.trim());
    if (parts.length !== 2 || parts.some((p) => p === '')) return null;
    [lat, lng] = parts.map(Number);
  } else if (raw && typeof raw === 'object' && 'lat' in raw && 'lng' in raw) {
    lat = Number((raw as any).lat);
    lng = Number((raw as any).lng);
  } else {
    return null;
  }
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

const defaultId = () => `aoi_${Math.random().toString(36).slice(2, 11)}`;
const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Builds the API routes (no Vite, no listen) so they can be tested in isolation. */
export function createApp(deps: AppDeps) {
  const app = express();
  const now = () => deps.now?.() ?? new Date();
  app.use(cors());
  app.use(express.json({ limit: '6mb' })); // boundary uploads can be a few MB of GeoJSON

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PHOTO_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => cb(null, PHOTO_TYPES.includes(file.mimetype)),
  });

  const queue = async (watch: WatchEntry) => {
    await deps.store.setAreaHistory(watch.aoi_id, {
      aoi_id: watch.aoi_id, coords: watch.coords, userId: watch.userId, name: watch.name,
      status: 'queued', updatedAt: now().toISOString(),
    });
    await deps.producer.send({
      aoi_id: watch.aoi_id, coords: watch.coords, userId: watch.userId, name: watch.name, jobId: newJobId(watch.aoi_id),
    });
  };

  // Submit an area: registers it on the watchlist and queues the first scan
  app.post('/api/monitor', async (req, res) => {
    const coords = parseCoords(req.body?.coords);
    if (!coords) {
      res.status(400).json({ error: COORDS_ERROR });
      return;
    }
    const userId = cleanText(req.body?.userId, 64) || 'user_default';
    const name = cleanText(req.body?.name, 80) || `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}`;
    const aoi_id = (deps.newId ?? defaultId)();
    const watch: WatchEntry = { aoi_id, userId, name, coords, createdAt: now().toISOString() };

    try {
      await deps.store.saveWatch(watch);
      await queue(watch);
      console.log(`[API] Queued ${aoi_id} for user ${userId}`);
      res.json({ status: 'queued', aoi_id });
    } catch (err) {
      console.error(`[API] Failed to queue ${aoi_id}:`, err);
      res.status(503).json({ error: `Could not queue monitoring request: ${(err as Error).message}` });
    }
  });

  app.get('/api/history/:aoi_id', async (req, res) => {
    try {
      const record = await deps.store.getAreaHistory(req.params.aoi_id);
      if (!record) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      res.json(record);
    } catch (err) {
      res.status(503).json({ error: `Could not read history: ${(err as Error).message}` });
    }
  });

  // ── Watchlist ──────────────────────────────────────────────────────────────
  app.get('/api/watches', async (_req, res) => {
    try {
      const watches = await deps.store.listWatches();
      res.json(watches.sort((a, b) => (b.lastScanAt ?? b.createdAt).localeCompare(a.lastScanAt ?? a.createdAt)));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/watches/:aoi_id', async (req, res) => {
    try {
      const removed = await deps.store.removeWatch(req.params.aoi_id);
      res.status(removed ? 200 : 404).json(removed ? { removed: true } : { error: 'Not found' });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.post('/api/watches/:aoi_id/rescan', async (req, res) => {
    try {
      const watch = await deps.store.getWatch(req.params.aoi_id);
      if (!watch) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      await queue(watch);
      res.json({ status: 'queued', aoi_id: watch.aoi_id });
    } catch (err) {
      res.status(503).json({ error: `Could not queue rescan: ${(err as Error).message}` });
    }
  });

  app.get('/api/watches/:aoi_id/history', async (req, res) => {
    try {
      res.json(await deps.store.getScanSummaries(req.params.aoi_id));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Alerts & dashboard ─────────────────────────────────────────────────────
  app.get('/api/alerts', async (_req, res) => {
    try {
      res.json(await deps.store.listAlerts(100));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // Every alert template in one language, for a native speaker to review
  app.get('/api/alerts/preview', (req, res) => {
    const lang = parseLang(req.query.lang) ?? 'en';
    res.json({ lang, languages: LANGUAGES.map((code) => ({ code, name: LANGUAGE_NAMES[code] })), alerts: previewAll(lang) });
  });

  app.get('/api/alerts/languages', (_req, res) => {
    res.json({
      available: LANGUAGES.map((code) => ({ code, name: LANGUAGE_NAMES[code] })),
      channels: deps.alerts?.languages() ?? {},
    });
  });

  // Sends a sample alert (labelled TEST) to every enabled channel. Rate-limited:
  // each call can send SMS and ring phones, which costs money.
  let lastTestAt = 0;
  app.post('/api/alerts/test', async (req, res) => {
    if (!deps.alerts) {
      res.status(501).json({ error: 'Alert channels are not wired into this server' });
      return;
    }
    const rawLang = req.body?.lang;
    const lang = rawLang == null || rawLang === '' ? undefined : parseLang(rawLang);
    if (lang === null) {
      res.status(400).json({ error: `lang must be one of: ${LANGUAGES.join(', ')}` });
      return;
    }
    const wait = TEST_ALERT_COOLDOWN_MS - (now().getTime() - lastTestAt);
    if (wait > 0) {
      res.status(429).json({ error: `Please wait ${Math.ceil(wait / 1000)} s before sending another test alert` });
      return;
    }
    lastTestAt = now().getTime();
    try {
      const deliveries = await deps.alerts.sendTest(lang);
      if (!deliveries.length) {
        res.status(409).json({ error: 'No alert channel is configured. Set Telegram or Twilio keys in .env.', deliveries });
        return;
      }
      res.json({ lang: lang ?? 'channel default', deliveries });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/dashboard', async (_req, res) => {
    try {
      const [watches, alerts, reports] = await Promise.all([
        deps.store.listWatches(), deps.store.listAlerts(), deps.store.listReports(),
      ]);
      res.json(buildDashboard(watches, alerts.length, reports.length));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/health', async (_req, res) => {
    const redis = await deps.store.ping().catch(() => false);
    const extra = deps.health ? await deps.health().catch((e) => ({ healthError: String(e) })) : {};
    res.status(redis ? 200 : 503).json({ redis, ...extra });
  });

  // ── Region scans (draw a rectangle → tiles fanned out over Kafka) ─────────
  app.post('/api/regions', async (req, res) => {
    const bounds = validateBounds(req.body?.bounds);
    if (!bounds) {
      res.status(400).json({ error: 'bounds must be { south, west, north, east } with south < north and west < east' });
      return;
    }
    let plan: ReturnType<typeof planRegion>;
    try { plan = planRegion(bounds); } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    const id = `reg_${Math.random().toString(36).slice(2, 10)}`;
    const created = now().toISOString();
    const region: Region = {
      id, name: cleanText(req.body?.name, 80) || `Region ${created.slice(0, 10)}`,
      userId: cleanText(req.body?.userId, 64) || 'user_default',
      bounds, rows: plan.rows, cols: plan.cols, tileKm: REGION_TILE_KM, tileCount: plan.tiles.length, createdAt: created,
    };
    try {
      await deps.store.saveRegion(region);
      for (const t of plan.tiles) {
        const tile: RegionTile = { regionId: id, ...t, status: 'queued', updatedAt: created };
        await deps.store.saveRegionTile(tile);
      }
      for (const t of plan.tiles) {
        const job: RegionTileJob = { kind: 'region_tile', aoi_id: tileAoiId(id, t.index), regionId: id, index: t.index, jobId: newJobId(tileAoiId(id, t.index)) };
        await deps.producer.send(job, deps.regionTopic ?? 'region-tile-jobs');
      }
      console.log(`[API] Region ${id}: ${plan.tiles.length} tiles queued`);
      res.json({ region, progress: regionProgress(await deps.store.getRegionTiles(id)) });
    } catch (err) {
      res.status(503).json({ error: `Could not queue region: ${(err as Error).message}` });
    }
  });

  app.get('/api/regions', async (_req, res) => {
    try {
      const regions = await deps.store.listRegions();
      const withProgress = await Promise.all(regions.map(async (r) => ({ region: r, progress: regionProgress(await deps.store.getRegionTiles(r.id)) })));
      res.json(withProgress);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/regions/:id', async (req, res) => {
    try {
      const region = await deps.store.getRegion(req.params.id);
      if (!region) { res.status(404).json({ error: 'Not found' }); return; }
      const tiles = await deps.store.getRegionTiles(region.id);
      res.json({ region, tiles, progress: regionProgress(tiles) });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/regions/:id/tiles/:index/images', async (req, res) => {
    try {
      const images = await deps.store.getRegionTileImages(req.params.id, Number(req.params.index));
      if (!images) { res.status(404).json({ error: 'Not found' }); return; }
      res.json(images);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/regions/:id', async (req, res) => {
    try {
      const removed = await deps.store.deleteRegion(req.params.id);
      res.status(removed ? 200 : 404).json(removed ? { removed: true } : { error: 'Not found' });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Legal boundaries (leases, approved diversions, no-go zones) ───────────
  app.post('/api/boundaries', async (req, res) => {
    const kind = cleanText(req.body?.kind, 30) as BoundaryKind;
    if (!USER_KINDS.includes(kind)) {
      res.status(400).json({ error: `kind must be one of ${USER_KINDS.join(', ')}` });
      return;
    }
    let shapes: ReturnType<typeof parseGeoJson>;
    try {
      if (typeof req.body?.text === 'string') shapes = parseBoundaryFile(req.body.text);
      else if (req.body?.geojson) {
        shapes = parseGeoJson(req.body.geojson);
        if (!shapes.length) throw new Error('No polygons found in geojson');
      } else throw new Error('Send a GeoJSON/KML file as "text" or a drawn polygon as "geojson"');
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }
    const name = cleanText(req.body?.name, 80);
    const note = cleanText(req.body?.note, 300);
    const created = now().toISOString();
    const saved: Boundary[] = shapes.map((sh, i) => ({
      id: `bnd_${Math.random().toString(36).slice(2, 10)}`,
      name: (shapes.length === 1 ? name || sh.name : sh.name ?? (name ? `${name} #${i + 1}` : null)) || `${kind.replace('_', ' ')} ${i + 1}`,
      kind, source: 'user', rings: sh.rings, bbox: ringsBBox(sh.rings), createdAt: created,
      ...(note ? { note } : {}),
    }));
    try {
      for (const b of saved) await deps.store.saveBoundary(b);
      res.json(saved);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/boundaries', async (_req, res) => {
    try {
      res.json(await deps.store.listBoundaries());
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.delete('/api/boundaries/:id', async (req, res) => {
    try {
      const removed = await deps.store.deleteBoundary(req.params.id);
      res.status(removed ? 200 : 404).json(removed ? { removed: true } : { error: 'Not found' });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Citizen reports ────────────────────────────────────────────────────────
  app.post('/api/reports', (req, res, next) => {
    upload.single('photo')(req, res, (err: any) => {
      if (err) {
        res.status(400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'Photo must be 8 MB or smaller' : err.message });
        return;
      }
      next();
    });
  }, async (req, res) => {
    try {
      const category = cleanText(req.body?.category, 20) as ReportCategory;
      if (!REPORT_CATEGORIES.includes(category)) {
        res.status(400).json({ error: `category must be one of ${REPORT_CATEGORIES.join(', ')}` });
        return;
      }
      const photo = req.file?.buffer ?? null;
      if (req.body?.hasPhoto === 'true' && !photo) {
        res.status(400).json({ error: 'Photo must be a JPEG, PNG or WebP image' });
        return;
      }

      // Prefer the GPS tag inside the photo; fall back to the device/map location sent with it
      let coords: Coords | null = null;
      let locationSource: CitizenReport['locationSource'] = req.body?.locationSource === 'device' ? 'device' : 'map';
      if (photo) {
        const gps = await exifr.gps(photo).catch(() => null);
        if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude)) {
          coords = parseCoords({ lat: gps.latitude, lng: gps.longitude });
          if (coords) locationSource = 'exif';
        }
      }
      coords ??= parseCoords({ lat: req.body?.lat, lng: req.body?.lng });
      if (!coords) {
        res.status(400).json({ error: 'Location needed: a geotagged photo, device location, or a point on the map' });
        return;
      }

      const report: CitizenReport = {
        id: `rpt_${Math.random().toString(36).slice(2, 11)}`,
        coords,
        category,
        note: cleanText(req.body?.note, 1000),
        ...(cleanText(req.body?.reporter, 60) ? { reporter: cleanText(req.body?.reporter, 60) } : {}),
        photoMime: photo ? req.file!.mimetype : null,
        createdAt: now().toISOString(),
        nearbyAois: await deps.store.watchesNear(coords, REPORT_LINK_KM),
        locationSource,
      };
      await deps.store.saveReport(report, photo);
      res.json(report);
    } catch (err) {
      res.status(503).json({ error: `Could not save report: ${(err as Error).message}` });
    }
  });

  app.get('/api/reports', async (_req, res) => {
    try {
      res.json(await deps.store.listReports());
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/reports/:id/photo', async (req, res) => {
    try {
      const photo = await deps.store.getReportPhoto(req.params.id);
      if (!photo) {
        res.status(404).end();
        return;
      }
      res.type(photo.mime).set('Cache-Control', 'public, max-age=86400').send(photo.data);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  return app;
}

export interface DashboardSummary {
  totals: { watched: number; alerts: number; reports: number; lostHa: number; co2Tonnes: number; protectedHits: number; likelyIllegal: number };
  byPriority: Record<string, number>;
  byDriver: Record<string, number>;
  byState: { state: string; watched: number; atRisk: number; lostHa: number; co2Tonnes: number }[];
  points: { aoi_id: string; name: string; coords: Coords; priority: string; lostHa: number; state: string | null }[];
}

export function buildDashboard(watches: WatchEntry[], alertCount: number, reportCount: number): DashboardSummary {
  const byPriority: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0, pending: 0 };
  const byDriver: Record<string, number> = {};
  const states = new Map<string, { state: string; watched: number; atRisk: number; lostHa: number; co2Tonnes: number }>();
  let lostHa = 0, co2 = 0, protectedHits = 0, likelyIllegal = 0;

  for (const w of watches) {
    const p = w.lastPriority ?? 'pending';
    byPriority[p] = (byPriority[p] ?? 0) + 1;
    for (const d of w.lastDrivers ?? []) byDriver[d] = (byDriver[d] ?? 0) + 1;
    const ha = (w.lastLostSqKm ?? 0) * 100;
    const t = estimateCarbon(w.lastLostSqKm ?? 0).co2Tonnes;
    lostHa += ha;
    co2 += t;
    if (w.protected && (p === 'critical')) protectedHits++;
    if (w.lastLegal === 'likely_illegal') likelyIllegal++;
    const key = w.state ?? 'Unknown';
    const s = states.get(key) ?? { state: key, watched: 0, atRisk: 0, lostHa: 0, co2Tonnes: 0 };
    s.watched++;
    if (p === 'high' || p === 'critical') s.atRisk++;
    s.lostHa += ha;
    s.co2Tonnes += t;
    states.set(key, s);
  }

  return {
    totals: { watched: watches.length, alerts: alertCount, reports: reportCount, lostHa, co2Tonnes: co2, protectedHits, likelyIllegal },
    byPriority,
    byDriver,
    byState: [...states.values()].sort((a, b) => b.atRisk - a.atRisk || b.lostHa - a.lostHa),
    points: watches.map((w) => ({
      aoi_id: w.aoi_id, name: w.name, coords: w.coords, priority: w.lastPriority ?? 'pending',
      lostHa: (w.lastLostSqKm ?? 0) * 100, state: w.state ?? null,
    })),
  };
}
