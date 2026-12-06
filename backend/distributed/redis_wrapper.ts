import Redis from 'ioredis';
import type { AreaRecord } from '../pipeline';
import type { Coords } from '../data_fetcher/sentinel_fetcher';
import type { Region, RegionTile, RegionTileImages } from '../regions';
import { bboxesOverlap, type Boundary } from '../legal/boundaries';
import type { BBox } from '../data_fetcher/sentinel_fetcher';
import type { SimSessionInfo } from '../sim/model';
import {
  ALERTS_LIMIT, HISTORY_LIMIT, REPORTS_LIMIT, METRICS_LIMIT, SIM_SESSION_TTL_SECONDS, TRANSFER_REJECTIONS_LIMIT, scanEvent,
  type AlertEvent, type CitizenReport, type ScanSummary, type Store, type WatchEntry,
  type LiveEvent, type ScanMetric, type Verification, type TransferRejection, type FieldDevice,
  type AlertAck, type AlertEscalation, type CitizenUser, type EvidenceRecord,
  RISK_TRIGGER_KEEP_DAYS,
} from '../store';
import type { RiskForest, RiskPartState, RiskTrigger } from '../riskmap/model';

/** Poaching risk map: forests and part states (hash of JSON by id), triggers (hash + time index), derived blobs. */
const RISK = {
  forests: 'riskmap:forests',
  parts: 'riskmap:parts',
  triggers: 'riskmap:triggers',
  triggersByAt: 'riskmap:triggers:by_at',
  blob: (key: string) => `riskmap:blob:${key}`,
} as const;

/** Pub/sub channel that fans live events out to every API server (each relays them to its browsers). */
export const LIVE_CHANNEL = 'canopywatch:live';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

/** Redis implementation of the Store contract — key layout documented in store.ts. */
export class RedisWatcherState implements Store {
  private client: Redis;
  private subscriber: Redis | null = null;
  private listeners = new Set<(e: LiveEvent) => void>();

  constructor(client?: Redis) {
    this.client = client ?? new Redis(REDIS_URL, {
      maxRetriesPerRequest: 3,
      retryStrategy: (times) => Math.min(times * 500, 5000),
    });
    this.client.on('connect', () => console.log('[Redis] Connected'));
    this.client.on('error', (err) => console.error('[Redis] Error:', err.message));
  }

  /** The underlying connection (shared cache, pub/sub). */
  get redis() { return this.client; }

  // ── Live events (Redis pub/sub → SSE) ─────────────────────────────────────
  async publishLive(event: LiveEvent): Promise<void> {
    try { await this.client.publish(LIVE_CHANNEL, JSON.stringify(event)); } catch { /* live updates are best-effort */ }
  }

  subscribeLive(cb: (e: LiveEvent) => void): () => void {
    this.listeners.add(cb);
    if (!this.subscriber) {
      // A connection in subscriber mode can't run other commands — use a dedicated one
      this.subscriber = this.client.duplicate();
      this.subscriber.subscribe(LIVE_CHANNEL).catch((err) => console.error('[Redis] subscribe failed:', err.message));
      this.subscriber.on('message', (_ch, msg) => {
        let e: LiveEvent;
        try { e = JSON.parse(msg); } catch { return; }
        for (const l of this.listeners) { try { l(e); } catch { /* ignore */ } }
      });
    }
    return () => { this.listeners.delete(cb); };
  }

  private now = () => new Date().toISOString();

  // ── Metrics ───────────────────────────────────────────────────────────────
  async recordScanMetric(m: ScanMetric): Promise<void> {
    await this.client.multi().lpush('metrics:scans', JSON.stringify(m)).ltrim('metrics:scans', 0, METRICS_LIMIT - 1).exec();
  }

  async listScanMetrics(limit = METRICS_LIMIT): Promise<ScanMetric[]> {
    return (await this.client.lrange('metrics:scans', 0, limit - 1)).map((r) => JSON.parse(r));
  }

  async incrCounter(name: string, by = 1): Promise<void> {
    await this.client.hincrby('metrics:counters', name, by);
  }

  async getCounters(): Promise<Record<string, number>> {
    const raw = await this.client.hgetall('metrics:counters');
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Number(v)]));
  }

  // ── Field verification ────────────────────────────────────────────────────
  async saveVerification(v: Verification): Promise<void> {
    await this.client.hset('verifications', v.targetId, JSON.stringify(v));
    await this.publishLive({ type: 'verification', targetId: v.targetId, verdict: v.verdict, at: v.at });
  }

  async listVerifications(): Promise<Verification[]> {
    return Object.values(await this.client.hgetall('verifications')).map((r) => JSON.parse(r));
  }

  async saveTransferRejection(r: TransferRejection): Promise<void> {
    await this.client.multi().lpush('transfer:rejections', JSON.stringify(r)).ltrim('transfer:rejections', 0, TRANSFER_REJECTIONS_LIMIT - 1).exec();
    await this.publishLive({ type: 'transfer_rejected', transferId: r.transferId, ...(r.alertId ? { alertId: r.alertId } : {}), reason: r.reason, at: r.at });
  }

  async listTransferRejections(limit = TRANSFER_REJECTIONS_LIMIT): Promise<TransferRejection[]> {
    return (await this.client.lrange('transfer:rejections', 0, limit - 1)).map((r) => JSON.parse(r));
  }

  async saveDevice(d: FieldDevice): Promise<void> {
    await this.client.hset('field:devices', d.id, JSON.stringify(d));
  }

  async getDevice(id: string): Promise<FieldDevice | null> {
    const raw = await this.client.hget('field:devices', id);
    return raw ? JSON.parse(raw) : null;
  }

  async listDevices(): Promise<FieldDevice[]> {
    return Object.values(await this.client.hgetall('field:devices')).map((r) => JSON.parse(r));
  }

  // ── Ranger response ───────────────────────────────────────────────────────
  async saveAck(a: AlertAck): Promise<void> {
    await this.client.hset('acks', a.alertId, JSON.stringify(a));
    await this.publishLive({ type: 'ack', alertId: a.alertId, by: a.by, at: a.at });
  }

  async listAcks(): Promise<AlertAck[]> {
    return Object.values(await this.client.hgetall('acks')).map((r) => JSON.parse(r));
  }

  async saveEscalation(e: AlertEscalation): Promise<void> {
    await this.client.hset('escalations', e.alertId, JSON.stringify(e));
    await this.publishLive({ type: 'escalation', alertId: e.alertId, at: e.at });
  }

  async listEscalations(): Promise<AlertEscalation[]> {
    return Object.values(await this.client.hgetall('escalations')).map((r) => JSON.parse(r));
  }

  // ── Citizen accounts: users (id → JSON) + users:login (login → id) ────────
  async createUser(u: CitizenUser): Promise<boolean> {
    // HSETNX on the login index makes registration race-free
    if (!(await this.client.hsetnx('users:login', u.login, u.id))) return false;
    await this.client.hset('users', u.id, JSON.stringify(u));
    return true;
  }

  async getUser(id: string): Promise<CitizenUser | null> {
    const raw = await this.client.hget('users', id);
    return raw ? JSON.parse(raw) : null;
  }

  async findUserByLogin(login: string): Promise<CitizenUser | null> {
    const id = await this.client.hget('users:login', login);
    return id ? this.getUser(id) : null;
  }

  // ── Evidence registry ─────────────────────────────────────────────────────
  async saveEvidence(e: EvidenceRecord): Promise<void> {
    await this.client.hset('evidence', e.ref, JSON.stringify(e));
  }

  async getEvidence(ref: string): Promise<EvidenceRecord | null> {
    const raw = await this.client.hget('evidence', ref);
    return raw ? JSON.parse(raw) : null;
  }

  // ── Forest simulator ──────────────────────────────────────────────────────
  async saveSimSession(s: SimSessionInfo): Promise<void> {
    await this.client.set(`sim:session:${s.id}`, JSON.stringify(s), 'EX', SIM_SESSION_TTL_SECONDS);
  }

  async getSimSession(id: string): Promise<SimSessionInfo | null> {
    const raw = await this.client.get(`sim:session:${id}`);
    return raw ? JSON.parse(raw) : null;
  }

  async saveSimGround(id: string, jpegBase64: string): Promise<void> {
    await this.client.set(`sim:ground:${id}`, jpegBase64, 'EX', SIM_SESSION_TTL_SECONDS);
  }

  async getSimGround(id: string): Promise<string | null> {
    return this.client.get(`sim:ground:${id}`);
  }

  async ping() {
    try { return (await this.client.ping()) === 'PONG'; } catch { return false; }
  }

  // ── Poaching risk map (officers only; deliberately never published on the live stream) ──
  private async hashGet<T>(key: string, id: string): Promise<T | null> {
    const raw = await this.client.hget(key, id);
    return raw ? JSON.parse(raw) : null;
  }
  private async hashAll<T>(key: string): Promise<T[]> {
    return Object.values(await this.client.hgetall(key)).map((raw) => JSON.parse(raw));
  }

  async saveRiskForest(f: RiskForest): Promise<void> { await this.client.hset(RISK.forests, f.id, JSON.stringify(f)); }
  async getRiskForest(id: string): Promise<RiskForest | null> { return this.hashGet<RiskForest>(RISK.forests, id); }
  async listRiskForests(): Promise<RiskForest[]> { return this.hashAll<RiskForest>(RISK.forests); }
  async saveRiskPart(p: RiskPartState): Promise<void> { await this.client.hset(RISK.parts, p.id, JSON.stringify(p)); }
  async getRiskPart(id: string): Promise<RiskPartState | null> { return this.hashGet<RiskPartState>(RISK.parts, id); }
  async listRiskParts(): Promise<RiskPartState[]> { return this.hashAll<RiskPartState>(RISK.parts); }
  async deleteRiskParts(ids: string[]): Promise<void> { if (ids.length) await this.client.hdel(RISK.parts, ...ids); }

  async saveRiskTrigger(t: RiskTrigger): Promise<void> {
    const at = Date.parse(t.at);
    const cutoff = Date.now() - RISK_TRIGGER_KEEP_DAYS * 86400e3;
    const old = await this.client.zrangebyscore(RISK.triggersByAt, '-inf', `(${cutoff}`);
    const m = this.client.multi().hset(RISK.triggers, t.id, JSON.stringify(t)).zadd(RISK.triggersByAt, Number.isFinite(at) ? at : Date.now(), t.id);
    if (old.length) m.hdel(RISK.triggers, ...old).zrem(RISK.triggersByAt, ...old);
    await m.exec();
  }
  async getRiskTrigger(id: string): Promise<RiskTrigger | null> { return this.hashGet<RiskTrigger>(RISK.triggers, id); }
  async listRiskTriggers(sinceIso?: string): Promise<RiskTrigger[]> {
    const since = sinceIso ? Date.parse(sinceIso) : NaN;
    const ids = await this.client.zrevrangebyscore(RISK.triggersByAt, '+inf', Number.isFinite(since) ? since : '-inf');
    if (!ids.length) return [];
    return (await this.client.hmget(RISK.triggers, ...ids)).filter((r): r is string => !!r).map((r) => JSON.parse(r));
  }

  async getRiskBlob(key: string): Promise<string | null> { return this.client.get(RISK.blob(key)); }
  async setRiskBlob(key: string, value: string, ttlSeconds?: number): Promise<void> {
    if (ttlSeconds) await this.client.set(RISK.blob(key), value, 'EX', Math.max(1, Math.round(ttlSeconds)));
    else await this.client.set(RISK.blob(key), value);
  }
  async deleteRiskBlobs(keys: string[]): Promise<void> { if (keys.length) await this.client.del(...keys.map(RISK.blob)); }

  async getAreaHistory(aoi_id: string): Promise<AreaRecord | null> {
    const data = await this.client.get(`area:${aoi_id}`);
    return data ? JSON.parse(data) : null;
  }

  async setAreaHistory(aoi_id: string, data: AreaRecord): Promise<void> {
    await this.client.set(`area:${aoi_id}`, JSON.stringify(data));
    if (!data.progress) console.log(`[Redis] ${aoi_id} → ${data.status}`);
    await this.publishLive(scanEvent(data, this.now()));
  }

  // ── Watchlist (the "Active Watchlist" registry) ───────────────────────────
  async saveWatch(entry: WatchEntry): Promise<void> {
    await this.client.multi()
      .set(`watch:${entry.aoi_id}`, JSON.stringify(entry))
      .sadd('watches', entry.aoi_id)
      .geoadd('aois', entry.coords.lng, entry.coords.lat, entry.aoi_id)
      .exec();
    await this.publishLive({ type: 'watch', aoi_id: entry.aoi_id, at: this.now() });
  }

  async getWatch(aoi_id: string): Promise<WatchEntry | null> {
    const data = await this.client.get(`watch:${aoi_id}`);
    return data ? JSON.parse(data) : null;
  }

  async listWatches(): Promise<WatchEntry[]> {
    const ids = await this.client.smembers('watches');
    if (!ids.length) return [];
    const raw = await this.client.mget(ids.map((id) => `watch:${id}`));
    return raw.filter((r): r is string => !!r).map((r) => JSON.parse(r));
  }

  async removeWatch(aoi_id: string): Promise<boolean> {
    const res = await this.client.multi()
      .del(`watch:${aoi_id}`)
      .srem('watches', aoi_id)
      .zrem('aois', aoi_id)
      .exec();
    return Number(res?.[0]?.[1] ?? 0) > 0;
  }

  async watchesNear(coords: Coords, radiusKm: number): Promise<string[]> {
    return (await this.client.geosearch('aois', 'FROMLONLAT', coords.lng, coords.lat, 'BYRADIUS', radiusKm, 'km')) as string[];
  }

  // ── Threshold baseline: user:<id>:area:<aoi>:sq_km (CLAUDE.md design) ─────
  async getLatestArea(userId: string, aoi_id: string): Promise<number | null> {
    const v = await this.client.get(`user:${userId}:area:${aoi_id}:sq_km`);
    return v == null ? null : Number(v);
  }

  async setLatestArea(userId: string, aoi_id: string, sqkm: number): Promise<void> {
    await this.client.set(`user:${userId}:area:${aoi_id}:sq_km`, String(sqkm));
  }

  async pushScanSummary(aoi_id: string, s: ScanSummary): Promise<void> {
    await this.client.multi()
      .lpush(`history:${aoi_id}`, JSON.stringify(s))
      .ltrim(`history:${aoi_id}`, 0, HISTORY_LIMIT - 1)
      .exec();
  }

  async getScanSummaries(aoi_id: string, limit = HISTORY_LIMIT): Promise<ScanSummary[]> {
    return (await this.client.lrange(`history:${aoi_id}`, 0, limit - 1)).map((r) => JSON.parse(r));
  }

  // ── Alert deduplication + feed ─────────────────────────────────────────────
  async claimAlert(dedupKey: string, ttlSeconds: number): Promise<boolean> {
    return (await this.client.set(`alert:dedup:${dedupKey}`, '1', 'EX', ttlSeconds, 'NX')) === 'OK';
  }

  async claimJob(jobId: string, ttlSeconds: number): Promise<boolean> {
    return (await this.client.set(`job:claim:${jobId}`, '1', 'EX', ttlSeconds, 'NX')) === 'OK';
  }

  async releaseJob(jobId: string): Promise<void> {
    await this.client.del(`job:claim:${jobId}`);
  }

  async pushAlert(alert: AlertEvent): Promise<void> {
    await this.client.multi()
      .lpush('alerts', JSON.stringify(alert))
      .ltrim('alerts', 0, ALERTS_LIMIT - 1)
      .exec();
    await this.publishLive({ type: 'alert', alert, at: this.now() });
  }

  async setAlertDeliveries(id: string, deliveries: NonNullable<AlertEvent['deliveries']>): Promise<AlertEvent | null> {
    // The alert was just pushed, so it is near the head of the list. A new alert
    // pushed meanwhile shifts positions, so the swap happens in Lua: replace the
    // item that is byte-for-byte the one we read, wherever it is now.
    // (JSON is built in Node — Lua's cjson would turn [] into {}.)
    const raw = await this.client.lrange('alerts', 0, 49);
    const old = raw.find((r) => { try { return JSON.parse(r).id === id; } catch { return false; } });
    const updated: AlertEvent | null = old ? { ...JSON.parse(old), deliveries } : null;
    if (old) {
      await this.client.eval(
        `local items = redis.call('LRANGE', KEYS[1], 0, 59)
         for i, item in ipairs(items) do
           if item == ARGV[1] then redis.call('LSET', KEYS[1], i - 1, ARGV[2]) return 1 end
         end
         return 0`,
        1, 'alerts', old, JSON.stringify(updated),
      );
    }
    await this.publishLive({ type: 'delivery', alertId: id, deliveries, at: this.now() });
    return updated;
  }

  async listAlerts(limit = ALERTS_LIMIT): Promise<AlertEvent[]> {
    return (await this.client.lrange('alerts', 0, limit - 1)).map((r) => JSON.parse(r));
  }

  // ── Citizen reports ───────────────────────────────────────────────────────
  async saveReport(report: CitizenReport, photo: Buffer | null): Promise<void> {
    const m = this.client.multi()
      .set(`report:${report.id}`, JSON.stringify(report))
      .lpush('reports', report.id)
      .ltrim('reports', 0, REPORTS_LIMIT - 1)
      .geoadd('reports:geo', report.coords.lng, report.coords.lat, report.id);
    if (photo && report.photoMime) m.set(`report:${report.id}:photo`, photo).set(`report:${report.id}:mime`, report.photoMime);
    await m.exec();
    await this.publishLive({ type: 'report', id: report.id, at: this.now() });
  }

  async listReports(limit = REPORTS_LIMIT): Promise<CitizenReport[]> {
    const ids = await this.client.lrange('reports', 0, limit - 1);
    if (!ids.length) return [];
    const raw = await this.client.mget(ids.map((id) => `report:${id}`));
    return raw.filter((r): r is string => !!r).map((r) => JSON.parse(r));
  }

  async getReportPhoto(id: string): Promise<{ data: Buffer; mime: string } | null> {
    const [data, mime] = await Promise.all([
      this.client.getBuffer(`report:${id}:photo`),
      this.client.get(`report:${id}:mime`),
    ]);
    return data && mime ? { data, mime } : null;
  }

  // ── Region scans ──────────────────────────────────────────────────────────
  async saveRegion(region: Region): Promise<void> {
    await this.client.multi().set(`region:${region.id}`, JSON.stringify(region)).sadd('regions', region.id).exec();
  }

  async getRegion(id: string): Promise<Region | null> {
    const data = await this.client.get(`region:${id}`);
    return data ? JSON.parse(data) : null;
  }

  async listRegions(): Promise<Region[]> {
    const ids = await this.client.smembers('regions');
    if (!ids.length) return [];
    const raw = await this.client.mget(ids.map((id) => `region:${id}`));
    return raw.filter((r): r is string => !!r).map((r) => JSON.parse(r) as Region)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async deleteRegion(id: string): Promise<boolean> {
    const res = await this.client.multi()
      .del(`region:${id}`).srem('regions', id)
      .del(`region:${id}:tiles`, `region:${id}:images`, `region:${id}:promoted`, `region:${id}:done`)
      .exec();
    return Number(res?.[0]?.[1] ?? 0) > 0;
  }

  async saveRegionTile(tile: RegionTile, images?: RegionTileImages): Promise<void> {
    const m = this.client.multi().hset(`region:${tile.regionId}:tiles`, String(tile.index), JSON.stringify(tile));
    if (images) m.hset(`region:${tile.regionId}:images`, String(tile.index), JSON.stringify(images));
    await m.exec();
    await this.publishLive({ type: 'region', regionId: tile.regionId, index: tile.index, status: tile.status, at: this.now() });
  }

  async saveRegionTiles(regionId: string, tiles: RegionTile[]): Promise<void> {
    if (!tiles.length) return;
    const fields: string[] = [];
    for (const t of tiles) fields.push(String(t.index), JSON.stringify(t));
    await this.client.hset(`region:${regionId}:tiles`, ...fields);
    await this.publishLive({ type: 'region', regionId, index: -1, status: 'queued', at: this.now() });
  }

  async getRegionTile(id: string, index: number): Promise<RegionTile | null> {
    const raw = await this.client.hget(`region:${id}:tiles`, String(index));
    return raw ? JSON.parse(raw) : null;
  }

  async getRegionTiles(id: string): Promise<RegionTile[]> {
    const all = await this.client.hvals(`region:${id}:tiles`);
    return all.map((r) => JSON.parse(r) as RegionTile).sort((a, b) => a.index - b.index);
  }

  async getRegionTileImages(id: string, index: number): Promise<RegionTileImages | null> {
    const data = await this.client.hget(`region:${id}:images`, String(index));
    return data ? JSON.parse(data) : null;
  }

  async incrRegionDone(id: string): Promise<number> {
    return this.client.incr(`region:${id}:done`);
  }

  async incrRegionPromotions(id: string): Promise<number> {
    return this.client.incr(`region:${id}:promoted`);
  }

  // ── Legal boundaries ──────────────────────────────────────────────────────
  async saveBoundary(b: Boundary): Promise<void> {
    await this.client.multi().set(`boundary:${b.id}`, JSON.stringify(b)).sadd('boundaries', b.id).exec();
  }

  async listBoundaries(): Promise<Boundary[]> {
    const ids = await this.client.smembers('boundaries');
    if (!ids.length) return [];
    const raw = await this.client.mget(ids.map((id) => `boundary:${id}`));
    return raw.filter((r): r is string => !!r).map((r) => JSON.parse(r));
  }

  async deleteBoundary(id: string): Promise<boolean> {
    const res = await this.client.multi().del(`boundary:${id}`).srem('boundaries', id).exec();
    return Number(res?.[0]?.[1] ?? 0) > 0;
  }

  async boundariesIn(bbox: BBox): Promise<Boundary[]> {
    return (await this.listBoundaries()).filter((b) => bboxesOverlap(b.bbox, bbox));
  }

  async quit() {
    await this.subscriber?.quit().catch(() => {});
    await this.client.quit();
  }
}
