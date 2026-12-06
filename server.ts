import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createApp } from './backend/app';
import { makeAssistantModel } from './backend/assistant/model';
import { MemoryChatHistory, PgChatHistory } from './backend/assistant/history';
import { makeSpeechModel } from './backend/assistant/speech';
import { connectArchive, durable, syncOnStart } from './backend/db/durable_store';
import { processMonitoringJob, runJobOnce, JOB_CLAIM_TTL_SECONDS, type MonitoringJob } from './backend/pipeline';
import {
  DeforestationProducer, DeforestationConsumer, KAFKA_TOPIC, EVENTS_TOPIC, FIRE_TOPIC, REGION_TOPIC, REGION_PARTITIONS, consumerLag,
  RISK_TOPIC, RISK_TRIGGER_TOPIC,
  type TopicLag,
} from './backend/distributed/kafka_wrapper';
import { RedisWatcherState } from './backend/distributed/redis_wrapper';
import { RedisSharedCache, cacheStats } from './backend/distributed/shared_cache';
import { fetchBands, selectClearestScene } from './backend/data_fetcher/sentinel_fetcher';
import { processRegionTile } from './backend/regions';
import { getRoboflowApiKey } from './backend/ai/yolo_engine';
import { getFireDetectionsInBox, getFireHotspots, getFirmsKey } from './backend/sources/firms';
import { getProtectedBoundaries } from './backend/sources/wdpa';
import axios from 'axios';
import { retryingHttp } from './backend/distributed/retry_http';
import { getHotspots, type HotspotFeed } from './backend/sources/hotspots';
import { buildScanDeps } from './backend/scan_deps';
import { simRoutes } from './backend/sim/routes';
import { fetchRealTile } from './backend/sim/real_tile';
import { autopilotRoutes } from './backend/autopilot/routes';
import { riskMapChat, riskMapSettings } from './backend/riskmap/settings';
import { riskMapRoutes } from './backend/riskmap/routes';
import { liveLayers, liveRadar, processRiskJob, type RiskJob } from './backend/riskmap/job';
import { handleRiskTrigger, type TriggerCandidate } from './backend/riskmap/triggers';
import { riskMapSweep } from './backend/riskmap/sweep';
import { telegramRiskSender } from './backend/riskmap/telegram';
import { fetchWorldCoverRasters } from './backend/autopilot/plan';
import { autopilotSweep, searchNewImages, AUTOPILOT_CHECK_MINUTES } from './backend/autopilot/watch';
import { transferRoutes } from './backend/field_transfer';
import { handleAlertEvent, sendTestAlert } from './backend/alerts/notifier';
import { defaultChannels, TelegramChannel } from './backend/alerts/channels';
import { TelegramBot } from './backend/alerts/telegram_bot';
import { escalationSweep } from './backend/alerts/escalation';
import { queueWatch, newAoiId } from './backend/app';
import { rescanSweep, fireSweep, startScheduler } from './backend/scheduler';
import { authConfig } from './backend/auth';
import { mountFieldAppStatic, mountFieldAppFallback, devAllowedHosts } from './backend/field_app';
import type { AlertEvent } from './backend/store';

const PORT = Number(process.env.PORT) || 3000;
/** Forest simulator (HackBites demo): /api/sim/* and the #/sim page. Off unless SIM_ENABLED=true. */
const SIM_ENABLED = process.env.SIM_ENABLED === 'true';
/** Autopilot (whole-district monitoring): on unless AUTOPILOT_ENABLED=false. */
const AUTOPILOT_ENABLED = process.env.AUTOPILOT_ENABLED !== 'false';
/** Night watch, the poaching risk map (terrain, water, canopy, access → top 1 % each evening): on unless RISKMAP_ENABLED=false. Officers only. */
const RISKMAP_ENABLED = process.env.RISKMAP_ENABLED !== 'false';

async function startServer() {
  // Fail fast on a missing/placeholder key instead of failing every job later
  getRoboflowApiKey();
  const auth = authConfig();
  if (!auth.pin) console.warn('[Auth] OFFICER_PIN not set — officer-only actions are open to everyone (development mode)');

  const redisStore = new RedisWatcherState();
  // Postgres keeps a durable copy of every important write; Redis stays the hot store and is read as before
  const archive = await connectArchive();
  if (archive) {
    try {
      const sync = await syncOnStart(redisStore, archive);
      if (sync.action === 'restored') console.log(`[Postgres] Redis was empty — restored ${sync.watches} watches, ${sync.alerts} alerts, ${sync.reports} reports from Postgres`);
      if (sync.action === 'backfilled') console.log(`[Postgres] First run — copied ${sync.report.watches} watches, ${sync.report.scans} scans, ${sync.report.alerts} alerts, ${sync.report.reports} reports from Redis`);
    } catch (err) {
      console.warn('[Postgres] Start-up sync failed (the app keeps running):', (err as Error).message);
    }
  }
  const store = archive ? durable(redisStore, archive) : redisStore;
  const producer = new DeforestationProducer();
  const scanWorker = new DeforestationConsumer('canopywatch-workers', [KAFKA_TOPIC]);
  const notifier = new DeforestationConsumer('canopywatch-notifier', [EVENTS_TOPIC, FIRE_TOPIC]);
  const regionWorker = new DeforestationConsumer('canopywatch-region-workers', [REGION_TOPIC], REGION_PARTITIONS);
  const channels = defaultChannels();
  const publish = (event: AlertEvent) => producer.send(event, EVENTS_TOPIC);

  // ── Real scan dependencies (shared Redis cache, context sources, alerting) ─
  // Built once and shared by the scan worker and the forest simulator.
  const scan = buildScanDeps({ store, cache: new RedisSharedCache(store.redis), publish });
  const { http, ctx } = scan;

  // Scan worker: consumes monitoring jobs and runs the full pipeline.
  // processMonitoringJob never throws — failures are stored as status 'failed'.
  // runJobOnce: Kafka is at-least-once; a Redis claim on jobId makes the worker idempotent.
  await scanWorker.onMessage(async (message: MonitoringJob) => {
    const outcome = await runJobOnce(message, (id, ttl) => store.claimJob(id, ttl), (job) => processMonitoringJob(job, scan.pipelineDeps()));
    if (outcome === 'duplicate') await store.incrCounter('duplicates_skipped').catch(() => {});
  });

  // Region workers: screen tiles in parallel (one per partition); flagged tiles → full scan jobs
  await regionWorker.onMessage(async (job) => {
    // At-least-once delivery: run each tile job once (Autopilot re-screen ids are deterministic)
    if (job?.jobId && !(await store.claimJob(job.jobId, JOB_CLAIM_TTL_SECONDS))) return;
    await processRegionTile(job, {
      store,
      screen: {
        selectScene: (coords, bbox, window, opts) => selectClearestScene(coords, bbox, window, opts, http),
        fetchBands: (sceneId, bbox, size) => fetchBands(sceneId, bbox, size, http),
      },
      enqueue: (scanJob) => producer.send(scanJob),
    });
    await store.incrCounter('region_tiles').catch(() => {});
  });

  // Notifier: Redis dedup + Telegram / WhatsApp / SMS fan-out
  await notifier.onMessage(async (event: AlertEvent) => {
    await handleAlertEvent(event, { store, channels });
    await store.incrCounter('alert_events').catch(() => {});
  });

  // Two-way Telegram bot: buttons under alerts (verify / on my way), commands, citizen reports
  const tgCreds = channels.find((c): c is TelegramChannel => c instanceof TelegramChannel)?.credentials ?? null;
  const escalationChat = process.env.TELEGRAM_ESCALATION_CHAT_ID?.trim() || null;
  const bot = tgCreds ? new TelegramBot({
    ...tgCreds, escalationChatId: escalationChat, store,
    startScan: async (coords, name) => {
      const aoi_id = newAoiId();
      await queueWatch({ store, producer }, { aoi_id, userId: 'telegram', name, coords, createdAt: new Date().toISOString() }, new Date());
      return { aoi_id };
    },
  }) : null;
  if (bot && process.env.TELEGRAM_BOT_POLL !== 'false') bot.start();
  const voice = channels.find((c) => c.name === 'voice') ?? null;

  // Night watch (poaching risk map): Kafka jobs map 10 km parts one at a time; triggers are deduplicated
  // in Redis; tonight's list and triggers go to the VanRakshak group (no separate group, decided 2026-12-06)
  const risk = riskMapChat(process.env, !!tgCreds);
  const riskSettings = riskMapSettings(process.env, risk.setup);
  const riskSender = RISKMAP_ENABLED && tgCreds && risk.chatId ? telegramRiskSender({ token: tgCreds.token, chatId: risk.chatId }) : null;
  // Big satellite crops: retried, but NOT kept in the Redis crop cache (Error Log: a 310 MB dump filled the disk)
  const riskHttp = retryingHttp(axios);
  const enqueueRisk = (job: RiskJob) => producer.send(job, RISK_TOPIC);
  const publishTrigger = (c: TriggerCandidate) => producer.send(c, RISK_TRIGGER_TOPIC);
  const riskWorker = RISKMAP_ENABLED ? new DeforestationConsumer('canopywatch-risk-workers', [RISK_TOPIC]) : null;
  const riskNotifier = RISKMAP_ENABLED ? new DeforestationConsumer('canopywatch-risk-notifier', [RISK_TRIGGER_TOPIC]) : null;
  if (riskWorker && riskNotifier) {
    const layers = liveLayers(riskHttp, new RedisSharedCache(store.redis));
    const radar = liveRadar(riskHttp);
    // processRiskJob / handleRiskTrigger never throw (a part always ends ready or failed)
    await riskWorker.onMessage(async (job: RiskJob) => {
      await processRiskJob(job, { store, layers, radar, publishTrigger, topShare: riskSettings.topShare });
    });
    await riskNotifier.onMessage(async (c: unknown) => {
      await handleRiskTrigger(c, { store, send: riskSender, tzOffsetMin: riskSettings.tzOffsetMin, topShare: riskSettings.topShare });
    });
    console.log(risk.setup === 'ok'
      ? `[RiskMap] Night watch on: tonight's top ${riskSettings.topShare * 100}% goes to the VanRakshak Telegram group at ${riskSettings.briefTime}`
      : "[RiskMap] Night watch on, Telegram off: set up the Telegram bot (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID). Tonight's list stays on the dashboard and phones");
  }

  startScheduler({
    escalate: () => escalationSweep({ store, notify: bot ? (a, min) => bot.sendEscalation(a, min) : undefined, voice }),
    rescan: () => rescanSweep({ store, enqueue: (job) => producer.send(job) }),
    ...(AUTOPILOT_ENABLED ? {
      autopilot: () => autopilotSweep({
        store, search: (bounds, since) => searchNewImages(bounds, since, http),
        enqueue: (job) => producer.send(job, REGION_TOPIC),
      }),
      autopilotIntervalMinutes: AUTOPILOT_CHECK_MINUTES,
    } : {}),
    fires: () => fireSweep({
      store,
      getFires: (coords) => getFireHotspots(coords),
      publish: (event) => producer.send(event, FIRE_TOPIC),
    }),
    ...(RISKMAP_ENABLED ? {
      riskmap: () => riskMapSweep({
        store, settings: riskSettings, enqueue: enqueueRisk, publishTrigger, send: riskSender,
        firms: getFirmsKey() ? async (box) => {
          const r = await getFireDetectionsInBox(box, { days: 2 }, riskHttp);
          if (r.errors.length) console.warn(`[RiskMap] NASA FIRMS: ${r.errors.join('; ')}`);
          return r.enabled ? { hotspots: r.hotspots, errors: r.errors } : null;
        } : null,
      }),
    } : {}),
  });

  // Kafka lag is cheap but needs an admin round-trip — refresh at most every 5 s
  let lagCache: { at: number; value: TopicLag[] | { error: string } } | null = null;
  const lag = async () => {
    if (lagCache && Date.now() - lagCache.at < 5000) return lagCache.value;
    const value = await consumerLag([
      { groupId: 'canopywatch-workers', topic: KAFKA_TOPIC },
      { groupId: 'canopywatch-region-workers', topic: REGION_TOPIC },
      { groupId: 'canopywatch-notifier', topic: EVENTS_TOPIC },
      { groupId: 'canopywatch-notifier', topic: FIRE_TOPIC },
      ...(RISKMAP_ENABLED ? [
        { groupId: 'canopywatch-risk-workers', topic: RISK_TOPIC },
        { groupId: 'canopywatch-risk-notifier', topic: RISK_TRIGGER_TOPIC },
      ] : []),
    ]).catch((err) => ({ error: (err as Error).message }));
    lagCache = { at: Date.now(), value };
    return value;
  };

  // Hotspots change through the day; refresh every 15 min
  let hotspotCache: { at: number; value: Promise<HotspotFeed> } | null = null;
  const hotspots = () => {
    if (!hotspotCache || Date.now() - hotspotCache.at > 15 * 60e3) {
      const value = getHotspots({ coverAt: ctx.coverAt, stateAt: ctx.stateAt });
      value.catch(() => { hotspotCache = null; });
      hotspotCache = { at: Date.now(), value };
    }
    return hotspotCache.value;
  };

  // Forest simulator: synthetic imagery, but the real context, legal check and alerting
  const real = scan.pipelineDeps();
  const routes = [
    // Field checks relayed phone-to-phone by QR (airplane mode), uploaded when a phone gets signal
    transferRoutes({ store, requireSignature: process.env.TRANSFER_REQUIRE_SIGNATURE === 'true' }),
    ...(AUTOPILOT_ENABLED ? [autopilotRoutes({
      store, producer, regionTopic: REGION_TOPIC, fetchRasters: (bbox) => fetchWorldCoverRasters(bbox, http),
      searchImages: (bounds, since) => searchNewImages(bounds, since, http),
    })] : []),
    ...(RISKMAP_ENABLED ? [riskMapRoutes({
      store, settings: riskSettings, enqueue: enqueueRisk,
      protectedAt: (p) => getProtectedBoundaries({ minLng: p.lng - 0.0005, minLat: p.lat - 0.0005, maxLng: p.lng + 0.0005, maxLat: p.lat + 0.0005 }, http),
    })] : []),
    ...(SIM_ENABLED ? [simRoutes({
    store,
    // "Real forest": seed the simulated tile from its newest clear Sentinel-2 image
    fetchRealTile: (coords) => fetchRealTile(coords, http),
    real: {
      context: real.context, fetchBiomass: real.fetchBiomass, previousLoss: real.previousLoss, onProgress: real.onProgress,
      afterScan: (record) => scan.afterScan(record, Date.now()),
    },
  })] : []),
  ];
  if (SIM_ENABLED) console.log('[Sim] Forest simulator enabled — simulated alerts go to the real channels, labelled [SIMULATION]');

  const assistantModel = makeAssistantModel();
  console.log(assistantModel ? '[Assistant] Gemini assistant enabled' : '[Assistant] Off — set a real GEMINI_API_KEY in .env to enable the chat assistant');
  if (assistantModel) console.log(archive ? '[Assistant] Chat history saved in Postgres' : '[Assistant] Chat history kept in memory only (set DATABASE_URL to keep it across restarts)');
  const app = createApp({
    store,
    assistant: { model: assistantModel, speech: makeSpeechModel(), history: archive ? new PgChatHistory(archive.pool) : new MemoryChatHistory() },
    routes,
    producer,
    regionTopic: REGION_TOPIC,
    eventsTopic: EVENTS_TOPIC,
    auth,
    hotspots,
    onReport: (report, photo, reporterName) => {
      if (bot && process.env.TELEGRAM_REPORTS !== 'false') void bot.sendReport(report, photo, reporterName);
    },
    alerts: {
      languages: () => Object.fromEntries(channels.filter((c) => c.enabled).map((c) => [c.name, c.lang ?? 'en'])),
      sendTest: (lang) => sendTestAlert(channels, lang),
    },
    system: async () => ({
      kafka: {
        lag: await lag(),
        consumers: { scanWorker: scanWorker.isRunning, regionWorker: regionWorker.isRunning, notifier: notifier.isRunning },
        producer: producer.isConnected,
        regionPartitions: REGION_PARTITIONS,
      },
      cache: cacheStats,
    }),
    health: async () => ({
      postgres: archive ? archive.stats : null,
      kafka: {
        producer: producer.isConnected, scanWorker: scanWorker.isRunning, notifier: notifier.isRunning, regionWorker: regionWorker.isRunning,
        ...(riskWorker && riskNotifier ? { riskWorker: riskWorker.isRunning, riskNotifier: riskNotifier.isRunning } : {}),
      },
      features: {
        roboflow: true,
        isroBhuvan: true,
        wdpa: true,
        sentinel1: true,
        sim: SIM_ENABLED,
        autopilot: AUTOPILOT_ENABLED,
        nightwatch: RISKMAP_ENABLED,
        firms: !!getFirmsKey(),
        ...Object.fromEntries(channels.map((c) => [c.name, c.enabled])),
      },
    }),
  });

  // Ranger phone app: service worker, manifest and icons at fixed URLs (dev and prod)
  mountFieldAppStatic(app);

  // Vite dev middleware or static production build (`tsx server.ts --prod` works on Windows too)
  const production = process.env.NODE_ENV === 'production' || process.argv.includes('--prod');
  if (!production) {
    // allowedHosts: let phones reach the dev server through an HTTPS tunnel (cloudflared / ngrok)
    const vite = await createViteServer({ server: { middlewareMode: true, allowedHosts: devAllowedHosts() }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    mountFieldAppFallback(app, distPath);
    app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VanRakshak running on http://localhost:${PORT}`);
    console.log(`Ranger phone app:   http://<this-PC's-Wi-Fi-IP>:${PORT}/mobile-app/  (Dashboard → Field phones shows the exact link + QR)`);
  });
}

startServer().catch((err) => {
  console.error('[Fatal] Failed to start server:', err);
  process.exit(1);
});
