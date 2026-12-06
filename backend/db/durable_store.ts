import pg from 'pg';
import type { Store } from '../store';
import { PgArchive } from './pg_archive';
import { migrate, type PoolLike } from './migrate';

// ---------------------------------------------------------------------------
// `durable(store, archive)` wraps the Redis store: every call still goes to
// Redis exactly as before, and after it succeeds the important writes are also
// queued into Postgres. Reads are untouched. A Postgres problem never reaches
// the caller (see PgArchive.enqueue).
// ---------------------------------------------------------------------------

type Hook = (a: PgArchive, args: any[], result: any) => void;

const HOOKS: Partial<Record<keyof Store, Hook>> = {
  saveWatch: (a, [w]) => a.enqueue('watch', () => a.upsertWatch(w)),
  removeWatch: (a, [id], removed) => { if (removed) a.enqueue('watch removal', () => a.markWatchRemoved(id)); },
  setAreaHistory: (a, [id, rec]) => a.enqueue('area record', () => a.upsertArea(id, rec)),
  pushScanSummary: (a, [id, s]) => a.enqueue('scan', () => a.addScan(id, s)),
  setLatestArea: (a, [userId, id, sqKm]) => a.enqueue('latest area', () => a.upsertLatestArea(userId, id, sqKm)),
  pushAlert: (a, [alert]) => a.enqueue('alert', () => a.upsertAlert(alert)),
  // Alerts are pushed before the channels finish; this keeps the archived copy's delivery results
  setAlertDeliveries: (a, _args, updated) => { if (updated) a.enqueue('alert deliveries', () => a.upsertAlert(updated)); },
  saveVerification: (a, [v]) => a.enqueue('verification', () => a.upsertVerification(v)),
  saveAck: (a, [ack]) => a.enqueue('ack', () => a.upsertAck(ack)),
  saveEscalation: (a, [e]) => a.enqueue('escalation', () => a.upsertEscalation(e)),
  saveReport: (a, [r, photo]) => a.enqueue('report', () => a.upsertReport(r, photo ?? null)),
  createUser: (a, [u], created) => { if (created) a.enqueue('user', () => a.upsertUser(u)); },
  saveEvidence: (a, [e]) => a.enqueue('evidence', () => a.upsertEvidence(e)),
  saveRegion: (a, [r]) => a.enqueue('region', () => a.upsertRegion(r)),
  saveBoundary: (a, [b]) => a.enqueue('boundary', () => a.upsertBoundary(b)),
  deleteBoundary: (a, [id], deleted) => { if (deleted) a.enqueue('boundary removal', () => a.deleteBoundary(id)); },
  saveDevice: (a, [d]) => a.enqueue('device', () => a.upsertDevice(d)),
  saveTransferRejection: (a, [r]) => a.enqueue('transfer rejection', () => a.addRejection(r)),
  recordScanMetric: (a, [m]) => a.enqueue('scan metric', () => a.addMetric(m)),
  saveRiskForest: (a, [f]) => a.enqueue('risk forest', () => a.upsertRiskForest(f)),
  saveRiskTrigger: (a, [t]) => a.enqueue('risk trigger', () => a.upsertRiskTrigger(t)),
};

/** Same object, same behaviour, plus a copy of every important write in Postgres. */
export function durable<T extends Store>(inner: T, archive: PgArchive): T {
  return new Proxy(inner, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      const hook = typeof prop === 'string' ? HOOKS[prop as keyof Store] : undefined;
      if (typeof value !== 'function') return value;
      if (!hook) return value.bind(target);
      return async (...args: any[]) => {
        const result = await value.apply(target, args);
        try { hook(archive, args, result); } catch { /* archiving must never break the caller */ }
        return result;
      };
    },
  });
}

export interface CopyReport { watches: number; scans: number; alerts: number; reports: number; verifications: number }

/**
 * Copies what Redis holds into Postgres (idempotent upserts). Used the first time
 * Postgres is switched on, and by scripts/backfill_postgres.ts. Awaits the writes.
 */
export async function backfill(redis: Store, archive: PgArchive): Promise<CopyReport> {
  const out: CopyReport = { watches: 0, scans: 0, alerts: 0, reports: 0, verifications: 0 };
  const run = (label: string, fn: () => Promise<unknown>) => archive.enqueue(label, fn);

  const watches = await redis.listWatches();
  for (const w of watches) {
    run('watch', () => archive.upsertWatch(w)); out.watches++;
    const area = await redis.getAreaHistory(w.aoi_id);
    if (area) run('area record', () => archive.upsertArea(w.aoi_id, area));
    for (const s of (await redis.getScanSummaries(w.aoi_id, 1000)).slice().reverse()) { run('scan', () => archive.addScan(w.aoi_id, s)); out.scans++; }
    const sq = await redis.getLatestArea(w.userId, w.aoi_id);
    if (sq !== null) run('latest area', () => archive.upsertLatestArea(w.userId, w.aoi_id, sq));
  }
  for (const a of await redis.listAlerts(10_000)) { run('alert', () => archive.upsertAlert(a)); out.alerts++; }
  for (const v of await redis.listVerifications()) { run('verification', () => archive.upsertVerification(v)); out.verifications++; }
  for (const a of await redis.listAcks()) run('ack', () => archive.upsertAck(a));
  for (const e of await redis.listEscalations()) run('escalation', () => archive.upsertEscalation(e));
  for (const r of await redis.listReports(10_000)) {
    const photo = await redis.getReportPhoto(r.id);
    run('report', () => archive.upsertReport(r, photo?.data ?? null)); out.reports++;
  }
  for (const r of await redis.listRegions()) run('region', () => archive.upsertRegion(r));
  for (const b of await redis.listBoundaries()) run('boundary', () => archive.upsertBoundary(b));
  for (const d of await redis.listDevices()) run('device', () => archive.upsertDevice(d));
  for (const r of await redis.listTransferRejections(1000)) run('transfer rejection', () => archive.addRejection(r));
  for (const m of await redis.listScanMetrics(1000)) run('scan metric', () => archive.addMetric(m));
  for (const f of await redis.listRiskForests()) run('risk forest', () => archive.upsertRiskForest(f));
  for (const t of await redis.listRiskTriggers()) run('risk trigger', () => archive.upsertRiskTrigger(t));
  await archive.flush();
  return out;
}

export interface RestoreReport { restored: boolean; reason?: string; watches?: number; alerts?: number; reports?: number; riskForests?: number; riskTriggers?: number }

/**
 * If Redis came back EMPTY (container recreated, disk wiped) but Postgres has data,
 * rebuilds Redis from Postgres. Does nothing when Redis already has data, so it can
 * never overwrite newer state. Writes go straight to Redis, not through `durable`.
 * Not restored: region tiles and satellite images (large, re-created by scans).
 */
export async function restoreIfEmpty(redis: Store, archive: PgArchive): Promise<RestoreReport> {
  const [watches, alerts, reports, forests, triggers] = await Promise.all([
    redis.listWatches(), redis.listAlerts(1), redis.listReports(1), redis.listRiskForests(), redis.listRiskTriggers(),
  ]);
  if (watches.length || alerts.length || reports.length || forests.length || triggers.length) return { restored: false, reason: 'redis has data' };
  const snap = await archive.snapshot();
  if (!snap.watches.length && !snap.alerts.length && !snap.reports.length && !snap.users.length && !snap.riskForests.length && !snap.riskTriggers.length) {
    return { restored: false, reason: 'postgres is empty too' };
  }

  for (const w of snap.watches) await redis.saveWatch(w);
  for (const a of snap.areas) await redis.setAreaHistory(a.aoi_id, a);
  for (const s of snap.scans) await redis.pushScanSummary(s.aoi_id, s.scan); // oldest first → newest ends on top
  for (const l of snap.latestAreas) await redis.setLatestArea(l.userId, l.aoi_id, l.sqKm);
  for (const a of snap.alerts) await redis.pushAlert(a);
  for (const v of snap.verifications) await redis.saveVerification(v);
  for (const a of snap.acks) await redis.saveAck(a);
  for (const e of snap.escalations) await redis.saveEscalation(e);
  for (const r of snap.reports) await redis.saveReport(r.report, r.photo);
  for (const u of snap.users) await redis.createUser(u);
  for (const e of snap.evidence) await redis.saveEvidence(e);
  for (const b of snap.boundaries) await redis.saveBoundary(b);
  for (const d of snap.devices) await redis.saveDevice(d);
  for (const r of snap.rejections) await redis.saveTransferRejection(r);
  // Forests come back with no part states: the next sweep maps them again (grids are never archived)
  for (const f of snap.riskForests) await redis.saveRiskForest(f);
  for (const t of snap.riskTriggers) await redis.saveRiskTrigger(t);
  return { restored: true, watches: snap.watches.length, alerts: snap.alerts.length, reports: snap.reports.length, riskForests: snap.riskForests.length, riskTriggers: snap.riskTriggers.length };
}

export const DEFAULT_DATABASE_URL = 'postgres://sentree:sentree@127.0.0.1:5433/sentree';

/**
 * Connects, runs the migrations, and returns the archive; null (with a clear log line)
 * when DATABASE_URL is unset or Postgres is unreachable — the app then runs on Redis alone.
 */
export async function connectArchive(env: NodeJS.ProcessEnv = process.env, now?: () => Date): Promise<PgArchive | null> {
  const url = env.DATABASE_URL?.trim();
  if (!url || env.DATABASE_URL === 'off') { console.log('[Postgres] Off — set DATABASE_URL in .env to keep a durable copy of alerts, scans and history'); return null; }
  const pool = new pg.Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 5000 });
  pool.on('error', (err) => console.warn('[Postgres] idle connection error:', err.message));
  try {
    const applied = await migrate(pool as unknown as PoolLike);
    if (applied.length) console.log(`[Postgres] Applied migrations: ${applied.join(', ')}`);
    console.log('[Postgres] Connected — important data is archived durably');
    return new PgArchive(pool as unknown as PoolLike, now);
  } catch (err) {
    console.warn(`[Postgres] Unavailable (${(err as Error).message}) — running on Redis only; nothing is archived until the server restarts with Postgres up`);
    await pool.end().catch(() => {});
    return null;
  }
}

export type SyncResult = { action: 'restored'; watches: number; alerts: number; reports: number } | { action: 'backfilled'; report: CopyReport } | { action: 'none'; reason: string };

/** At startup: empty Redis + data in Postgres → restore; data in Redis + empty Postgres → first-time copy; otherwise nothing. */
export async function syncOnStart(redis: Store, archive: PgArchive): Promise<SyncResult> {
  const r = await restoreIfEmpty(redis, archive);
  if (r.restored) return { action: 'restored', watches: r.watches ?? 0, alerts: r.alerts ?? 0, reports: r.reports ?? 0 };
  if (r.reason === 'redis has data') {
    const c = await archive.counts();
    if (c.watches + c.alerts + c.reports === 0) return { action: 'backfilled', report: await backfill(redis, archive) };
  }
  return { action: 'none', reason: r.reason ?? '' };
}
