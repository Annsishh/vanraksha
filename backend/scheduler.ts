import type { Store, AlertEvent, WatchEntry } from './store';
import { newJobId, type MonitoringJob } from './pipeline';
import type { FireResult } from './sources/firms';
import type { Coords } from './data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Keeps the watchlist fresh without anyone pressing a button:
//   • rescan sweep — re-queues each AOI whose last scan is older than the interval
//   • fire sweep   — checks NASA FIRMS for every AOI and emits fire events
// ---------------------------------------------------------------------------

export const RESCAN_INTERVAL_HOURS = Number(process.env.RESCAN_INTERVAL_HOURS) || 24;
export const FIRE_CHECK_MINUTES = Number(process.env.FIRE_CHECK_MINUTES) || 60;
/** How often Night watch (the poaching risk map) checks: parts to map, night heat, radar, tonight's list. */
export const RISKMAP_CHECK_MINUTES = 10;

/** A queued/processing scan older than this is assumed lost (worker crash, dropped message) and requeued. */
export const STALE_JOB_MINUTES = 45;
/** First retry after a failed scan; doubles with each consecutive failure, capped at the rescan interval. */
export const RETRY_BASE_MINUTES = 30;

/** Delay before retrying a watch that failed `failures` times in a row. */
export function retryDelayMs(failures: number, intervalHours = RESCAN_INTERVAL_HOURS): number {
  const base = RETRY_BASE_MINUTES * 60e3 * 2 ** Math.max(0, failures - 1);
  return Math.min(base, intervalHours * 3600e3);
}

/**
 * Watches due for a rescan at `now`.
 *  • queued/processing → skipped until the job is stale (otherwise a slow Kafka
 *    backlog made the 15-min tick queue the same area again and again)
 *  • failed → retried with exponential backoff (a cloudy area used to be
 *    requeued every 15 min forever because a failed scan never updated the watch)
 *  • otherwise → due when never scanned or older than the interval
 */
export function dueForRescan(watches: WatchEntry[], now: Date, intervalHours = RESCAN_INTERVAL_HOURS): WatchEntry[] {
  const t = now.getTime();
  const cutoff = t - intervalHours * 3600 * 1000;
  return watches.filter((w) => {
    if (w.simulation) return false; // simulated forest: rescanning would fetch real imagery for it
    if (w.lastStatus === 'queued' || w.lastStatus === 'processing') {
      if (!w.lastQueuedAt) return false;
      return t - Date.parse(w.lastQueuedAt) >= STALE_JOB_MINUTES * 60e3;
    }
    if (w.lastStatus === 'failed' && (w.failures ?? 0) > 0) {
      const last = Date.parse(w.lastAttemptAt ?? w.lastQueuedAt ?? '') || 0;
      return t - last >= retryDelayMs(w.failures!, intervalHours);
    }
    return !w.lastScanAt || Date.parse(w.lastScanAt) <= cutoff;
  });
}

/** Watch entry marked as queued (call before sending the job). */
export const markQueued = (w: WatchEntry, now: Date): WatchEntry => ({ ...w, lastStatus: 'queued', lastQueuedAt: now.toISOString() });

export const jobFor = (w: WatchEntry, jobId = newJobId(w.aoi_id)): MonitoringJob => ({
  aoi_id: w.aoi_id, coords: w.coords, userId: w.userId, name: w.name, jobId,
  ...(w.autopilot ? { autopilot: { district: w.autopilot.district, state: w.autopilot.state } } : {}),
});

export async function rescanSweep(deps: {
  store: Store;
  enqueue: (job: MonitoringJob) => Promise<void>;
  now?: Date;
  intervalHours?: number;
}): Promise<string[]> {
  const now = deps.now ?? new Date();
  const due = dueForRescan(await deps.store.listWatches(), now, deps.intervalHours);
  const queued: string[] = [];
  for (const w of due) {
    try {
      await deps.store.saveWatch(markQueued(w, now));
      await deps.enqueue(jobFor(w));
      queued.push(w.aoi_id);
    } catch (err) {
      console.error(`[Scheduler] Could not queue ${w.aoi_id}:`, err);
    }
  }
  if (queued.length) console.log(`[Scheduler] Rescan queued for ${queued.length} AOI(s)`);
  return queued;
}

export function fireEventFor(w: WatchEntry, fires: FireResult, now: Date): AlertEvent | null {
  if (!fires.hotspots.length) return null;
  const latest = fires.hotspots.reduce((a, b) => (`${b.date}${b.time}` > `${a.date}${a.time}` ? b : a));
  return {
    id: `fire_${w.aoi_id}_${latest.date}${latest.time}`,
    aoi_id: w.aoi_id,
    type: 'fire',
    severity: w.protected ? 'critical' : 'high',
    title: `Fire detected near ${w.name}${w.state ? `, ${w.state}` : ''}`,
    message: `${fires.hotspots.length} NASA FIRMS hotspot(s) within ${fires.radiusKm} km in the last ${fires.days} day(s); ` +
      `nearest ${fires.hotspots[0].distanceKm.toFixed(1)} km away (latest ${latest.date} ${latest.time} UTC).`,
    coords: w.coords,
    name: w.name,
    // Same dedup key as scan-time fire alerts so the two paths don't double-notify
    dedupKey: `${w.aoi_id}:fire:${latest.date}`,
    createdAt: now.toISOString(),
    params: {
      where: `${w.name}${w.state ? `, ${w.state}` : ''}`,
      count: fires.hotspots.length, radiusKm: fires.radiusKm,
      nearestKm: Math.round(fires.hotspots[0].distanceKm * 10) / 10,
    },
  };
}

export async function fireSweep(deps: {
  store: Store;
  getFires: (coords: Coords) => Promise<FireResult>;
  publish: (event: AlertEvent) => Promise<void>;
  now?: Date;
}): Promise<AlertEvent[]> {
  const now = deps.now ?? new Date();
  const events: AlertEvent[] = [];
  for (const w of await deps.store.listWatches()) {
    if (w.simulation) continue;
    try {
      const fires = await deps.getFires(w.coords);
      if (!fires.enabled) return events; // no key → nothing to sweep
      const event = fireEventFor(w, fires, now);
      if (event) { await deps.publish(event); events.push(event); }
    } catch (err) {
      console.error(`[Scheduler] Fire check failed for ${w.aoi_id}:`, (err as Error).message);
    }
  }
  return events;
}

/** Starts both sweeps on timers; returns a stop function. */
export function startScheduler(opts: {
  rescan: () => Promise<unknown>;
  fires: () => Promise<unknown>;
  rescanIntervalHours?: number;
  fireIntervalMinutes?: number;
  /** Escalates unanswered urgent alerts; checked every minute. */
  escalate?: () => Promise<unknown>;
  /** Autopilot ON: new-image check for watched districts. */
  autopilot?: () => Promise<unknown>;
  autopilotIntervalMinutes?: number;
  /** Night watch: queue parts to map, night heat (hourly), radar (6-hourly), Telegram retries, tonight's list after 18:00. */
  riskmap?: () => Promise<unknown>;
}): () => void {
  // Check for due rescans every 15 min (cheap), so a 24 h interval is honoured within 15 min
  const rescanTick = Math.min((opts.rescanIntervalHours ?? RESCAN_INTERVAL_HOURS) * 3600e3, 15 * 60e3);
  const run = (name: string, fn: () => Promise<unknown>) => () =>
    fn().catch((err) => console.error(`[Scheduler] ${name} sweep failed:`, err));
  const a = setInterval(run('rescan', opts.rescan), rescanTick);
  const b = setInterval(run('fire', opts.fires), (opts.fireIntervalMinutes ?? FIRE_CHECK_MINUTES) * 60e3);
  const c = opts.escalate ? setInterval(run('escalation', opts.escalate), 60e3) : null;
  const d = opts.autopilot ? setInterval(run('autopilot', opts.autopilot), (opts.autopilotIntervalMinutes ?? 60) * 60e3) : null;
  const e = opts.riskmap ? setInterval(run('night watch', opts.riskmap), RISKMAP_CHECK_MINUTES * 60e3) : null;
  console.log(`[Scheduler] Rescans every ${opts.rescanIntervalHours ?? RESCAN_INTERVAL_HOURS} h, fire checks every ${opts.fireIntervalMinutes ?? FIRE_CHECK_MINUTES} min${c ? ', escalation checks every minute' : ''}`);
  return () => { clearInterval(a); clearInterval(b); if (c) clearInterval(c); if (d) clearInterval(d); if (e) clearInterval(e); };
}
