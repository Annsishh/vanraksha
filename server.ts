import 'dotenv/config';
import axios from 'axios';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createApp } from './backend/app';
import { processMonitoringJob, runJobOnce, type MonitoringJob } from './backend/pipeline';
import {
  DeforestationProducer, DeforestationConsumer, KAFKA_TOPIC, EVENTS_TOPIC, FIRE_TOPIC, REGION_TOPIC, REGION_PARTITIONS, consumerLag,
  type TopicLag,
} from './backend/distributed/kafka_wrapper';
import { RedisWatcherState } from './backend/distributed/redis_wrapper';
import { RedisSharedCache, cachingHttp, memo, pointKey, sha1, cacheStats } from './backend/distributed/shared_cache';
import {
  fetchTimeseriesImages, fetchBands, findRecentClearPair, selectClearestScene, fetchNdviSeries, DEFAULT_AOI_SIZE_KM,
  type HttpClient,
} from './backend/data_fetcher/sentinel_fetcher';
import { fetchRadarStack } from './backend/data_fetcher/sentinel1_fetcher';
import { processRegionTile } from './backend/regions';
import { detectDeforestationSegments, getRoboflowApiKey } from './backend/ai/yolo_engine';
import { getIsroContext, stateAt } from './backend/sources/bhuvan';
import { getOsmContext, getExposureContext } from './backend/sources/overpass';
import { getFireHotspots, getFirmsKey } from './backend/sources/firms';
import { getTerrain, getRainfall, getElevations } from './backend/sources/openmeteo';
import { getProtectedAreas, getProtectedBoundaries } from './backend/sources/wdpa';
import { getLandcoverReference, coverAtPoint, findItem } from './backend/sources/landcover';
import { getBiomassCarbon } from './backend/sources/biomass';
import { getHotspots, type HotspotFeed } from './backend/sources/hotspots';
import { onScanComplete } from './backend/alerts/evaluate';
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
/** Bands are 10 m/pixel natively → one pixel per 10 m of tile. */
const BAND_SIZE_PX = Math.round((DEFAULT_AOI_SIZE_KM * 1000) / 10);
const DAY = 24 * 3600;

async function startServer() {
  // Fail fast on a missing/placeholder key instead of failing every job later
  getRoboflowApiKey();
  const auth = authConfig();
  if (!auth.pin) console.warn('[Auth] OFFICER_PIN not set — officer-only actions are open to everyone (development mode)');

  const store = new RedisWatcherState();
  const producer = new DeforestationProducer();
  const scanWorker = new DeforestationConsumer('canopywatch-workers', [KAFKA_TOPIC]);
  const notifier = new DeforestationConsumer('canopywatch-notifier', [EVENTS_TOPIC, FIRE_TOPIC]);
  const regionWorker = new DeforestationConsumer('canopywatch-region-workers', [REGION_TOPIC], REGION_PARTITIONS);
  const channels = defaultChannels();
  const publish = (event: AlertEvent) => producer.send(event, EVENTS_TOPIC);

  // ── Speed: one Redis cache shared by every worker ─────────────────────────
  const cache = new RedisSharedCache(store.redis);
  const http: HttpClient = cachingHttp(axios, cache);           // immutable satellite crops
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

  // Scan worker: consumes monitoring jobs and runs the full pipeline.
  // processMonitoringJob never throws — failures are stored as status 'failed'.
  // runJobOnce: Kafka is at-least-once; a Redis claim on jobId makes the worker idempotent.
  await scanWorker.onMessage(async (message: MonitoringJob) => {
    const outcome = await runJobOnce(message, (id, ttl) => store.claimJob(id, ttl), async (job) => {
      const started = Date.now();
      return processMonitoringJob(job, {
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
        context: {
          isro: (coords, corners) => ctx.isro(coords, corners),
          protectedAreas: ctx.protectedAreas,
          osm: ctx.osm,
          fires: (coords) => getFireHotspots(coords),
          terrain: ctx.terrain,
          rainfall: ctx.rainfall,
          exposure: ctx.exposure,
          elevations: ctx.elevations,
          protectedBoundaries: ctx.protectedBoundaries,
          userBoundaries: (bbox) => store.boundariesIn(bbox),
        },
        afterScan: async (record) => {
          const ms = record.timings?.total ?? Date.now() - started;
          const status = record.status === 'done' ? 'done' : 'failed';
          await Promise.all([
            store.recordScanMetric({ aoi_id: record.aoi_id, at: new Date().toISOString(), status, ms, timings: record.timings, priority: record.priority }),
            store.incrCounter(status === 'done' ? 'scans_done' : 'scans_failed'),
          ]).catch((err) => console.warn('[Metrics] could not record scan:', err.message));
          await onScanComplete(record, { store, publisher: { publish } });
        },
      });
    });
    if (outcome === 'duplicate') await store.incrCounter('duplicates_skipped').catch(() => {});
  });

  // Region workers: screen tiles in parallel (one per partition); flagged tiles → full scan jobs
  await regionWorker.onMessage(async (job) => {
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

  startScheduler({
    escalate: () => escalationSweep({ store, notify: bot ? (a, min) => bot.sendEscalation(a, min) : undefined, voice }),
    rescan: () => rescanSweep({ store, enqueue: (job) => producer.send(job) }),
    fires: () => fireSweep({
      store,
      getFires: (coords) => getFireHotspots(coords),
      publish: (event) => producer.send(event, FIRE_TOPIC),
    }),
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

  const app = createApp({
    store,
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
      kafka: { producer: producer.isConnected, scanWorker: scanWorker.isRunning, notifier: notifier.isRunning, regionWorker: regionWorker.isRunning },
      features: {
        roboflow: true,
        isroBhuvan: true,
        wdpa: true,
        sentinel1: true,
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
    console.log(`CanopyWatch running on http://localhost:${PORT}`);
    console.log(`Ranger phone app:   http://<this-PC's-Wi-Fi-IP>:${PORT}/mobile-app/  (Dashboard → Field phones shows the exact link + QR)`);
  });
}

startServer().catch((err) => {
  console.error('[Fatal] Failed to start server:', err);
  process.exit(1);
});
