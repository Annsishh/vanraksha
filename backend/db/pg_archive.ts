import type { AlertAck, AlertEscalation, AlertEvent, CitizenReport, CitizenUser, EvidenceRecord, FieldDevice, ScanMetric, ScanSummary, TransferRejection, Verification, WatchEntry } from '../store';
import type { AreaRecord } from '../pipeline';
import type { Region } from '../regions';
import type { Boundary } from '../legal/boundaries';
import type { PoolLike } from './migrate';
import type { RiskForest, RiskTrigger } from '../riskmap/model';
import { RISK_TRIGGER_KEEP_DAYS } from '../store';

// ---------------------------------------------------------------------------
// The durable copy of the important data. Writes are queued and run one at a
// time, in order, and NEVER throw into the caller: a Postgres outage must not
// stop a scan, an alert or a ranger's check (Redis stays the source the app
// reads). A failed write is counted and logged; the backfill repairs gaps.
// ---------------------------------------------------------------------------

export const MAX_PENDING_WRITES = 5000;

/** JSON text Postgres accepts (jsonb rejects the \u0000 escape). */
export const toJson = (v: unknown) => JSON.stringify(v).replace(/\\u0000/g, '');

/** A valid ISO timestamp or null (a bad date must not fail the whole write). */
export const ts = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

export interface ArchiveSnapshot {
  watches: WatchEntry[];
  areas: AreaRecord[];
  scans: { aoi_id: string; scan: ScanSummary }[];
  latestAreas: { userId: string; aoi_id: string; sqKm: number }[];
  alerts: AlertEvent[];
  verifications: Verification[];
  acks: AlertAck[];
  escalations: AlertEscalation[];
  reports: { report: CitizenReport; photo: Buffer | null }[];
  users: CitizenUser[];
  evidence: EvidenceRecord[];
  boundaries: Boundary[];
  devices: FieldDevice[];
  rejections: TransferRejection[];
  /** Poaching risk map: forests still in use, and triggers from the last RISK_TRIGGER_KEEP_DAYS (what Redis keeps). */
  riskForests: RiskForest[];
  riskTriggers: RiskTrigger[];
}

export class PgArchive {
  private chain: Promise<unknown> = Promise.resolve();
  private pending = 0;
  written = 0;
  failures = 0;
  dropped = 0;
  lastError: string | null = null;

  constructor(readonly pool: PoolLike, private now: () => Date = () => new Date(), private log: Pick<Console, 'warn'> = console) {}

  /** Queues one write. Never throws; if Postgres is far behind the oldest-first order is kept and the newest is dropped (and counted). */
  enqueue(label: string, fn: () => Promise<unknown>): void {
    if (this.pending >= MAX_PENDING_WRITES) { this.dropped++; return; }
    this.pending++;
    this.chain = this.chain.then(fn).then(
      () => { this.written++; },
      (err: Error) => {
        this.failures++;
        this.lastError = `${label}: ${err.message}`;
        if (this.failures <= 5 || this.failures % 100 === 0) this.log.warn(`[Postgres] ${label} not archived (${this.failures} failed so far): ${err.message}`);
      },
    ).finally(() => { this.pending--; });
  }

  /** Resolves when everything queued so far has been written (or has failed). */
  async flush(): Promise<void> { await this.chain; }

  get stats() { return { pending: this.pending, written: this.written, failures: this.failures, dropped: this.dropped, lastError: this.lastError }; }

  private q = (sql: string, params: unknown[]) => this.pool.query(sql, params);

  // ── writes (idempotent upserts) ─────────────────────────────────────────
  upsertWatch(w: WatchEntry) {
    return this.q(
      `INSERT INTO watches (aoi_id, user_id, name, state, lat, lng, priority, simulation, created_at, updated_at, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (aoi_id) DO UPDATE SET user_id=$2, name=$3, state=$4, lat=$5, lng=$6, priority=$7, simulation=$8, updated_at=$10, data=$11, removed_at=NULL`,
      [w.aoi_id, w.userId ?? null, w.name ?? null, w.state ?? null, w.coords?.lat ?? null, w.coords?.lng ?? null, w.lastPriority ?? null, !!w.simulation, ts(w.createdAt), this.now().toISOString(), toJson(w)],
    );
  }
  /** Soft delete: a removed watch's scans and alerts stay in the history. */
  markWatchRemoved(aoiId: string) {
    return this.q('UPDATE watches SET removed_at=$2 WHERE aoi_id=$1', [aoiId, this.now().toISOString()]);
  }
  upsertArea(aoiId: string, r: AreaRecord) {
    return this.q(
      `INSERT INTO area_records (aoi_id, status, updated_at, data) VALUES ($1,$2,$3,$4)
       ON CONFLICT (aoi_id) DO UPDATE SET status=$2, updated_at=$3, data=$4`,
      [aoiId, r.status ?? null, this.now().toISOString(), toJson(r)],
    );
  }
  addScan(aoiId: string, s: ScanSummary) {
    const at = ts(s.at);
    if (!at) return Promise.resolve();
    return this.q(
      `INSERT INTO scans (aoi_id, at, trend, priority, lost_sq_km, data) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (aoi_id, at) DO UPDATE SET trend=$3, priority=$4, lost_sq_km=$5, data=$6`,
      [aoiId, at, s.trend ?? null, s.priority ?? null, Number.isFinite(s.lostSqKm) ? s.lostSqKm : null, toJson(s)],
    );
  }
  upsertLatestArea(userId: string, aoiId: string, sqKm: number) {
    return this.q(
      `INSERT INTO latest_areas (user_id, aoi_id, sq_km, updated_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, aoi_id) DO UPDATE SET sq_km=$3, updated_at=$4`,
      [userId, aoiId, sqKm, this.now().toISOString()],
    );
  }
  upsertAlert(a: AlertEvent) {
    return this.q(
      `INSERT INTO alerts (id, aoi_id, type, severity, title, lat, lng, simulation, test, created_at, data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (id) DO UPDATE SET severity=$4, title=$5, simulation=$8, test=$9, data=$11`,
      [a.id, a.aoi_id ?? null, a.type, a.severity, a.title ?? null, a.coords?.lat ?? null, a.coords?.lng ?? null, !!a.simulation, !!a.test, ts(a.createdAt) ?? this.now().toISOString(), toJson(a)],
    );
  }
  upsertVerification(v: Verification) {
    return this.q(
      `INSERT INTO verifications (target_id, kind, verdict, at, data) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (target_id) DO UPDATE SET kind=$2, verdict=$3, at=$4, data=$5`,
      [v.targetId, v.kind, v.verdict, ts(v.at) ?? this.now().toISOString(), toJson(v)],
    );
  }
  upsertAck(a: AlertAck) {
    return this.q(`INSERT INTO acks (alert_id, at, data) VALUES ($1,$2,$3) ON CONFLICT (alert_id) DO UPDATE SET at=$2, data=$3`, [a.alertId, ts(a.at) ?? this.now().toISOString(), toJson(a)]);
  }
  upsertEscalation(e: AlertEscalation) {
    return this.q(`INSERT INTO escalations (alert_id, at, data) VALUES ($1,$2,$3) ON CONFLICT (alert_id) DO UPDATE SET at=$2, data=$3`, [e.alertId, ts(e.at) ?? this.now().toISOString(), toJson(e)]);
  }
  async upsertReport(r: CitizenReport, photo: Buffer | null) {
    await this.q(
      `INSERT INTO reports (id, category, lat, lng, user_id, created_at, data) VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (id) DO UPDATE SET category=$2, user_id=$5, data=$7`,
      [r.id, r.category, r.coords?.lat ?? null, r.coords?.lng ?? null, r.userId ?? null, ts(r.createdAt) ?? this.now().toISOString(), toJson(r)],
    );
    if (photo && r.photoMime) {
      await this.q(`INSERT INTO report_photos (report_id, mime, photo) VALUES ($1,$2,$3) ON CONFLICT (report_id) DO UPDATE SET mime=$2, photo=$3`, [r.id, r.photoMime, photo]);
    }
  }
  upsertUser(u: CitizenUser) {
    return this.q(`INSERT INTO users (id, login, created_at, data) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET data=$4`, [u.id, u.login, ts(u.createdAt), toJson(u)]);
  }
  upsertEvidence(e: EvidenceRecord) {
    return this.q(`INSERT INTO evidence (ref, kind, target_id, issued_at, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (ref) DO UPDATE SET data=$5`, [e.ref, e.kind, e.targetId, ts(e.issuedAt), toJson(e)]);
  }
  upsertRegion(r: Region) {
    return this.q(`INSERT INTO regions (id, name, kind, created_at, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$2, kind=$3, data=$5`, [r.id, r.name, r.kind ?? 'rect', ts(r.createdAt), toJson(r)]);
  }
  upsertBoundary(b: Boundary) {
    return this.q(`INSERT INTO boundaries (id, name, kind, source, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO UPDATE SET name=$2, kind=$3, source=$4, data=$5`, [b.id, b.name, b.kind, b.source, toJson(b)]);
  }
  deleteBoundary(id: string) { return this.q('DELETE FROM boundaries WHERE id=$1', [id]); }
  upsertDevice(d: FieldDevice) {
    return this.q(`INSERT INTO devices (id, label, registered_at, data) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET label=$2, data=$4`, [d.id, d.label, ts(d.registeredAt), toJson(d)]);
  }
  addRejection(r: TransferRejection) {
    return this.q(
      `INSERT INTO transfer_rejections (transfer_id, at, alert_id, reason, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (transfer_id, at) DO NOTHING`,
      [r.transferId, ts(r.at) ?? this.now().toISOString(), r.alertId ?? null, r.reason, toJson(r)],
    );
  }
  upsertRiskForest(f: RiskForest) {
    return this.q(
      `INSERT INTO risk_forests (id, name, created_at, removed_at, data) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET name=$2, created_at=$3, removed_at=$4, data=$5`,
      [f.id, f.name, ts(f.createdAt) ?? this.now().toISOString(), ts(f.removedAt), toJson(f)],
    );
  }
  upsertRiskTrigger(t: RiskTrigger) {
    return this.q(
      `INSERT INTO risk_triggers (id, forest_id, kind, at, data) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (id) DO UPDATE SET forest_id=$2, kind=$3, at=$4, data=$5`,
      [t.id, t.forestId, t.kind, ts(t.at) ?? this.now().toISOString(), toJson(t)],
    );
  }
  addMetric(m: ScanMetric) {
    return this.q(
      `INSERT INTO scan_metrics (aoi_id, at, status, ms, data) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (aoi_id, at) DO NOTHING`,
      [m.aoi_id, ts(m.at) ?? this.now().toISOString(), m.status, Math.round(m.ms), toJson(m)],
    );
  }

  // ── reads (restore and status) ──────────────────────────────────────────
  async counts(): Promise<Record<string, number>> {
    const tables = ['watches', 'area_records', 'scans', 'alerts', 'verifications', 'acks', 'escalations', 'reports', 'users', 'evidence', 'regions', 'boundaries', 'devices', 'transfer_rejections', 'scan_metrics', 'latest_areas', 'risk_forests', 'risk_triggers'];
    const out: Record<string, number> = {};
    for (const t of tables) out[t] = Number((await this.pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n);
    return out;
  }

  /** Everything needed to rebuild an empty Redis, oldest first (so lists keep their order). */
  async snapshot(limits = { alerts: 200, reports: 500, scansPerWatch: 50 }): Promise<ArchiveSnapshot> {
    const rows = async (sql: string, params: unknown[] = []) => (await this.pool.query(sql, params)).rows;
    const data = <T>(r: { data: T }[]) => r.map((x) => x.data);
    const watches = data<WatchEntry>(await rows('SELECT data FROM watches WHERE removed_at IS NULL ORDER BY created_at'));
    const keepSince = new Date(this.now().getTime() - RISK_TRIGGER_KEEP_DAYS * 86400e3).toISOString();
    const ids = watches.map((w) => w.aoi_id);
    return {
      watches,
      areas: ids.length ? data<AreaRecord>(await rows('SELECT data FROM area_records WHERE aoi_id = ANY($1)', [ids])) : [],
      scans: ids.length
        ? (await rows(
          `SELECT aoi_id, data FROM (SELECT aoi_id, at, data, row_number() OVER (PARTITION BY aoi_id ORDER BY at DESC) AS rn FROM scans WHERE aoi_id = ANY($1)) s
           WHERE rn <= $2 ORDER BY aoi_id, at ASC`, [ids, limits.scansPerWatch])).map((r) => ({ aoi_id: r.aoi_id as string, scan: r.data as ScanSummary }))
        : [],
      latestAreas: (await rows('SELECT user_id, aoi_id, sq_km FROM latest_areas')).map((r) => ({ userId: r.user_id, aoi_id: r.aoi_id, sqKm: Number(r.sq_km) })),
      alerts: data<AlertEvent>(await rows('SELECT data FROM (SELECT data, created_at FROM alerts ORDER BY created_at DESC LIMIT $1) a ORDER BY created_at ASC', [limits.alerts])),
      verifications: data<Verification>(await rows('SELECT data FROM verifications ORDER BY at')),
      acks: data<AlertAck>(await rows('SELECT data FROM acks ORDER BY at')),
      escalations: data<AlertEscalation>(await rows('SELECT data FROM escalations ORDER BY at')),
      reports: (await rows(
        `SELECT r.data, p.photo FROM (SELECT * FROM reports ORDER BY created_at DESC LIMIT $1) r LEFT JOIN report_photos p ON p.report_id = r.id ORDER BY r.created_at ASC`, [limits.reports],
      )).map((r) => ({ report: r.data as CitizenReport, photo: (r.photo as Buffer | null) ?? null })),
      users: data<CitizenUser>(await rows('SELECT data FROM users ORDER BY created_at')),
      evidence: data<EvidenceRecord>(await rows('SELECT data FROM evidence ORDER BY issued_at')),
      boundaries: data<Boundary>(await rows("SELECT data FROM boundaries WHERE source = 'user'")),
      devices: data<FieldDevice>(await rows('SELECT data FROM devices ORDER BY registered_at')),
      rejections: data<TransferRejection>(await rows('SELECT data FROM (SELECT data, at FROM transfer_rejections ORDER BY at DESC LIMIT 100) t ORDER BY at ASC')),
      riskForests: data<RiskForest>(await rows('SELECT data FROM risk_forests WHERE removed_at IS NULL ORDER BY created_at')),
      riskTriggers: data<RiskTrigger>(await rows('SELECT data FROM risk_triggers WHERE at >= $1 ORDER BY at', [keepSince])),
    };
  }
}
