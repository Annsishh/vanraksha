import { describe, it, expect, vi } from 'vitest';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { MemoryStore, type AlertEvent, type CitizenReport, type CitizenUser, type ScanSummary, type Verification, type WatchEntry } from '../backend/store';
import type { RiskForest, RiskTrigger } from '../backend/riskmap/model';
import { PgArchive, MAX_PENDING_WRITES, toJson, ts } from '../backend/db/pg_archive';
import { migrate, migrationFiles, type PoolLike } from '../backend/db/migrate';
import { backfill, durable, restoreIfEmpty, syncOnStart } from '../backend/db/durable_store';

const NOW = new Date('2026-12-04T12:00:00Z');
const clock = () => NOW;
const ago = (h: number) => new Date(NOW.getTime() - h * 3600e3).toISOString();

const watch = (id: string, extra: Partial<WatchEntry> = {}): WatchEntry => ({
  aoi_id: id, userId: 'u1', name: `Watch ${id}`, coords: { lat: 15.05, lng: 76.62 }, createdAt: ago(100), state: 'Karnataka', lastPriority: 'high', ...extra,
});
const alert = (id: string, extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id, aoi_id: 'aoi_1', type: 'growth', severity: 'high', title: `Alert ${id}`, message: 'm', coords: { lat: 15.05, lng: 76.62 }, name: 'Sandur', dedupKey: id, createdAt: ago(5), ...extra,
});
const scan = (hoursAgo: number, lost = 0.4): ScanSummary => ({
  at: ago(hoursAgo), sceneDate: null, areas: [1, 1, 1], lostSqKm: lost, trend: 'active_deforestation', priority: 'high', drivers: ['logging'], co2Tonnes: 10, fireCount: 0,
});
const user = (id: string, login: string): CitizenUser => ({ id, name: 'A', login, passwordHash: 'h', createdAt: ago(10) });
const riskForest = (id: string, extra: Partial<RiskForest> = {}): RiskForest => ({
  id, name: 'Bandipur east', kind: 'box', bbox: { minLng: 76.58, minLat: 11.61, maxLng: 76.68, maxLat: 11.71 },
  cellDegLng: 0.000275, cellDegLat: 0.00027, parts: [{ id: `${id}_p0_0`, bbox: { minLng: 76.58, minLat: 11.61, maxLng: 76.68, maxLat: 11.71 }, width: 334, height: 334 }],
  createdAt: ago(10), createdBy: 'Officer Rao', ...extra,
});
const riskTrigger = (id: string, hoursAgo = 1, extra: Partial<RiskTrigger> = {}): RiskTrigger => ({
  id, key: `fire:${id}`, kind: 'night_fire', forestId: 'rf_archive000001', forestName: 'Bandipur east', coords: { lat: 11.65, lng: 76.62 },
  at: ago(hoursAgo), foundAt: ago(hoursAgo - 0.1), nearest: { lat: 11.651, lng: 76.621, distanceM: 140, points: 100 },
  fire: { satellites: ['NOAA-20'], detections: 1, confidence: 'n', frpMw: 2.1 }, notice: { state: 'sent', at: ago(hoursAgo - 0.1), attempts: 1 }, ...extra,
});
const report = (id: string): CitizenReport => ({
  id, coords: { lat: 15.05, lng: 76.62 }, category: 'logging', note: 'chainsaws', photoMime: 'image/jpeg', createdAt: ago(3), nearbyAois: ['aoi_1'], locationSource: 'device', userId: 'c1',
});

// ── no database needed ──────────────────────────────────────────────────────
describe('helpers', () => {
  it('toJson drops the NUL escape Postgres jsonb rejects; ts turns bad dates into null', () => {
    expect(toJson({ note: 'a\u0000b' })).toBe('{"note":"ab"}');
    expect(ts('2026-12-04T12:00:00Z')).toBe('2026-12-04T12:00:00.000Z');
    expect(ts('not a date')).toBeNull();
    expect(ts(undefined)).toBeNull();
  });

  it('ships the schema as numbered SQL files', () => {
    const files = migrationFiles();
    expect(files[0].name).toBe('001_init.sql');
    for (const t of ['watches', 'scans', 'alerts', 'verifications', 'reports', 'report_photos', 'users', 'latest_areas']) {
      expect(files[0].sql).toMatch(new RegExp(`CREATE TABLE ${t}\\b`));
    }
  });
});

describe('PgArchive write queue', () => {
  const fakePool = () => ({ query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() }) as unknown as PoolLike & { query: ReturnType<typeof vi.fn> };

  it('runs writes one at a time, in order', async () => {
    const a = new PgArchive(fakePool(), clock, { warn: () => {} });
    const order: string[] = [];
    a.enqueue('slow', async () => { await new Promise((r) => setTimeout(r, 30)); order.push('first'); });
    a.enqueue('fast', async () => { order.push('second'); });
    await a.flush();
    expect(order).toEqual(['first', 'second']);
    expect(a.stats).toMatchObject({ written: 2, failures: 0, pending: 0 });
  });

  it('a failing write is counted and logged, never thrown, and the queue keeps going', async () => {
    const warn = vi.fn();
    const a = new PgArchive(fakePool(), clock, { warn });
    a.enqueue('bad', async () => { throw new Error('connection refused'); });
    a.enqueue('good', async () => {});
    await expect(a.flush()).resolves.toBeUndefined();
    expect(a.stats).toMatchObject({ failures: 1, written: 1, lastError: 'bad: connection refused' });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection refused'));
  });

  it('drops (and counts) new writes when Postgres is far behind, instead of growing without bound', async () => {
    const a = new PgArchive(fakePool(), clock, { warn: () => {} });
    let release!: () => void;
    a.enqueue('stuck', () => new Promise<void>((r) => { release = r; }));
    for (let i = 0; i < MAX_PENDING_WRITES + 10; i++) a.enqueue('x', async () => {});
    expect(a.stats.dropped).toBeGreaterThan(0);
    await new Promise((r) => setTimeout(r, 0)); // let the first write start
    release();
    await a.flush();
  });

  it('sends the typed columns and the whole record as json', async () => {
    const pool = fakePool();
    const a = new PgArchive(pool, clock);
    await a.upsertAlert(alert('a1', { severity: 'critical' }));
    const [sql, params] = pool.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO alerts[\s\S]+ON CONFLICT \(id\) DO UPDATE/);
    expect(params.slice(0, 4)).toEqual(['a1', 'aoi_1', 'growth', 'critical']);
    expect(JSON.parse(params[10] as string).title).toBe('Alert a1');
  });
});

describe('durable(): Redis behaviour is unchanged, writes are copied', () => {
  const setup = () => {
    const inner = new MemoryStore(() => NOW.getTime());
    const archive = new PgArchive({ query: vi.fn(async () => ({ rows: [] })), connect: vi.fn() } as any, clock, { warn: () => {} });
    const calls: string[] = [];
    for (const m of ['upsertWatch', 'markWatchRemoved', 'upsertArea', 'addScan', 'upsertLatestArea', 'upsertAlert', 'upsertVerification', 'upsertAck', 'upsertEscalation',
      'upsertReport', 'upsertUser', 'upsertEvidence', 'upsertRegion', 'upsertBoundary', 'deleteBoundary', 'upsertDevice', 'addRejection', 'addMetric',
      'upsertRiskForest', 'upsertRiskTrigger'] as const) {
      (archive as any)[m] = async (...args: any[]) => { calls.push(m + ':' + String(args[0]?.id ?? args[0]?.alertId ?? args[0]?.targetId ?? args[0]?.aoi_id ?? args[0])); };
    }
    return { inner, archive, store: durable(inner, archive), calls };
  };

  it('copies each important write after Redis has it', async () => {
    const { inner, archive, store, calls } = setup();
    await store.saveWatch(watch('w1'));
    await store.pushAlert(alert('a1'));
    await store.pushScanSummary('w1', scan(2));
    await store.setLatestArea('u1', 'w1', 1.5);
    await store.saveVerification({ targetId: 'a1', kind: 'alert', verdict: 'confirmed', at: ago(1) });
    await store.saveReport(report('r1'), Buffer.from('jpg'));
    await store.recordScanMetric({ aoi_id: 'w1', at: ago(1), status: 'done', ms: 900 });
    await archive.flush();
    expect(calls).toEqual(['upsertWatch:w1', 'upsertAlert:a1', 'addScan:w1', 'upsertLatestArea:u1', 'upsertVerification:a1', 'upsertReport:r1', 'addMetric:w1']);
    expect((await inner.listAlerts()).map((a) => a.id)).toEqual(['a1']); // Redis got it too
    expect(await inner.getLatestArea('u1', 'w1')).toBe(1.5);
  });

  it('copies Night watch forests (also when removed) and triggers, but not part states or grids', async () => {
    const { store, archive, calls } = setup();
    await store.saveRiskForest(riskForest('rf_archive000001'));
    await store.saveRiskForest(riskForest('rf_archive000001', { removedAt: ago(0), removedBy: 'Officer Rao' }));
    await store.saveRiskPart({ id: 'rf_archive000001_p0_0', forestId: 'rf_archive000001', status: 'ready' });
    await store.setRiskBlob('grid:rf_archive000001_p0_0', 'big');
    await store.saveRiskTrigger(riskTrigger('trg_archive000001'));
    await archive.flush();
    expect(calls).toEqual(['upsertRiskForest:rf_archive000001', 'upsertRiskForest:rf_archive000001', 'upsertRiskTrigger:trg_archive000001']);
    expect(await store.getRiskForest('rf_archive000001')).toMatchObject({ removedBy: 'Officer Rao' }); // Redis has the latest copy
  });

  it('archives the channel results that arrive after the alert went live', async () => {
    const { archive, store, calls } = setup();
    const saved: AlertEvent[] = [];
    (archive as any).upsertAlert = async (a: AlertEvent) => { calls.push('upsertAlert:' + a.id); saved.push(a); };
    await store.pushAlert(alert('a2'));
    await store.setAlertDeliveries('a2', [{ channel: 'telegram', ok: true }]);
    await store.setAlertDeliveries('gone', [{ channel: 'telegram', ok: true }]); // trimmed alert → nothing to archive
    await archive.flush();
    expect(calls).toEqual(['upsertAlert:a2', 'upsertAlert:a2']);
    expect(saved[0].deliveries).toBeUndefined();
    expect(saved[1].deliveries).toEqual([{ channel: 'telegram', ok: true }]);
  });

  it('reads and hot-state calls are passed through untouched and are not archived', async () => {
    const { store, archive, calls } = setup();
    await store.saveWatch(watch('w1'));
    expect((await store.listWatches()).map((w) => w.aoi_id)).toEqual(['w1']);
    expect(await store.claimAlert('k', 60)).toBe(true);
    expect(await store.claimAlert('k', 60)).toBe(false); // Redis dedup still works
    expect(await store.claimJob('j', 60)).toBe(true);
    await archive.flush();
    expect(calls).toEqual(['upsertWatch:w1']);
  });

  it('removing a watch marks it removed (history kept), but only when something was removed', async () => {
    const { store, archive, calls } = setup();
    await store.saveWatch(watch('w1'));
    expect(await store.removeWatch('nope')).toBe(false);
    expect(await store.removeWatch('w1')).toBe(true);
    await archive.flush();
    expect(calls).toEqual(['upsertWatch:w1', 'markWatchRemoved:w1']);
  });

  it('does not archive a signup that was refused (login taken)', async () => {
    const { store, archive, calls } = setup();
    expect(await store.createUser(user('c1', 'a@b.in'))).toBe(true);
    expect(await store.createUser(user('c2', 'a@b.in'))).toBe(false);
    await archive.flush();
    expect(calls).toEqual(['upsertUser:c1']);
  });

  it('a Postgres failure never reaches the caller', async () => {
    const { store, archive, inner } = setup();
    (archive as any).upsertAlert = async () => { throw new Error('postgres is down'); };
    await expect(store.pushAlert(alert('a1'))).resolves.toBeUndefined();
    await archive.flush();
    expect(archive.stats.failures).toBe(1);
    expect(await inner.listAlerts()).toHaveLength(1);
  });

  it('a Redis failure is not archived and still throws as before', async () => {
    const { store, archive, inner, calls } = setup();
    inner.pushAlert = async () => { throw new Error('redis down'); };
    await expect(store.pushAlert(alert('a1'))).rejects.toThrow('redis down');
    await archive.flush();
    expect(calls).toEqual([]);
  });

  it('exposes other properties of the store, such as the shared Redis connection', () => {
    const inner: any = Object.assign(new MemoryStore(() => NOW.getTime()), { get redis() { return 'the-connection'; } });
    const archive = new PgArchive({ query: vi.fn(), connect: vi.fn() } as any);
    expect((durable(inner, archive) as any).redis).toBe('the-connection');
  });
});

// ── real Postgres (skipped, with a note, when the local container is not running) ──
const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? 'postgres://sentree:sentree@127.0.0.1:5433/postgres';
const reachable = await (async () => {
  const c = new pg.Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 2000 });
  try { await c.connect(); await c.end(); return true; } catch { await c.end().catch(() => {}); return false; }
})();
if (!reachable) console.warn('[db_archive.test] Postgres not reachable at the test URL — skipping the real-database tests (run `docker compose up -d postgres`)');

describe.skipIf(!reachable)('against a real Postgres (throwaway database)', () => {
  const dbName = `sentree_test_${randomBytes(4).toString('hex')}`;
  let admin: pg.Client, pool: pg.Pool, archive: PgArchive;
  const q = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;

  it('sets up a throwaway database and applies the migrations once', async () => {
    admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    pool = new pg.Pool({ connectionString: ADMIN_URL.replace(/\/[^/]*$/, `/${dbName}`), max: 3 });
    expect(await migrate(pool as unknown as PoolLike)).toEqual(migrationFiles().map((f) => f.name));
    expect(await migrate(pool as unknown as PoolLike)).toEqual([]); // idempotent
    archive = new PgArchive(pool as unknown as PoolLike, clock);
    expect((await archive.counts()).alerts).toBe(0);
  });

  it('upserts are idempotent: a redelivered alert or scan does not duplicate, and updates win', async () => {
    await archive.upsertAlert(alert('a1'));
    await archive.upsertAlert(alert('a1', { severity: 'critical', deliveries: [{ channel: 'telegram', ok: true }] }));
    await archive.addScan('w1', scan(2, 0.4));
    await archive.addScan('w1', scan(2, 0.9)); // same scan time redelivered
    const alerts = await q('SELECT severity, data FROM alerts WHERE id=$1', ['a1']);
    expect(alerts).toHaveLength(1);
    expect(alerts[0].severity).toBe('critical');
    expect(alerts[0].data.deliveries[0].channel).toBe('telegram');
    expect(await q('SELECT lost_sq_km FROM scans WHERE aoi_id=$1', ['w1'])).toEqual([{ lost_sq_km: 0.9 }]);
  });

  it('keeps what Redis trims: history is not capped at 200 alerts / 50 scans', async () => {
    await Promise.all([
      ...Array.from({ length: 260 }, (_, i) => archive.upsertAlert(alert(`bulk${i}`, { createdAt: ago(1000 - i) }))),
      ...Array.from({ length: 70 }, (_, i) => archive.addScan('w9', scan(500 - i))),
    ]);
    expect(Number((await q('SELECT count(*) FROM alerts'))[0].count)).toBeGreaterThan(260);
    expect(Number((await q('SELECT count(*) FROM scans WHERE aoi_id=$1', ['w9']))[0].count)).toBe(70);
  }, 30_000);

  it('stores text with a NUL character and a photo as bytea', async () => {
    await archive.upsertReport({ ...report('r1'), note: 'bad\u0000text' }, Buffer.from([1, 2, 3, 255]));
    expect((await q('SELECT data FROM reports WHERE id=$1', ['r1']))[0].data.note).toBe('badtext');
    expect(Array.from((await q('SELECT photo FROM report_photos WHERE report_id=$1', ['r1']))[0].photo)).toEqual([1, 2, 3, 255]);
  });

  it('a removed watch is soft-deleted: gone from restore, its scans and alerts stay', async () => {
    await archive.upsertWatch(watch('gone'));
    await archive.addScan('gone', scan(3));
    await archive.markWatchRemoved('gone');
    expect((await archive.snapshot()).watches.map((w) => w.aoi_id)).not.toContain('gone');
    expect(await q('SELECT 1 FROM scans WHERE aoi_id=$1', ['gone'])).toHaveLength(1);
    await archive.upsertWatch(watch('gone')); // watched again
    expect((await archive.snapshot()).watches.map((w) => w.aoi_id)).toContain('gone');
  });

  it('survives a Redis wipe: an empty Redis is rebuilt from Postgres, newest alerts and scans on top', async () => {
    const live = new MemoryStore(() => NOW.getTime());
    const fresh = new PgArchive(pool as unknown as PoolLike, clock);
    const store = durable(live, fresh);
    await pool.query('TRUNCATE watches, area_records, scans, alerts, verifications, acks, escalations, reports, report_photos, users, evidence, regions, boundaries, devices, transfer_rejections, scan_metrics, latest_areas');
    await store.saveWatch(watch('w1'));
    await store.setAreaHistory('w1', { aoi_id: 'w1', status: 'done', lostSqKm: 0.4 } as any);
    await store.setLatestArea('u1', 'w1', 2.5);
    await store.pushScanSummary('w1', scan(10, 0.1));
    await store.pushScanSummary('w1', scan(2, 0.7));
    await store.pushAlert(alert('old', { createdAt: ago(40) }));
    await store.pushAlert(alert('new', { createdAt: ago(1) }));
    await store.saveVerification({ targetId: 'new', kind: 'alert', verdict: 'confirmed', at: ago(0.5), note: 'stumps' } as Verification);
    await store.saveReport(report('r1'), Buffer.from('JPEGDATA'));
    await store.createUser(user('c1', 'meera@x.in'));
    await fresh.flush();

    const wiped = new MemoryStore(() => NOW.getTime());
    const result = await restoreIfEmpty(wiped, new PgArchive(pool as unknown as PoolLike, clock));
    expect(result).toMatchObject({ restored: true, watches: 1, alerts: 2, reports: 1 });
    expect((await wiped.listAlerts()).map((a) => a.id)).toEqual(['new', 'old']); // newest first, as in Redis
    expect((await wiped.getScanSummaries('w1')).map((s) => s.lostSqKm)).toEqual([0.7, 0.1]);
    expect((await wiped.getAreaHistory('w1'))?.status).toBe('done');
    expect(await wiped.getLatestArea('u1', 'w1')).toBe(2.5); // the 5% alert baseline survives too
    expect((await wiped.listVerifications())[0]).toMatchObject({ targetId: 'new', note: 'stumps' });
    expect((await wiped.getReportPhoto('r1'))?.data.toString()).toBe('JPEGDATA');
    expect((await wiped.findUserByLogin('meera@x.in'))?.id).toBe('c1');
  });

  it('never overwrites a Redis that has data', async () => {
    const live = new MemoryStore(() => NOW.getTime());
    await live.saveWatch(watch('only-in-redis'));
    expect(await restoreIfEmpty(live, new PgArchive(pool as unknown as PoolLike, clock))).toEqual({ restored: false, reason: 'redis has data' });
    expect((await live.listWatches()).map((w) => w.aoi_id)).toEqual(['only-in-redis']);
  });

  it('first start with data only in Redis copies it into the empty Postgres (backfill), then leaves it alone', async () => {
    await pool.query('TRUNCATE watches, area_records, scans, alerts, verifications, acks, escalations, reports, report_photos, users, evidence, regions, boundaries, devices, transfer_rejections, scan_metrics, latest_areas');
    const live = new MemoryStore(() => NOW.getTime());
    await live.saveWatch(watch('w1'));
    await live.pushScanSummary('w1', scan(4));
    await live.pushAlert(alert('a1'));
    await live.saveReport(report('r1'), Buffer.from('P'));
    const a = new PgArchive(pool as unknown as PoolLike, clock);
    expect(await syncOnStart(live, a)).toMatchObject({ action: 'backfilled', report: { watches: 1, scans: 1, alerts: 1, reports: 1 } });
    expect(await a.counts()).toMatchObject({ watches: 1, scans: 1, alerts: 1, reports: 1 });
    expect(await syncOnStart(live, a)).toEqual({ action: 'none', reason: 'redis has data' }); // second start: nothing to do
    await backfill(live, a); // running it again changes nothing
    expect((await a.counts()).alerts).toBe(1);
  });

  it('keeps Night watch forests and triggers, and restores them to an empty Redis', async () => {
    await pool.query('TRUNCATE watches, area_records, scans, alerts, verifications, acks, escalations, reports, report_photos, users, evidence, regions, boundaries, devices, transfer_rejections, scan_metrics, latest_areas, risk_forests, risk_triggers');
    const a = new PgArchive(pool as unknown as PoolLike, clock);
    const store = durable(new MemoryStore(() => NOW.getTime()), a);
    await store.saveRiskForest(riskForest('rf_pg00000000001'));
    await store.saveRiskForest(riskForest('rf_pg0000000gone', { name: 'Old box' }));
    await store.saveRiskForest(riskForest('rf_pg0000000gone', { name: 'Old box', removedAt: ago(0.5), removedBy: 'Officer Rao' })); // removed: kept, not restored
    await store.saveRiskTrigger(riskTrigger('trg_pg0000000001', 2));
    await store.saveRiskTrigger(riskTrigger('trg_pg0000000001', 2)); // redelivered by Kafka
    await store.saveRiskTrigger(riskTrigger('trg_pg000000radar', 3, { kind: 'radar_drop', fire: undefined, radar: { dropDb: 4.1, cells: 3, areaHa: 0.27, latestDate: '2026-12-04', referenceDate: '2026-11-22', orbit: '63 descending' } }));
    await store.saveRiskTrigger(riskTrigger('trg_pg00000000old', 40 * 24)); // 40 days: kept in Postgres, not put back in Redis
    await a.flush();
    expect(await a.counts()).toMatchObject({ risk_forests: 2, risk_triggers: 3 });
    const gone = await q('SELECT removed_at, data FROM risk_forests WHERE id=$1', ['rf_pg0000000gone']);
    expect(gone[0].removed_at).not.toBeNull();
    expect(gone[0].data.removedBy).toBe('Officer Rao');

    const wiped = new MemoryStore(() => NOW.getTime());
    const result = await restoreIfEmpty(wiped, new PgArchive(pool as unknown as PoolLike, clock));
    expect(result).toMatchObject({ restored: true, riskForests: 1, riskTriggers: 2 });
    expect((await wiped.listRiskForests()).map((f) => f.id)).toEqual(['rf_pg00000000001']);
    expect((await wiped.listRiskTriggers()).map((t) => t.id)).toEqual(['trg_pg0000000001', 'trg_pg000000radar']); // newest first
    expect(await wiped.listRiskParts()).toEqual([]); // part states and grids are re-made by the next sweep
    // A Redis that holds only Night watch records is not empty: never overwritten
    expect(await restoreIfEmpty(wiped, new PgArchive(pool as unknown as PoolLike, clock))).toEqual({ restored: false, reason: 'redis has data' });
  });

  it('cleans up the throwaway database', async () => {
    await pool.end();
    await admin.query(`DROP DATABASE ${dbName}`);
    await admin.end();
  });
});
