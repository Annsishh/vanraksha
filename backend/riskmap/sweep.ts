import type { Store } from '../store';
import type { FireHotspot } from '../sources/firms';
import { localDate, type Box, type FirmsCheck, type RiskForest, type RiskPartState, type RiskSettings } from './model';

export const firmsKey = (forestId: string) => `firms:${forestId}`;
import { loadForestParts, rankAndStore, storedRanking } from './rank';
import { nightFireCandidates, triggerId, type TriggerCandidate } from './triggers';
import { retryTriggerNotices } from './deliver';
import { riskBriefSweep } from './brief';
import type { RiskJob } from './job';
import type { RiskSender } from './telegram';

// ---------------------------------------------------------------------------
// The 10-minute check (scheduler):
//   1. queue parts that were never mapped, are a month old, or failed (with
//      backoff); a part already queued or mapping is left alone unless stale
//   2. hourly: NASA FIRMS night heat near each forest's top-1 % cells
//   3. every 6 hours: a radar job per mapped part (new Sentinel-1 pass?)
//   4. another try for trigger messages that didn't reach Telegram
//   5. after 18:00: tonight's list to the VanRakshak group (once a day)
// Every step is guarded: one failing step never stops the others.
// ---------------------------------------------------------------------------

export const STALE_JOB_MINUTES = 45;
export const RETRY_BASE_MINUTES = 30;
export const RADAR_EVERY_HOURS = 6;
/** Margin around a forest for the "is this fire on its own?" test. */
const FIRMS_MARGIN_DEG = 0.03;

export function retryDelayMs(failures: number): number {
  return Math.min(RETRY_BASE_MINUTES * 60e3 * 2 ** Math.max(0, failures - 1), 24 * 3600e3);
}

/** Whether a part should be (re)mapped now. */
export function partDue(state: RiskPartState | null | undefined, now: Date, refreshDays: number): boolean {
  if (!state) return true;
  const t = now.getTime();
  const ago = (iso?: string) => (iso ? t - Date.parse(iso) : Infinity);
  if (state.status === 'queued') return ago(state.queuedAt) >= STALE_JOB_MINUTES * 60e3;
  if (state.status === 'mapping') return ago(state.startedAt) >= STALE_JOB_MINUTES * 60e3;
  if (state.status === 'failed') return ago(state.failedAt) >= retryDelayMs(state.failures ?? 1);
  return ago(state.mappedAt) >= refreshDays * 86400e3;
}

const jobId = (kind: RiskJob['kind'], partId: string, now: Date) => `${kind}:${partId}:${now.getTime()}`;

/** Marks the parts queued, then sends their jobs (marked first, so a slow Kafka never gets the same part twice). */
export async function queueParts(store: Store, forest: RiskForest, partIds: string[], enqueue: (job: RiskJob) => Promise<void>, now: Date): Promise<number> {
  let queued = 0;
  for (const id of partIds) {
    const before = await store.getRiskPart(id);
    await store.saveRiskPart({ ...(before ?? { id, forestId: forest.id }), id, forestId: forest.id, status: 'queued', queuedAt: now.toISOString() } as RiskPartState);
    await enqueue({ jobId: jobId('map', id, now), kind: 'map', forestId: forest.id, partId: id });
    queued++;
  }
  return queued;
}

export async function queueDueParts(deps: { store: Store; settings: Pick<RiskSettings, 'refreshDays'>; enqueue: (job: RiskJob) => Promise<void>; now: Date; log?: Pick<Console, 'warn' | 'log'> }): Promise<number> {
  const states = new Map((await deps.store.listRiskParts()).map((s) => [s.id, s]));
  let queued = 0;
  for (const forest of (await deps.store.listRiskForests()).filter((f) => !f.removedAt)) {
    // The demo park keeps its saved map: mapped once (retried if that failed), never refreshed by itself
    const due = forest.parts.filter((p) => !(forest.demo && states.get(p.id)?.status === 'ready') && partDue(states.get(p.id), deps.now, deps.settings.refreshDays)).map((p) => p.id);
    if (!due.length) continue;
    try { queued += await queueParts(deps.store, forest, due, deps.enqueue, deps.now); } catch (err) {
      (deps.log ?? console).warn(`[RiskMap] Could not queue ${forest.name}: ${(err as Error).message}`);
    }
  }
  return queued;
}

/** Night heat near the top cells of every forest; publishes new candidates. */
export async function firmsSweep(deps: {
  store: Store; settings: Pick<RiskSettings, 'topShare'>; now: Date;
  firms: (box: Box) => Promise<{ hotspots: FireHotspot[]; errors: string[] } | null>;
  publishTrigger: (c: TriggerCandidate) => Promise<void>;
  log?: Pick<Console, 'warn' | 'log'>;
}): Promise<number> {
  let published = 0;
  for (const forest of (await deps.store.listRiskForests()).filter((f) => !f.removedAt && !f.demo)) {
    try {
      const b = forest.bbox;
      const r = await deps.firms({ minLng: b.minLng - FIRMS_MARGIN_DEG, minLat: b.minLat - FIRMS_MARGIN_DEG, maxLng: b.maxLng + FIRMS_MARGIN_DEG, maxLat: b.maxLat + FIRMS_MARGIN_DEG });
      if (r === null) return published; // no FIRMS key: nothing to check anywhere
      const fires = r.hotspots;
      const night = fires.filter((f) => (f.daynight ?? '').toUpperCase() === 'N');
      let alerts = 0;
      if (night.length) {
        const ranked = await rankAndStore(deps.store, forest.id, { topShare: deps.settings.topShare, now: deps.now });
        for (const c of ranked ? nightFireCandidates(forest, ranked.parts, ranked.masks, fires, deps.now) : []) {
          alerts++;
          if (await deps.store.getRiskTrigger(triggerId(c.key))) continue;
          await deps.publishTrigger(c);
          published++;
        }
      }
      const check: FirmsCheck = {
        at: deps.now.toISOString(), detections: fires.length, night: night.length, alerts,
        ...(r.errors.length && !fires.length ? { error: r.errors[0] } : {}),
      };
      await deps.store.setRiskBlob(firmsKey(forest.id), JSON.stringify(check), 7 * 86400);
    } catch (err) {
      (deps.log ?? console).warn(`[RiskMap] Night-heat check of ${forest.name} failed: ${(err as Error).message}`);
    }
  }
  return published;
}

/** A radar job for every mapped part (each job checks whether a new pass exists). */
export async function radarSweep(deps: { store: Store; enqueue: (job: RiskJob) => Promise<void>; now: Date }): Promise<number> {
  const states = new Map((await deps.store.listRiskParts()).map((s) => [s.id, s]));
  let queued = 0;
  for (const forest of (await deps.store.listRiskForests()).filter((f) => !f.removedAt && !f.demo)) {
    for (const p of forest.parts) {
      if (states.get(p.id)?.status !== 'ready') continue;
      await deps.enqueue({ jobId: jobId('radar', p.id, deps.now), kind: 'radar', forestId: forest.id, partId: p.id });
      queued++;
    }
  }
  return queued;
}

export interface RiskSweepDeps {
  store: Store;
  settings: RiskSettings;
  enqueue: (job: RiskJob) => Promise<void>;
  publishTrigger: (c: TriggerCandidate) => Promise<void>;
  /** NASA FIRMS for a box; null when there is no FIRMS key. */
  firms: ((box: Box) => Promise<{ hotspots: FireHotspot[]; errors: string[] } | null>) | null;
  send: RiskSender | null;
  /** Radar checks on/off (on in production). */
  radar?: boolean;
  now?: () => Date;
  log?: Pick<Console, 'warn' | 'log'>;
}

export async function riskMapSweep(deps: RiskSweepDeps) {
  const now = deps.now?.() ?? new Date();
  const log = deps.log ?? console;
  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T | null> => {
    try { return await fn(); } catch (err) { log.warn(`[RiskMap] ${name} failed: ${(err as Error).message}`); return null; }
  };
  const queued = await step('Queueing parts', () => queueDueParts({ store: deps.store, settings: deps.settings, enqueue: deps.enqueue, now, log }));
  const hour = now.toISOString().slice(0, 13);
  const fires = deps.firms && await step('Night-heat claim', () => deps.store.claimJob(`riskmap-firms:${hour}`, 2 * 3600))
    ? await step('Night-heat check', () => firmsSweep({ store: deps.store, settings: deps.settings, now, firms: deps.firms!, publishTrigger: deps.publishTrigger, log }))
    : null;
  const block = `${localDate(now, 0)}:${Math.floor(now.getUTCHours() / RADAR_EVERY_HOURS)}`;
  const radar = deps.radar !== false && await step('Radar claim', () => deps.store.claimJob(`riskmap-radar:${block}`, (RADAR_EVERY_HOURS + 1) * 3600))
    ? await step('Radar check', () => radarSweep({ store: deps.store, enqueue: deps.enqueue, now }))
    : null;
  const retried = await step('Telegram retry', () => retryTriggerNotices({ store: deps.store, send: deps.send, tzOffsetMin: deps.settings.tzOffsetMin, now: () => now, log }));
  const brief = await step('Evening list', () => riskBriefSweep({ store: deps.store, settings: deps.settings, send: deps.send, now: () => now, log }));
  return { queued, fires, radar, retried, brief };
}

export { loadForestParts, storedRanking };
