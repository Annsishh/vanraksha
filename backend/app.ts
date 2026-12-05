import express from 'express';
import { getTwiml } from './alerts/voice_twiml';
import cors from 'cors';
import { networkInterfaces } from 'os';
import multer from 'multer';
import exifr from 'exifr';
import { newJobId, type MonitoringJob } from './pipeline';
import { markQueued } from './scheduler';
import type { Coords } from './data_fetcher/sentinel_fetcher';
import { distanceKm, type CitizenReport, type ReportCategory, type Store, type WatchEntry } from './store';
import { buildFieldCheckAlert, parseSeverity, DISPATCH_NOTE_MAX, DISPATCH_SEVERITIES } from './alerts/dispatch';
import { imagesFor } from './alerts/notifier';
import { lanAddresses } from './field_app';
import { estimateCarbon } from './analysis/carbon';
import { planRegion, regionProgress, validateBounds, tileAoiId, REGION_TILE_KM, type Region, type RegionTile, type RegionTileJob } from './regions';
import { parseLang, previewAll, LANGUAGES, LANGUAGE_NAMES, type Lang } from './alerts/i18n';
import type { DeliveryResult } from './alerts/channels';
import { parseBoundaryFile, parseGeoJson, ringsBBox, USER_KINDS, type Boundary, type BoundaryKind } from './legal/boundaries';
import {
  authConfig, issueToken, pinMatches, requireOfficer, roleOf, LoginLimiter, type AuthConfig,
  issueCitizenToken, citizenOf, passwordMatches, normalizeLogin, maskLogin,
} from './auth';
import { validateRegistration, makeUser, reportProgress, citizenStats } from './citizen';
import { areaFacts, reportFacts, buildEvidence, checkEvidence, EVIDENCE_REF } from './evidence';
import { rangerSummary } from './ranger';
import { assistantRoutes } from './assistant/routes';
import type { ChatModel } from './assistant/model';
import type { ChatHistory } from './assistant/history';
import type { SpeechModel } from './assistant/speech';
import { computeAccuracy, isModelAlert } from './analysis/accuracy';
import { isFieldPhoto, MAX_PHOTO_CHARS } from './field_photo';
import { dashboardSeries, summarizeMetrics } from './analysis/insights';
import type { HotspotFeed } from './sources/hotspots';
import type { AlertEvent, LiveEvent, ScanSummary, TransferRejection, Verification } from './store';
import { DEFAULT_AOI_SIZE_KM } from './data_fetcher/sentinel_fetcher';

/** An optional feature's routes (e.g. the forest simulator), given the app's officer check and clock. */
export type AppRoute = (ctx: { officer: express.RequestHandler; now: () => Date }) => express.Router;

export interface AppDeps {
  store: Store;
  /** Extra feature routers mounted next to the core API (feature flags decide what is passed). */
  routes?: AppRoute[];
  /** Kafka producer; `topic` defaults to the monitoring-request topic. `sendMany` batches (optional). */
  producer: { send: (message: any, topic?: string) => Promise<void>; sendMany?: (messages: any[], topic?: string) => Promise<void> };
  /** Topic for region tile jobs (fan-out). */
  regionTopic?: string;
  /** Alert-event topic the notifier consumes; field dispatches are published here. */
  eventsTopic?: string;
  newId?: () => string;
  /** Extra health facts (Kafka state, enabled features). */
  health?: () => Promise<Record<string, unknown>>;
  /** Alert channels, for the language settings and the "send test alert" button. */
  alerts?: {
    languages: () => Record<string, Lang>;
    sendTest: (lang?: Lang) => Promise<DeliveryResult[]>;
  };
  now?: () => Date;
  /** Officer PIN + token secret; defaults to OFFICER_PIN / AUTH_SECRET from the environment. */
  auth?: AuthConfig;
  /** Kafka lag, cache stats, worker state — for the System page. */
  system?: () => Promise<Record<string, unknown>>;
  /** Live forest-fire hotspots (NASA FIRMS + land cover). */
  hotspots?: () => Promise<HotspotFeed>;
  /** Called after a citizen report is saved (e.g. post it to the rangers' Telegram group). Must not throw. */
  /** The AI assistant's model (null/absent: the assistant reports itself unavailable). */
  assistant?: { model: ChatModel | null; history?: ChatHistory; speech?: SpeechModel | null };
  onReport?: (report: CitizenReport, photo: Buffer | null, reporterName?: string) => void;
}

/** Saves a watch as queued, writes its "queued" status and publishes the scan job. */
export async function queueWatch(deps: Pick<AppDeps, 'store' | 'producer'>, watch: WatchEntry, now: Date) {
  await deps.store.saveWatch(markQueued(watch, now));
  await deps.store.setAreaHistory(watch.aoi_id, {
    aoi_id: watch.aoi_id, coords: watch.coords, userId: watch.userId, name: watch.name,
    status: 'queued', updatedAt: now.toISOString(),
  });
  await deps.producer.send({
    aoi_id: watch.aoi_id, coords: watch.coords, userId: watch.userId, name: watch.name, jobId: newJobId(watch.aoi_id),
  });
}

export const newAoiId = () => `aoi_${Math.random().toString(36).slice(2, 11)}`;

/** Heartbeat on open Server-Sent Event streams (keeps proxies from closing them). */
export const SSE_HEARTBEAT_MS = 20000;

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

const VERDICTS: Verification['verdict'][] = ['confirmed', 'false_alarm', 'unsure'];
const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1, pending: 0 };

const defaultId = () => newAoiId();
const cleanText = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** Builds the API routes (no Vite, no listen) so they can be tested in isolation. */
/** A ranger's field photo can show people and evidence: officers only on the public lists. */
function shareVerification(v: Verification, officer: boolean): Verification {
  if (officer || !v.photo) return v;
  const { photo, ...rest } = v;
  return rest;
}

export function createApp(deps: AppDeps) {
  const app = express();
  const now = () => deps.now?.() ?? new Date();
  const auth = deps.auth ?? authConfig();
  const clock = () => now().getTime();
  const officer = requireOfficer(auth, clock);
  const limiter = new LoginLimiter();
  let sseClients = 0;
  /** Open streams from the ranger phone app (/mobile-app/). */
  let fieldClients = 0;
  app.use(cors());
  app.use(express.json({ limit: '6mb' })); // boundary uploads can be a few MB of GeoJSON
  for (const route of deps.routes ?? []) app.use(route({ officer, now }));
  app.use(assistantRoutes({ store: deps.store, model: deps.assistant?.model ?? null, role: (req) => roleOf(auth, req, clock()),
    citizen: (req) => citizenOf(auth, req, clock()), history: deps.assistant?.history, speech: deps.assistant?.speech, now }));

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_PHOTO_BYTES, files: 1 },
    fileFilter: (_req, file, cb) => cb(null, PHOTO_TYPES.includes(file.mimetype)),
  });

  const citizenLimiter = new LoginLimiter();
  const queue = (watch: WatchEntry) => queueWatch(deps, watch, now());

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

  app.delete('/api/watches/:aoi_id', officer, async (req, res) => {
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
      if (watch.simulation) {
        res.status(409).json({ error: 'This is a simulated area — run a satellite pass in the simulator instead of a real rescan' });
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
  app.get('/api/alerts', async (req, res) => {
    try {
      const officer = roleOf(auth, req, clock()) === 'officer';
      const [alerts, verifications, rejections] = await Promise.all([
        deps.store.listAlerts(100), deps.store.listVerifications(), officer ? deps.store.listTransferRejections() : Promise.resolve([]),
      ]);
      const byId = new Map(verifications.map((v) => [v.targetId, shareVerification(v, officer)]));
      // Officers: a relayed check for the alert that was refused, unless a verdict came in after it
      const rejectedFor = new Map<string, TransferRejection>();
      for (const r of rejections) if (r.alertId && !rejectedFor.has(r.alertId)) rejectedFor.set(r.alertId, r); // newest first
      res.json(alerts.map((a) => {
        const v = byId.get(a.id), rej = rejectedFor.get(a.id);
        const out: AlertEvent = v ? { ...a, verification: v } : a;
        // a relayed verdict "came in" when it was uploaded, not when it was made in the field
        return rej && (!v || rej.at > (v.relay?.uploadedAt ?? v.at)) ? { ...out, transferRejection: rej } : out;
      }));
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
  app.post('/api/alerts/test', officer, async (req, res) => {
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
      res.json(buildDashboard(watches, alerts.filter((a) => !a.simulation).length, reports.length));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/health', async (_req, res) => {
    const redis = await deps.store.ping().catch(() => false);
    const extra = deps.health ? await deps.health().catch((e) => ({ healthError: String(e) })) : {};
    res.status(redis ? 200 : 503).json({ redis, auth: auth.pin ? 'pin' : 'open', ...extra });
  });

  // ── Live updates: Server-Sent Events fed by Redis pub/sub ─────────────────
  app.get('/api/stream', (req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`retry: 3000\n\n`);
    res.write(`event: hello\ndata: ${JSON.stringify({ at: now().toISOString() })}\n\n`);
    const field = req.query.client === 'field';
    sseClients++;
    if (field) fieldClients++;
    const send = (e: LiveEvent) => { res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); };
    const unsubscribe = deps.store.subscribeLive(send);
    const beat = setInterval(() => res.write(`: ping\n\n`), SSE_HEARTBEAT_MS);
    req.on('close', () => { clearInterval(beat); unsubscribe(); sseClients--; if (field) fieldClients--; });
  });

  // ── Ranger phone app ───────────────────────────────────────────────────────
  // How many phones are listening, and which URLs a phone on the same Wi-Fi
  // (or through PUBLIC_URL, e.g. an HTTPS tunnel) should open.
  app.get('/api/field/status', (req, res) => {
    const port = req.socket.localPort;
    const lan = lanAddresses(networkInterfaces()).map((ip) => `http://${ip}:${port}/mobile-app/`);
    const pub = process.env.PUBLIC_URL?.trim().replace(/\/+$/, '');
    res.json({
      fieldClients,
      urls: [...(pub ? [`${pub}/mobile-app/`] : []), ...lan],
      severities: DISPATCH_SEVERITIES,
    });
  });

  // Officer sends a spot to the rangers' phones. Published to Kafka like any
  // detected alert, so the notifier dedups it, sends Telegram/SMS/voice and
  // fans it out to every phone via Redis pub/sub → /api/stream.
  app.post('/api/alerts/dispatch', officer, async (req, res) => {
    if (!deps.eventsTopic) { res.status(501).json({ error: 'Alert events topic is not wired into this server' }); return; }
    const severity = parseSeverity(req.body?.severity);
    if (!severity) { res.status(400).json({ error: `severity must be one of ${DISPATCH_SEVERITIES.join(', ')}` }); return; }
    try {
      const aoiId = cleanText(req.body?.aoi_id, 64);
      let coords: Coords | null;
      let name = cleanText(req.body?.name, 80);
      let linked = '';
      if (aoiId) {
        const watch = await deps.store.getWatch(aoiId);
        if (!watch) { res.status(404).json({ error: `Watched area ${aoiId} not found` }); return; }
        coords = watch.coords;
        name ||= watch.name;
        linked = watch.aoi_id;
      } else {
        coords = parseCoords(req.body?.coords);
        if (!coords) { res.status(400).json({ error: `Give aoi_id of a watched area, or ${COORDS_ERROR}` }); return; }
        // A spot near a watched area inherits its satellite images on the phone
        linked = (await deps.store.watchesNear(coords, REPORT_LINK_KM))[0] ?? '';
      }
      name ||= `${coords.lat.toFixed(4)}, ${coords.lng.toFixed(4)}`;
      const alert = buildFieldCheckAlert({
        coords, name, aoi_id: linked, severity,
        note: cleanText(req.body?.note, DISPATCH_NOTE_MAX) || undefined,
        by: cleanText(req.body?.by, 60) || undefined,
      }, now());
      await deps.producer.send(alert, deps.eventsTopic);
      console.log(`[API] Field dispatch ${alert.id} (${severity}) → ${deps.eventsTopic}; ${fieldClients} phone(s) listening`);
      res.status(202).json({ alert, fieldClients });
    } catch (err) {
      res.status(503).json({ error: `Could not dispatch: ${(err as Error).message}` });
    }
  });

  // Before/after satellite crops for one alert — the phone saves them for offline use
  /** The script of a voice call, fetched by Twilio (random id, 30 min; see alerts/voice_twiml.ts). */
  app.all('/api/voice/twiml/:id', (req, res) => {
    const twiml = getTwiml(req.params.id);
    if (!twiml) { res.status(404).type('text/xml').send('<Response><Hangup/></Response>'); return; }
    res.type('text/xml').send(twiml);
  });

  /** One alert (with its field check): the phone app fills in an alert it opened from an SMS link. */
  app.get('/api/alerts/:id', async (req, res) => {
    try {
      const alert = (await deps.store.listAlerts()).find((a) => a.id === req.params.id);
      if (!alert) { res.status(404).json({ error: 'Not found' }); return; }
      const v = (await deps.store.listVerifications()).find((x) => x.targetId === alert.id);
      res.json(v ? { ...alert, verification: shareVerification(v, roleOf(auth, req, clock()) === 'officer') } : alert);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/alerts/:id/images', async (req, res) => {
    try {
      const alert = (await deps.store.listAlerts()).find((a) => a.id === req.params.id);
      if (!alert) { res.status(404).json({ error: 'Not found' }); return; }
      const images = alert.aoi_id ? await imagesFor(alert, deps.store) : {};
      res.set('Cache-Control', 'private, max-age=3600').json(images);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Officer sign-in ────────────────────────────────────────────────────────
  app.post('/api/auth/login', (req, res) => {
    if (!auth.pin) { res.json({ role: 'officer', open: true, ...issueToken(auth, now().getTime()) }); return; }
    const key = req.ip ?? 'unknown';
    if (limiter.blocked(key)) { res.status(429).json({ error: 'Too many attempts — wait a minute' }); return; }
    if (!pinMatches(auth, req.body?.pin)) { limiter.fail(key); res.status(401).json({ error: 'Wrong PIN' }); return; }
    limiter.reset(key);
    res.json({ role: 'officer', ...issueToken(auth, now().getTime()) });
  });

  app.get('/api/auth/me', (req, res) => {
    res.json({ role: roleOf(auth, req, clock()), open: !auth.pin });
  });

  // ── Live numbers for the landing page ─────────────────────────────────────
  app.get('/api/stats', async (_req, res) => {
    try {
      const [allWatches, alerts, metrics, verifications, reports] = await Promise.all([
        deps.store.listWatches(), deps.store.listAlerts(), deps.store.listScanMetrics(200),
        deps.store.listVerifications(), deps.store.listReports(),
      ]);
      const watches = allWatches.filter((w) => !w.simulation); // simulated forest isn't real monitoring
      const t = now().getTime();
      const dash = buildDashboard(watches, alerts.filter((a) => !a.simulation).length, reports.length);
      const m = summarizeMetrics(metrics, now());
      const acc = computeAccuracy(alerts, verifications, reports);
      const ranked = [...watches].filter((w) => w.lastScanAt)
        .sort((a, b) => PRIORITY_RANK[b.lastPriority ?? 'low'] - PRIORITY_RANK[a.lastPriority ?? 'low'] || (b.lastLostSqKm ?? 0) - (a.lastLostSqKm ?? 0));
      const f = ranked[0];
      res.json({
        watched: watches.length,
        monitoredSqKm: Math.round(watches.length * DEFAULT_AOI_SIZE_KM * DEFAULT_AOI_SIZE_KM * 100) / 100,
        states: dash.byState.filter((s) => s.state !== 'Unknown').length,
        scans24h: m.scans24h,
        medianScanSec: m.p50Ms != null ? Math.round(m.p50Ms / 100) / 10 : null,
        alerts7d: alerts.filter((a) => isModelAlert(a) && t - Date.parse(a.createdAt) <= 7 * 86400e3).length,
        lostHa: Math.round(dash.totals.lostHa * 10) / 10,
        co2Tonnes: Math.round(dash.totals.co2Tonnes),
        atRisk: (dash.byPriority.high ?? 0) + (dash.byPriority.critical ?? 0),
        precision: acc.precision,
        verified: acc.alerts.verified,
        featured: f ? {
          aoi_id: f.aoi_id, name: f.name, state: f.state ?? null, coords: f.coords, priority: f.lastPriority ?? 'pending',
          lostHa: (f.lastLostSqKm ?? 0) * 100, drivers: f.lastDrivers ?? [], confidence: f.lastConfidence ?? null,
          confirmation: f.lastConfirmation ?? null, scannedAt: f.lastScanAt, tileKm: DEFAULT_AOI_SIZE_KM,
        } : null,
      });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/hotspots', async (_req, res) => {
    if (!deps.hotspots) { res.status(501).json({ error: 'Hotspot feed not configured' }); return; }
    try { res.json(await deps.hotspots()); } catch (err) { res.status(503).json({ error: (err as Error).message }); }
  });

  // ── Chart data ─────────────────────────────────────────────────────────────
  app.get('/api/dashboard/series', async (req, res) => {
    try {
      const days = Math.min(Math.max(Number(req.query.days) || 60, 7), 180);
      const [watches, alerts] = await Promise.all([deps.store.listWatches(), deps.store.listAlerts()]);
      const summaries = new Map<string, ScanSummary[]>(
        await Promise.all(watches.map(async (w) => [w.aoi_id, await deps.store.getScanSummaries(w.aoi_id)] as [string, ScanSummary[]])),
      );
      res.json(dashboardSeries(summaries, alerts, now(), days));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/system', async (_req, res) => {
    try {
      const [metrics, counters, redis] = await Promise.all([
        deps.store.listScanMetrics(), deps.store.getCounters(), deps.store.ping().catch(() => false),
      ]);
      const extra = deps.system ? await deps.system().catch((e) => ({ systemError: (e as Error).message })) : {};
      res.json({
        at: now().toISOString(), redis, sseClients, counters,
        metrics: summarizeMetrics(metrics, now()),
        process: { uptimeSec: Math.round(process.uptime()), rssMb: Math.round(process.memoryUsage().rss / 1048576) },
        ...extra,
      });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Field verification → measured accuracy ────────────────────────────────
  app.get('/api/accuracy', async (_req, res) => {
    try {
      const [alerts, verifications, reports] = await Promise.all([
        deps.store.listAlerts(), deps.store.listVerifications(), deps.store.listReports(),
      ]);
      res.json(computeAccuracy(alerts, verifications, reports));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  const verify = (kind: Verification['kind']) => async (req: express.Request, res: express.Response) => {
    const verdict = req.body?.verdict;
    if (!VERDICTS.includes(verdict)) { res.status(400).json({ error: `verdict must be one of ${VERDICTS.join(', ')}` }); return; }
    // Optional phone GPS fix: where the checker stood
    const rawLoc = req.body?.location;
    const location = rawLoc == null ? null : parseCoords(rawLoc);
    if (rawLoc != null && !location) { res.status(400).json({ error: `location: ${COORDS_ERROR}` }); return; }
    const acc = Number(req.body?.accuracyM);
    const photo = req.body?.photo;
    if (photo != null && !isFieldPhoto(photo)) {
      const tooBig = typeof photo === 'string' && photo.length > MAX_PHOTO_CHARS;
      res.status(tooBig ? 413 : 400).json({ error: tooBig ? `photo must be under ${MAX_PHOTO_CHARS} base64 characters (~12 KB JPEG)` : 'photo must be a base64 JPEG' });
      return;
    }
    try {
      const target = kind === 'alert'
        ? (await deps.store.listAlerts()).find((a) => a.id === req.params.id)
        : (await deps.store.listReports()).find((r) => r.id === req.params.id);
      if (!target) { res.status(404).json({ error: 'Not found' }); return; }
      const v: Verification = {
        targetId: req.params.id, kind, verdict,
        ...(cleanText(req.body?.note, 500) ? { note: cleanText(req.body?.note, 500) } : {}),
        ...(cleanText(req.body?.by, 60) ? { by: cleanText(req.body?.by, 60) } : {}),
        at: now().toISOString(),
        ...(location ? {
          location,
          distanceM: Math.round(distanceKm(location, target.coords) * 1000),
          ...(Number.isFinite(acc) && acc >= 0 ? { accuracyM: Math.round(acc) } : {}),
        } : {}),
        ...(photo ? { photo } : {}),
      };
      await deps.store.saveVerification(v);
      res.json(v);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  };
  app.post('/api/alerts/:id/verify', officer, verify('alert'));
  app.post('/api/reports/:id/verify', officer, verify('report'));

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

  app.delete('/api/regions/:id', officer, async (req, res) => {
    try {
      const removed = await deps.store.deleteRegion(req.params.id);
      res.status(removed ? 200 : 404).json(removed ? { removed: true } : { error: 'Not found' });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Legal boundaries (leases, approved diversions, no-go zones) ───────────
  app.post('/api/boundaries', officer, async (req, res) => {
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

  app.delete('/api/boundaries/:id', officer, async (req, res) => {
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

      // Signed-in citizens get the report in "My reports"; anonymous reports still work
      const userId = citizenOf(auth, req, clock());
      const user = userId ? await deps.store.getUser(userId) : null;
      const reporter = user?.name ?? cleanText(req.body?.reporter, 60);
      const report: CitizenReport = {
        id: `rpt_${Math.random().toString(36).slice(2, 11)}`,
        coords,
        category,
        note: cleanText(req.body?.note, 1000),
        ...(reporter ? { reporter } : {}),
        ...(user ? { userId: user.id } : {}),
        photoMime: photo ? req.file!.mimetype : null,
        createdAt: now().toISOString(),
        nearbyAois: await deps.store.watchesNear(coords, REPORT_LINK_KM),
        locationSource,
      };
      await deps.store.saveReport(report, photo);
      try { deps.onReport?.(report, photo, user?.name); } catch { /* notification is best-effort */ }
      res.json(report);
    } catch (err) {
      res.status(503).json({ error: `Could not save report: ${(err as Error).message}` });
    }
  });

  app.get('/api/reports', async (req, res) => {
    try {
      const [reports, verifications] = await Promise.all([deps.store.listReports(), deps.store.listVerifications()]);
      // Public list: who filed a report (name, account id) and field photos are for officers only
      const officer = roleOf(auth, req, clock()) === 'officer';
      const byId = new Map(verifications.map((v) => [v.targetId, shareVerification(v, officer)]));
      res.json(reports.map((r) => {
        const { reporter, userId, ...rest } = r;
        const out = officer ? r : rest;
        return byId.has(r.id) ? { ...out, verification: byId.get(r.id) } : out;
      }));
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

  // ── Citizen accounts ("My reports") ───────────────────────────────────────
  const citizenSession = (user: { id: string; name: string; login: string }) => ({
    ...issueCitizenToken(auth, user.id, now().getTime()),
    user: { id: user.id, name: user.name, login: maskLogin(user.login) },
  });

  app.post('/api/citizen/register', async (req, res) => {
    const key = `reg:${req.ip ?? 'unknown'}`;
    if (citizenLimiter.blocked(key)) { res.status(429).json({ error: 'Too many attempts — wait a minute' }); return; }
    const v = validateRegistration(req.body);
    if ('error' in v) { citizenLimiter.fail(key); res.status(400).json({ error: v.error }); return; }
    try {
      const user = makeUser(v, now());
      if (!(await deps.store.createUser(user))) {
        citizenLimiter.fail(key);
        res.status(409).json({ error: 'An account with this number/email already exists — sign in instead' });
        return;
      }
      res.json(citizenSession(user));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.post('/api/citizen/login', async (req, res) => {
    const key = `login:${req.ip ?? 'unknown'}`;
    if (citizenLimiter.blocked(key)) { res.status(429).json({ error: 'Too many attempts — wait a minute' }); return; }
    try {
      const login = normalizeLogin(req.body?.login);
      const user = login ? await deps.store.findUserByLogin(login) : null;
      if (!user || !passwordMatches(user.passwordHash, req.body?.password)) {
        citizenLimiter.fail(key);
        res.status(401).json({ error: 'Wrong mobile number/email or password' });
        return;
      }
      citizenLimiter.reset(key);
      res.json(citizenSession(user));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  /** The signed-in citizen's profile and every report they filed, with progress. */
  app.get('/api/citizen/me', async (req, res) => {
    const userId = citizenOf(auth, req, clock());
    if (!userId) { res.status(401).json({ error: 'Sign in to see your reports' }); return; }
    try {
      const user = await deps.store.getUser(userId);
      if (!user) { res.status(401).json({ error: 'Account not found — please sign in again' }); return; }
      const [reports, verifications, alerts, watches] = await Promise.all([
        deps.store.listReports(), deps.store.listVerifications(), deps.store.listAlerts(), deps.store.listWatches(),
      ]);
      const vBy = new Map(verifications.map((v) => [v.targetId, v]));
      const names = new Map(watches.map((w) => [w.aoi_id, w.name]));
      const mine = reports.filter((r) => r.userId === userId).map((r) => reportProgress(r, vBy.get(r.id), alerts, names));
      res.json({ user: { id: user.id, name: user.name, login: maskLogin(user.login), createdAt: user.createdAt }, reports: mine, stats: citizenStats(mine) });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Evidence registry (fingerprint + QR on every PDF) ──────────────────────
  const currentFacts = async (kind: 'area' | 'report', id: string) => {
    if (kind === 'area') {
      const rec = await deps.store.getAreaHistory(id);
      return rec && rec.status === 'done' ? areaFacts(rec) : null;
    }
    const report = (await deps.store.listReports()).find((r) => r.id === id);
    if (!report) return null;
    const photo = report.photoMime ? await deps.store.getReportPhoto(id) : null;
    return reportFacts(report, photo?.data ?? null);
  };

  app.post('/api/evidence', async (req, res) => {
    const kind = req.body?.kind;
    const id = cleanText(req.body?.id, 64);
    if ((kind !== 'area' && kind !== 'report') || !id) { res.status(400).json({ error: 'kind must be "area" or "report", with an id' }); return; }
    try {
      const facts = await currentFacts(kind, id);
      if (!facts) { res.status(404).json({ error: kind === 'area' ? 'No finished scan for this area' : 'Report not found' }); return; }
      const e = buildEvidence(kind, id, facts, now());
      // Same facts on the same day → same reference; keep the first issue time
      const existing = await deps.store.getEvidence(e.ref);
      if (existing && existing.hash === e.hash) { res.json(existing); return; }
      await deps.store.saveEvidence(e);
      res.json(e);
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  app.get('/api/evidence/:ref', async (req, res) => {
    const ref = req.params.ref.toUpperCase();
    if (!EVIDENCE_REF.test(ref)) { res.status(400).json({ error: 'Reference looks like CW-20261204-1A2B3C4D' }); return; }
    try {
      const e = await deps.store.getEvidence(ref);
      if (!e) { res.status(404).json({ error: 'No report was issued with this reference' }); return; }
      const check = checkEvidence(e, await currentFacts(e.kind, e.targetId));
      res.json({ ...e, ...check });
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  // ── Ranger response desk ──────────────────────────────────────────────────
  app.get('/api/ranger', officer, async (_req, res) => {
    try {
      const [alerts, acks, escalations, verifications, reports, rejections] = await Promise.all([
        deps.store.listAlerts(), deps.store.listAcks(), deps.store.listEscalations(), deps.store.listVerifications(), deps.store.listReports(),
        deps.store.listTransferRejections(20),
      ]);
      res.json(rangerSummary({ alerts, acks, escalations, verifications, reports, rejections, now: now() }));
    } catch (err) {
      res.status(503).json({ error: (err as Error).message });
    }
  });

  /** "On my way" from the web or phone — stops the escalation timer. */
  app.post('/api/alerts/:id/ack', officer, async (req, res) => {
    try {
      const alert = (await deps.store.listAlerts()).find((a) => a.id === req.params.id);
      if (!alert) { res.status(404).json({ error: 'Not found' }); return; }
      const existing = (await deps.store.listAcks()).find((a) => a.alertId === alert.id);
      if (existing) { res.json(existing); return; }
      const ack = { alertId: alert.id, by: cleanText(req.body?.by, 60) || 'Officer', via: req.body?.via === 'phone' ? 'phone' as const : 'web' as const, at: now().toISOString() };
      await deps.store.saveAck(ack);
      res.json(ack);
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

export function buildDashboard(allWatches: WatchEntry[], alertCount: number, reportCount: number): DashboardSummary {
  // Simulated areas are a demo of the pipeline, not monitored forest
  const watches = allWatches.filter((w) => !w.simulation);
  const byPriority: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0, pending: 0 };
  const byDriver: Record<string, number> = {};
  const states = new Map<string, { state: string; watched: number; atRisk: number; lostHa: number; co2Tonnes: number }>();
  let lostHa = 0, co2 = 0, protectedHits = 0, likelyIllegal = 0;

  for (const w of watches) {
    const p = w.lastPriority ?? 'pending';
    byPriority[p] = (byPriority[p] ?? 0) + 1;
    for (const d of w.lastDrivers ?? []) byDriver[d] = (byDriver[d] ?? 0) + 1;
    const ha = (w.lastLostSqKm ?? 0) * 100;
    const t = w.lastCo2Tonnes ?? estimateCarbon(w.lastLostSqKm ?? 0).co2Tonnes;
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
