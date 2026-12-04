import 'dotenv/config';
import express from 'express';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { createApp } from './backend/app';
import { processMonitoringJob, runJobOnce } from './backend/pipeline';
import {
  DeforestationProducer, DeforestationConsumer, KAFKA_TOPIC, EVENTS_TOPIC, FIRE_TOPIC, REGION_TOPIC, REGION_PARTITIONS,
} from './backend/distributed/kafka_wrapper';
import { RedisWatcherState } from './backend/distributed/redis_wrapper';
import {
  fetchTimeseriesImages, fetchBands, findRecentClearPair, selectClearestScene, DEFAULT_AOI_SIZE_KM,
} from './backend/data_fetcher/sentinel_fetcher';
import { fetchRadarStack } from './backend/data_fetcher/sentinel1_fetcher';
import { processRegionTile } from './backend/regions';
import { detectDeforestationSegments, getRoboflowApiKey } from './backend/ai/yolo_engine';
import { getIsroContext } from './backend/sources/bhuvan';
import { getOsmContext, getExposureContext } from './backend/sources/overpass';
import { getFireHotspots, getFirmsKey } from './backend/sources/firms';
import { getTerrain, getRainfall, getElevations } from './backend/sources/openmeteo';
import { getProtectedAreas, getProtectedBoundaries } from './backend/sources/wdpa';
import { onScanComplete } from './backend/alerts/evaluate';
import { handleAlertEvent, sendTestAlert } from './backend/alerts/notifier';
import { defaultChannels } from './backend/alerts/channels';
import { rescanSweep, fireSweep, startScheduler } from './backend/scheduler';
import type { AlertEvent } from './backend/store';

const PORT = Number(process.env.PORT) || 3000;
/** Bands are 10 m/pixel natively → one pixel per 10 m of tile. */
const BAND_SIZE_PX = Math.round((DEFAULT_AOI_SIZE_KM * 1000) / 10);

async function startServer() {
  // Fail fast on a missing/placeholder key instead of failing every job later
  getRoboflowApiKey();

  const store = new RedisWatcherState();
  const producer = new DeforestationProducer();
  const scanWorker = new DeforestationConsumer('canopywatch-workers', [KAFKA_TOPIC]);
  const notifier = new DeforestationConsumer('canopywatch-notifier', [EVENTS_TOPIC, FIRE_TOPIC]);
  const regionWorker = new DeforestationConsumer('canopywatch-region-workers', [REGION_TOPIC], REGION_PARTITIONS);
  const channels = defaultChannels();
  const publish = (event: AlertEvent) => producer.send(event, EVENTS_TOPIC);

  // Scan worker: consumes monitoring jobs and runs the full pipeline.
  // processMonitoringJob never throws — failures are stored as status 'failed'.
  // runJobOnce: Kafka is at-least-once; a Redis claim on jobId makes the worker idempotent.
  await scanWorker.onMessage((message) => runJobOnce(message, (id, ttl) => store.claimJob(id, ttl), (job) =>
    processMonitoringJob(job, {
      fetchTimeseries: (coords) => fetchTimeseriesImages(coords),
      detect: (img, geom) => detectDeforestationSegments(img, geom),
      fetchBands: (sceneId, bbox) => fetchBands(sceneId, bbox, BAND_SIZE_PX),
      fetchRecentPair: (coords) => findRecentClearPair(coords),
      fetchRadar: (coords) => fetchRadarStack(coords),
      store,
      context: {
        isro: (coords, corners) => getIsroContext(coords, corners),
        protectedAreas: (coords) => getProtectedAreas(coords),
        osm: (coords) => getOsmContext(coords),
        fires: (coords) => getFireHotspots(coords),
        terrain: (coords) => getTerrain(coords),
        rainfall: (coords) => getRainfall(coords),
        exposure: (coords) => getExposureContext(coords),
        elevations: (points) => getElevations(points),
        protectedBoundaries: (bbox) => getProtectedBoundaries(bbox),
        userBoundaries: (bbox) => store.boundariesIn(bbox),
      },
      afterScan: async (record) => { await onScanComplete(record, { store, publisher: { publish } }); },
    })
  ).then(() => undefined));

  // Region workers: screen tiles in parallel (one per partition); flagged tiles → full scan jobs
  await regionWorker.onMessage(async (job) => {
    await processRegionTile(job, {
      store,
      screen: {
        selectScene: (coords, bbox, window, opts) => selectClearestScene(coords, bbox, window, opts),
        fetchBands: (sceneId, bbox, size) => fetchBands(sceneId, bbox, size),
      },
      enqueue: (scanJob) => producer.send(scanJob),
    });
  });

  // Notifier: Redis dedup + Telegram / WhatsApp / SMS fan-out
  await notifier.onMessage(async (event: AlertEvent) => { await handleAlertEvent(event, { store, channels }); });

  startScheduler({
    rescan: () => rescanSweep({ store, enqueue: (job) => producer.send(job) }),
    fires: () => fireSweep({
      store,
      getFires: (coords) => getFireHotspots(coords),
      publish: (event) => producer.send(event, FIRE_TOPIC),
    }),
  });

  const app = createApp({
    store,
    producer,
    regionTopic: REGION_TOPIC,
    alerts: {
      languages: () => Object.fromEntries(channels.filter((c) => c.enabled).map((c) => [c.name, c.lang ?? 'en'])),
      sendTest: (lang) => sendTestAlert(channels, lang),
    },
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

  // Vite dev middleware or static production build
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({ server: { middlewareMode: true }, appType: 'spa' });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => res.sendFile(path.join(distPath, 'index.html')));
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`CanopyWatch running on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('[Fatal] Failed to start server:', err);
  process.exit(1);
});
