import type { AreaRecord, Trend } from './pipeline';
import type { Coords } from './data_fetcher/sentinel_fetcher';
import type { Priority, DriverType } from './analysis/drivers';
import type { LegalVerdict } from './legal/assess';
import type { Region, RegionTile, RegionTileImages } from './regions';
import { bboxesOverlap, type Boundary } from './legal/boundaries';
import type { BBox } from './data_fetcher/sentinel_fetcher';
import type { SimSessionInfo } from './sim/model';
import type { RiskForest, RiskPartState, RiskTrigger } from './riskmap/model';

// ---------------------------------------------------------------------------
// Storage contract. RedisWatcherState implements it for real; MemoryStore is
// a drop-in used by tests. Redis key layout (see redis_wrapper.ts):
//   area:<aoi_id>                       latest full scan record (JSON)
//   watch:<aoi_id>  + set watches       watchlist entry (JSON)
//   geo aois                            AOI positions (GEOADD) for map queries
//   user:<uid>:area:<aoi_id>:sq_km      latest lost area — threshold baseline
//   history:<aoi_id>                    capped list of scan summaries
//   alert:dedup:<key>                   SET NX EX — one alert per event
//   job:claim:<jobId>                   SET NX EX — one run per Kafka job
//   alerts                              capped list of sent alerts
//   report:<id> + list reports + geo reports   citizen reports
//   region:<id> + set regions           region scan definitions
//   region:<id>:tiles (hash index→JSON) tile results; region:<id>:images (hash) thumbnails
//   region:<id>:promoted                counter of tiles sent to a full scan
//   boundary:<id> + set boundaries      leases, approved diversions, no-go zones
//   verifications (hash id→JSON)        field verdicts on alerts / reports
//   transfer:rejections (list)          refused airplane-mode packets (newest first, capped)
//   field:devices (hash id→JSON)        phones whose public keys may sign packets
//   acks, escalations (hash alertId→JSON)  ranger "on my way" / unanswered-alert escalations
//   users (hash id→JSON) + users:login (hash login→id)   citizen accounts
//   evidence (hash ref→JSON)            fingerprints of issued PDF reports
//   sim:session:<id>                    forest-simulator session (JSON, expires after 30 days)
//   sim:ground:<id>                     real Sentinel-2 picture the session's forest was seeded from (JPEG base64)
//   riskmap:forests (hash id→JSON)      poaching risk map: forests officers added (officers only)
//   riskmap:parts (hash id→JSON)        mapping status of each 10 km part
//   riskmap:triggers (hash id→JSON) + riskmap:triggers:by_at (zset ms→id)  night-fire / radar triggers
//                                       Redis keeps RISK_TRIGGER_KEEP_DAYS; Postgres keeps forests and triggers
//   riskmap:blob:<key>                  30 m grids (deflated), rankings, brief results — Redis only, recomputable
// ---------------------------------------------------------------------------

export interface WatchEntry {
  aoi_id: string;
  userId: string;
  name: string;
  coords: Coords;
  createdAt: string;
  state?: string | null;
  lastScanAt?: string;
  lastStatus?: string;
  /** When the latest job was queued (stale-job detection). */
  lastQueuedAt?: string;
  /** When the latest scan finished or failed. */
  lastAttemptAt?: string;
  /** Consecutive failed scans (drives retry backoff); reset by a successful scan. */
  failures?: number;
  lastError?: string;
  lastConfidence?: number;
  lastCo2Tonnes?: number;
  lastConfirmation?: 'confirmed' | 'suspected' | 'none';
  lastPriority?: Priority;
  lastTrend?: Trend;
  lastLostSqKm?: number;
  lastDrivers?: DriverType[];
  protected?: boolean;
  lastLegal?: LegalVerdict | null;
  /** Region scan that promoted this tile, if any. */
  regionId?: string;
  /** Found by an Autopilot run over a district: its alerts say so. */
  autopilot?: { regionId: string; district: string; state: string };
  /** A forest-simulator area (synthetic imagery): never rescanned with real imagery, left out of statistics. */
  simulation?: boolean;
}

export interface ScanSummary {
  at: string;
  sceneDate: string | null;
  areas: (number | null)[];
  lostSqKm: number;
  trend: Trend | undefined;
  priority: Priority | undefined;
  drivers: DriverType[];
  co2Tonnes: number;
  fireCount: number;
  /** Loss between the two newest clear passes (km²). */
  recentLostSqKm?: number | null;
  radarLossSqKm?: number | null;
  legal?: LegalVerdict | null;
  confidence?: number | null;
  confirmation?: 'confirmed' | 'suspected' | 'none' | null;
}

export type AlertType = 'active_deforestation' | 'growth' | 'new_clearing_confirmed' | 'mining' | 'industrial' | 'fire' | 'protected_area'
  | 'recent_clearing' | 'radar_loss' | 'likely_illegal'
  /** Raised by an officer from the dashboard ("send to field phones"), not by a model. */
  | 'field_check';

/** Values used by the alert templates in backend/alerts/i18n.ts. */
export type AlertParams = Record<string, string | number | null>;

export interface AlertEvent {
  id: string;
  aoi_id: string;
  type: AlertType;
  severity: Priority;
  title: string;
  message: string;
  coords: Coords;
  name: string;
  /** Collapses repeats of the same event (same AOI, type and evidence date). */
  dedupKey: string;
  createdAt: string;
  /** Language-neutral facts behind title/message, so alerts can be worded in Hindi, Kannada, etc. */
  params?: AlertParams;
  /** Sample sent from the dashboard; channels label it as a test. */
  test?: boolean;
  /** Raised by the forest simulator: labelled [SIMULATION] everywhere, never escalated or counted. */
  simulation?: boolean;
  deliveries?: { channel: string; ok: boolean; detail?: string }[];
  /** Set on alerts an officer dispatched by hand: who sent it and the instruction for the ranger. */
  dispatch?: { by?: string; note?: string };
  /** Field check by an officer (merged in by the API). */
  verification?: Verification;
  /**
   * One scan, one message: the other alerts the same scan raised, mentioned in
   * this alert's message and call instead of being sent on their own.
   */
  also?: Pick<AlertEvent, 'id' | 'type' | 'title' | 'message' | 'params'>[];
  /** Covered by alert `groupedWith`'s message: in the feed, but no message, call, phone alarm or escalation of its own. */
  quiet?: boolean;
  groupedWith?: string;
  /** Officers only (merged in by the API): a relayed check for this alert that was refused, newer than any verdict. */
  transferRejection?: TransferRejection;
}

export type ReportCategory = 'logging' | 'mining' | 'fire' | 'encroachment' | 'construction' | 'other';

export interface CitizenReport {
  id: string;
  coords: Coords;
  category: ReportCategory;
  note: string;
  reporter?: string;
  photoMime: string | null;
  createdAt: string;
  /** Watched AOIs within 2 km. */
  nearbyAois: string[];
  locationSource: 'exif' | 'device' | 'map';
  verification?: Verification;
  /** Citizen account that filed it (signed-in reporters see it under "My reports"). */
  userId?: string;
}

/** A ranger has seen an alert and is heading to the spot ("On my way"). */
export interface AlertAck {
  alertId: string;
  by: string;
  via: 'telegram' | 'web' | 'phone';
  at: string;
}

/** Nobody responded to an urgent alert in time, so it was escalated (voice call / senior group). */
export interface AlertEscalation {
  alertId: string;
  at: string;
  /** Channels that delivered the escalation. */
  delivered: string[];
}

/** A citizen account. The password is stored only as a salted scrypt hash. */
export interface CitizenUser {
  id: string;
  name: string;
  /** Normalised phone number (10 digits) or lower-case email. */
  login: string;
  passwordHash: string;
  createdAt: string;
}

/** A registered fingerprint of a report, so a printed PDF can be checked later. */
export interface EvidenceRecord {
  ref: string;
  kind: 'area' | 'report';
  targetId: string;
  /** SHA-256 (hex) over the canonical facts + image hashes. */
  hash: string;
  issuedAt: string;
  /** The facts that were hashed (small, human-readable). */
  facts: Record<string, unknown>;
}

/** Pushed to every open browser over Server-Sent Events (via Redis pub/sub between servers). */
export type LiveEvent =
  | { type: 'scan'; aoi_id: string; status: string; priority?: string; progress?: { stage: string; step: number; total: number }; at: string }
  | { type: 'alert'; alert: AlertEvent; at: string }
  /** Channel results for an alert that was already published (alerts go live before Telegram/SMS/voice finish). */
  | { type: 'delivery'; alertId: string; deliveries: NonNullable<AlertEvent['deliveries']>; at: string }
  | { type: 'watch'; aoi_id: string; at: string }
  | { type: 'region'; regionId: string; index: number; status: string; at: string }
  | { type: 'report'; id: string; at: string }
  | { type: 'verification'; targetId: string; verdict: string; at: string }
  | { type: 'ack'; alertId: string; by: string; at: string }
  | { type: 'escalation'; alertId: string; at: string }
  | { type: 'transfer_rejected'; transferId: string; alertId?: string; reason: TransferRejection['reason']; at: string };

/** One finished (or failed) scan, for the System page. */
export interface ScanMetric {
  aoi_id: string;
  at: string;
  status: 'done' | 'failed';
  ms: number;
  timings?: Record<string, number>;
  priority?: string;
}

/** Ground truth from the field: an officer checked an alert or a citizen report on site. */
export interface Verification {
  /** Alert id or report id. */
  targetId: string;
  kind: 'alert' | 'report';
  /** confirmed = clearing really there; false_alarm = nothing there; unsure = could not tell. */
  verdict: 'confirmed' | 'false_alarm' | 'unsure';
  note?: string;
  by?: string;
  at: string;
  /** Where the checker stood (phone GPS), if shared. */
  location?: Coords;
  /** GPS accuracy of `location`, metres. */
  accuracyM?: number;
  /** Distance from `location` to the alert spot, metres — evidence the check was done on site. */
  distanceM?: number;
  /**
   * Set when the check travelled phone-to-phone by QR with no network (airplane-mode
   * transfer) before a phone with signal uploaded it. Only intact packets are recorded.
   */
  relay?: {
    from: string; uploadedBy?: string; hops: number; transferId: string; integrity: 'intact'; uploadedAt: string;
    /** The registered phone that signed the packet (absent: unsigned, e.g. a phone on plain http). */
    device?: string; deviceLabel?: string;
  };
  /** One small photo from the spot (base64 JPEG, ≤ 16 000 chars). */
  photo?: string;
}

/**
 * A field check that travelled phone-to-phone by QR and was refused on upload:
 * altered in transit (fingerprint mismatch) or implausible (time / GPS). Kept
 * as a short security log for the ranger desk; officers only.
 */
export interface TransferRejection {
  transferId: string;
  /** The phone that sealed the packet (as the packet says). */
  from: string;
  /** The phone that tried to upload it. */
  uploadedBy?: string;
  alertId?: string;
  reason: 'altered' | 'time' | 'gps' | 'signature';
  /** Why, in words, for the ranger desk. */
  detail: string;
  at: string;
}
export const TRANSFER_REJECTIONS_LIMIT = 100;

/** A phone whose public key may sign airplane-mode packets (registered by a signed-in officer). */
export interface FieldDevice {
  id: string;
  publicJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  label: string;
  registeredAt: string;
}

export const METRICS_LIMIT = 500;

export interface Store {
  // ── live updates ──
  publishLive(event: LiveEvent): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribeLive(cb: (event: LiveEvent) => void): () => void;

  // ── metrics ──
  recordScanMetric(m: ScanMetric): Promise<void>;
  listScanMetrics(limit?: number): Promise<ScanMetric[]>;
  incrCounter(name: string, by?: number): Promise<void>;
  getCounters(): Promise<Record<string, number>>;

  // ── field verification ──
  saveVerification(v: Verification): Promise<void>;
  listVerifications(): Promise<Verification[]>;
  /** Refused airplane-mode packets, newest first (capped). */
  saveTransferRejection(r: TransferRejection): Promise<void>;
  listTransferRejections(limit?: number): Promise<TransferRejection[]>;
  /** Phones allowed to sign airplane-mode packets. */
  saveDevice(d: FieldDevice): Promise<void>;
  getDevice(id: string): Promise<FieldDevice | null>;
  listDevices(): Promise<FieldDevice[]>;

  // ── ranger response ──
  saveAck(a: AlertAck): Promise<void>;
  listAcks(): Promise<AlertAck[]>;
  saveEscalation(e: AlertEscalation): Promise<void>;
  listEscalations(): Promise<AlertEscalation[]>;

  // ── citizen accounts ──
  /** False when the login is already taken. */
  createUser(u: CitizenUser): Promise<boolean>;
  getUser(id: string): Promise<CitizenUser | null>;
  findUserByLogin(login: string): Promise<CitizenUser | null>;

  // ── evidence registry ──
  saveEvidence(e: EvidenceRecord): Promise<void>;
  getEvidence(ref: string): Promise<EvidenceRecord | null>;

  // ── forest simulator ──
  saveSimSession(s: SimSessionInfo): Promise<void>;
  getSimSession(id: string): Promise<SimSessionInfo | null>;
  /** The real true-colour picture of a seeded session (kept out of the session JSON, ~50 KB). */
  saveSimGround(id: string, jpegBase64: string): Promise<void>;
  getSimGround(id: string): Promise<string | null>;

  setAreaHistory(aoi_id: string, data: AreaRecord): Promise<void>;
  getAreaHistory(aoi_id: string): Promise<AreaRecord | null>;

  saveWatch(entry: WatchEntry): Promise<void>;
  getWatch(aoi_id: string): Promise<WatchEntry | null>;
  listWatches(): Promise<WatchEntry[]>;
  removeWatch(aoi_id: string): Promise<boolean>;
  watchesNear(coords: Coords, radiusKm: number): Promise<string[]>;

  getLatestArea(userId: string, aoi_id: string): Promise<number | null>;
  setLatestArea(userId: string, aoi_id: string, sqkm: number): Promise<void>;

  pushScanSummary(aoi_id: string, s: ScanSummary): Promise<void>;
  getScanSummaries(aoi_id: string, limit?: number): Promise<ScanSummary[]>;

  /** True the first time a key is claimed within the TTL (dedup). */
  claimAlert(dedupKey: string, ttlSeconds: number): Promise<boolean>;
  /** True the first time a job id is claimed (idempotent consumer). */
  claimJob(jobId: string, ttlSeconds: number): Promise<boolean>;
  /** Gives a claimed job id back, so a job that failed can be tried again (by any server). */
  releaseJob(jobId: string): Promise<void>;
  pushAlert(alert: AlertEvent): Promise<void>;
  /** Records the channel results of a stored alert, publishes a `delivery` live event; returns the updated alert (null if it was trimmed). */
  setAlertDeliveries(id: string, deliveries: NonNullable<AlertEvent['deliveries']>): Promise<AlertEvent | null>;
  listAlerts(limit?: number): Promise<AlertEvent[]>;

  saveReport(report: CitizenReport, photo: Buffer | null): Promise<void>;
  listReports(limit?: number): Promise<CitizenReport[]>;
  getReportPhoto(id: string): Promise<{ data: Buffer; mime: string } | null>;

  saveRegion(region: Region): Promise<void>;
  getRegion(id: string): Promise<Region | null>;
  listRegions(): Promise<Region[]>;
  deleteRegion(id: string): Promise<boolean>;
  saveRegionTile(tile: RegionTile, images?: RegionTileImages): Promise<void>;
  /** Saves many tiles at once (a new Autopilot run) with a single live event. */
  saveRegionTiles(regionId: string, tiles: RegionTile[]): Promise<void>;
  getRegionTile(id: string, index: number): Promise<RegionTile | null>;
  getRegionTiles(id: string): Promise<RegionTile[]>;
  getRegionTileImages(id: string, index: number): Promise<RegionTileImages | null>;
  /** Atomically counts tiles promoted to a full scan; returns the new count. */
  incrRegionPromotions(id: string): Promise<number>;
  /** Counts tiles screened for the first time (Autopilot promotes when it reaches tileCount). */
  incrRegionDone(id: string): Promise<number>;

  saveBoundary(b: Boundary): Promise<void>;
  listBoundaries(): Promise<Boundary[]>;
  deleteBoundary(id: string): Promise<boolean>;
  /** User boundaries whose bounding box overlaps `bbox`. */
  boundariesIn(bbox: BBox): Promise<Boundary[]>;

  // ── Poaching risk map (officers only; never published on the public live stream) ──
  saveRiskForest(f: RiskForest): Promise<void>;
  getRiskForest(id: string): Promise<RiskForest | null>;
  /** Every forest, removed ones included (callers skip `removedAt`). */
  listRiskForests(): Promise<RiskForest[]>;
  saveRiskPart(p: RiskPartState): Promise<void>;
  getRiskPart(id: string): Promise<RiskPartState | null>;
  listRiskParts(): Promise<RiskPartState[]>;
  deleteRiskParts(ids: string[]): Promise<void>;
  saveRiskTrigger(t: RiskTrigger): Promise<void>;
  getRiskTrigger(id: string): Promise<RiskTrigger | null>;
  /** Triggers seen at or after `sinceIso` (all kept ones when omitted), newest first. */
  listRiskTriggers(sinceIso?: string): Promise<RiskTrigger[]>;
  /** Large derived values (grids, rankings, brief results): Redis only, never archived. */
  getRiskBlob(key: string): Promise<string | null>;
  setRiskBlob(key: string, value: string, ttlSeconds?: number): Promise<void>;
  deleteRiskBlobs(keys: string[]): Promise<void>;

  ping(): Promise<boolean>;
}

export const HISTORY_LIMIT = 50;
/** Risk-map triggers stay in Redis this long (Postgres keeps everything). */
export const RISK_TRIGGER_KEEP_DAYS = 30;

/** Records at or after `sinceIso` (all when omitted), newest first by `time`. */
export function newestFirst<T>(items: T[], time: (x: T) => string, sinceIso?: string): T[] {
  const since = sinceIso ? Date.parse(sinceIso) : -Infinity;
  return items.filter((x) => Date.parse(time(x)) >= since).sort((a, b) => Date.parse(time(b)) - Date.parse(time(a)));
}
/** Simulator sessions are kept this long after their last change. */
export const SIM_SESSION_TTL_SECONDS = 30 * 24 * 3600;
export const ALERTS_LIMIT = 200;
export const REPORTS_LIMIT = 500;

/** The small live event for an area record (never the full imagery payload). */
export const scanEvent = (r: AreaRecord, at: string): LiveEvent => ({
  type: 'scan', aoi_id: r.aoi_id, status: r.status, at,
  ...(r.priority ? { priority: r.priority } : {}),
  ...(r.progress ? { progress: r.progress } : {}),
});

const toRad = (d: number) => (d * Math.PI) / 180;
export function distanceKm(a: Coords, b: Coords): number {
  const h = Math.sin(toRad(b.lat - a.lat) / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(toRad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** In-memory Store — same semantics as Redis, used by tests. */
export class MemoryStore implements Store {
  areas = new Map<string, AreaRecord>();
  watches = new Map<string, WatchEntry>();
  latest = new Map<string, number>();
  history = new Map<string, ScanSummary[]>();
  claims = new Map<string, number>();
  alerts: AlertEvent[] = [];
  reports: CitizenReport[] = [];
  photos = new Map<string, { data: Buffer; mime: string }>();
  regions = new Map<string, Region>();
  tiles = new Map<string, Map<number, RegionTile>>();
  tileImages = new Map<string, Map<number, RegionTileImages>>();
  promoted = new Map<string, number>();
  regionDone = new Map<string, number>();
  boundaries = new Map<string, Boundary>();
  metrics: ScanMetric[] = [];
  counters: Record<string, number> = {};
  verifications = new Map<string, Verification>();
  transferRejections: TransferRejection[] = [];
  devices = new Map<string, FieldDevice>();
  acks = new Map<string, AlertAck>();
  escalations = new Map<string, AlertEscalation>();
  users = new Map<string, CitizenUser>();
  evidence = new Map<string, EvidenceRecord>();
  simSessions = new Map<string, SimSessionInfo>();
  simGround = new Map<string, string>();
  riskForests = new Map<string, RiskForest>();
  riskParts = new Map<string, RiskPartState>();
  riskTriggers = new Map<string, RiskTrigger>();
  riskBlobs = new Map<string, { value: string; expires: number }>();
  private listeners = new Set<(e: LiveEvent) => void>();
  constructor(private now: () => number = Date.now) {}

  private emit(e: LiveEvent) { for (const l of this.listeners) { try { l(e); } catch { /* listener errors never break writes */ } } }
  private stamp = () => new Date(this.now()).toISOString();
  async publishLive(e: LiveEvent) { this.emit(e); }
  subscribeLive(cb: (e: LiveEvent) => void) { this.listeners.add(cb); return () => { this.listeners.delete(cb); }; }
  async recordScanMetric(m: ScanMetric) { this.metrics = [m, ...this.metrics].slice(0, METRICS_LIMIT); }
  async listScanMetrics(limit = METRICS_LIMIT) { return this.metrics.slice(0, limit); }
  async incrCounter(name: string, by = 1) { this.counters[name] = (this.counters[name] ?? 0) + by; }
  async getCounters() { return { ...this.counters }; }
  async saveVerification(v: Verification) {
    this.verifications.set(v.targetId, v);
    this.emit({ type: 'verification', targetId: v.targetId, verdict: v.verdict, at: v.at });
  }
  async listVerifications() { return [...this.verifications.values()]; }
  async saveTransferRejection(r: TransferRejection) {
    this.transferRejections = [r, ...this.transferRejections].slice(0, TRANSFER_REJECTIONS_LIMIT);
    this.emit({ type: 'transfer_rejected', transferId: r.transferId, ...(r.alertId ? { alertId: r.alertId } : {}), reason: r.reason, at: r.at });
  }
  async listTransferRejections(limit = TRANSFER_REJECTIONS_LIMIT) { return this.transferRejections.slice(0, limit); }
  async saveDevice(d: FieldDevice) { this.devices.set(d.id, d); }
  async getDevice(id: string) { return this.devices.get(id) ?? null; }
  async listDevices() { return [...this.devices.values()]; }
  async saveAck(a: AlertAck) { this.acks.set(a.alertId, a); this.emit({ type: 'ack', alertId: a.alertId, by: a.by, at: a.at }); }
  async listAcks() { return [...this.acks.values()]; }
  async saveEscalation(e: AlertEscalation) { this.escalations.set(e.alertId, e); this.emit({ type: 'escalation', alertId: e.alertId, at: e.at }); }
  async listEscalations() { return [...this.escalations.values()]; }
  async createUser(u: CitizenUser) {
    if ([...this.users.values()].some((x) => x.login === u.login)) return false;
    this.users.set(u.id, u);
    return true;
  }
  async getUser(id: string) { return this.users.get(id) ?? null; }
  async findUserByLogin(login: string) { return [...this.users.values()].find((u) => u.login === login) ?? null; }
  async saveEvidence(e: EvidenceRecord) { this.evidence.set(e.ref, e); }
  async getEvidence(ref: string) { return this.evidence.get(ref) ?? null; }
  async saveSimSession(s: SimSessionInfo) { this.simSessions.set(s.id, structuredClone(s)); }
  async getSimSession(id: string) { const s = this.simSessions.get(id); return s ? structuredClone(s) : null; }
  async saveSimGround(id: string, jpg: string) { this.simGround.set(id, jpg); }
  async getSimGround(id: string) { return this.simGround.get(id) ?? null; }
  async saveRiskForest(f: RiskForest) { this.riskForests.set(f.id, structuredClone(f)); }
  async getRiskForest(id: string) { const f = this.riskForests.get(id); return f ? structuredClone(f) : null; }
  async listRiskForests() { return [...this.riskForests.values()].map((f) => structuredClone(f)); }
  async saveRiskPart(p: RiskPartState) { this.riskParts.set(p.id, structuredClone(p)); }
  async getRiskPart(id: string) { const p = this.riskParts.get(id); return p ? structuredClone(p) : null; }
  async listRiskParts() { return [...this.riskParts.values()].map((p) => structuredClone(p)); }
  async deleteRiskParts(ids: string[]) { for (const id of ids) this.riskParts.delete(id); }
  async saveRiskTrigger(t: RiskTrigger) {
    this.riskTriggers.set(t.id, structuredClone(t));
    // Same retention as Redis (Postgres keeps them)
    const cutoff = this.now() - RISK_TRIGGER_KEEP_DAYS * 86400e3;
    for (const [id, x] of this.riskTriggers) if (!(Date.parse(x.at) >= cutoff)) this.riskTriggers.delete(id);
  }
  async getRiskTrigger(id: string) { const t = this.riskTriggers.get(id); return t ? structuredClone(t) : null; }
  async listRiskTriggers(sinceIso?: string) { return newestFirst([...this.riskTriggers.values()], (t) => t.at, sinceIso).map((t) => structuredClone(t)); }
  async getRiskBlob(key: string) {
    const b = this.riskBlobs.get(key);
    if (!b || b.expires < this.now()) return null;
    return b.value;
  }
  async setRiskBlob(key: string, value: string, ttlSeconds?: number) {
    this.riskBlobs.set(key, { value, expires: ttlSeconds ? this.now() + ttlSeconds * 1000 : Infinity });
  }
  async deleteRiskBlobs(keys: string[]) { for (const k of keys) this.riskBlobs.delete(k); }

  async setAreaHistory(id: string, data: AreaRecord) {
    this.areas.set(id, data);
    this.emit(scanEvent(data, this.stamp()));
  }
  async getAreaHistory(id: string) { return this.areas.get(id) ?? null; }
  async saveWatch(e: WatchEntry) { this.watches.set(e.aoi_id, e); this.emit({ type: 'watch', aoi_id: e.aoi_id, at: this.stamp() }); }
  async getWatch(id: string) { return this.watches.get(id) ?? null; }
  async listWatches() { return [...this.watches.values()]; }
  async removeWatch(id: string) { return this.watches.delete(id); }
  async watchesNear(c: Coords, r: number) {
    return [...this.watches.values()].filter((w) => distanceKm(c, w.coords) <= r).map((w) => w.aoi_id);
  }
  async getLatestArea(u: string, id: string) { return this.latest.get(`${u}:${id}`) ?? null; }
  async setLatestArea(u: string, id: string, v: number) { this.latest.set(`${u}:${id}`, v); }
  async pushScanSummary(id: string, s: ScanSummary) {
    this.history.set(id, [s, ...(this.history.get(id) ?? [])].slice(0, HISTORY_LIMIT));
  }
  async getScanSummaries(id: string, limit = HISTORY_LIMIT) { return (this.history.get(id) ?? []).slice(0, limit); }
  async claimAlert(key: string, ttl: number) {
    const exp = this.claims.get(key);
    if (exp && exp > this.now()) return false;
    this.claims.set(key, this.now() + ttl * 1000);
    return true;
  }
  async claimJob(id: string, ttl: number) { return this.claimAlert(`job:${id}`, ttl); }
  async releaseJob(id: string) { this.claims.delete(`job:${id}`); }
  async pushAlert(a: AlertEvent) { this.alerts = [a, ...this.alerts].slice(0, ALERTS_LIMIT); this.emit({ type: 'alert', alert: a, at: this.stamp() }); }
  async setAlertDeliveries(id: string, deliveries: NonNullable<AlertEvent['deliveries']>) {
    this.alerts = this.alerts.map((a) => (a.id === id ? { ...a, deliveries } : a));
    this.emit({ type: 'delivery', alertId: id, deliveries, at: this.stamp() });
    return this.alerts.find((a) => a.id === id) ?? null;
  }
  async listAlerts(limit = ALERTS_LIMIT) { return this.alerts.slice(0, limit); }
  async saveReport(r: CitizenReport, photo: Buffer | null) {
    this.reports = [r, ...this.reports].slice(0, REPORTS_LIMIT);
    if (photo && r.photoMime) this.photos.set(r.id, { data: photo, mime: r.photoMime });
    this.emit({ type: 'report', id: r.id, at: this.stamp() });
  }
  async listReports(limit = REPORTS_LIMIT) { return this.reports.slice(0, limit); }
  async getReportPhoto(id: string) { return this.photos.get(id) ?? null; }
  async saveRegion(r: Region) { this.regions.set(r.id, r); }
  async getRegion(id: string) { return this.regions.get(id) ?? null; }
  async listRegions() { return [...this.regions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)); }
  async deleteRegion(id: string) {
    this.tiles.delete(id); this.tileImages.delete(id); this.promoted.delete(id);
    return this.regions.delete(id);
  }
  async saveRegionTile(t: RegionTile, images?: RegionTileImages) {
    if (!this.tiles.has(t.regionId)) this.tiles.set(t.regionId, new Map());
    this.tiles.get(t.regionId)!.set(t.index, t);
    if (images) {
      if (!this.tileImages.has(t.regionId)) this.tileImages.set(t.regionId, new Map());
      this.tileImages.get(t.regionId)!.set(t.index, images);
    }
    this.emit({ type: 'region', regionId: t.regionId, index: t.index, status: t.status, at: this.stamp() });
  }
  async saveRegionTiles(regionId: string, tiles: RegionTile[]) {
    if (!this.tiles.has(regionId)) this.tiles.set(regionId, new Map());
    for (const t of tiles) this.tiles.get(regionId)!.set(t.index, t);
    if (tiles.length) this.emit({ type: 'region', regionId, index: -1, status: 'queued', at: this.stamp() });
  }
  async getRegionTile(id: string, index: number) { return this.tiles.get(id)?.get(index) ?? null; }
  async getRegionTiles(id: string) { return [...(this.tiles.get(id)?.values() ?? [])].sort((a, b) => a.index - b.index); }
  async getRegionTileImages(id: string, index: number) { return this.tileImages.get(id)?.get(index) ?? null; }
  async incrRegionPromotions(id: string) { const n = (this.promoted.get(id) ?? 0) + 1; this.promoted.set(id, n); return n; }
  async incrRegionDone(id: string) { const n = (this.regionDone.get(id) ?? 0) + 1; this.regionDone.set(id, n); return n; }
  async saveBoundary(b: Boundary) { this.boundaries.set(b.id, b); }
  async listBoundaries() { return [...this.boundaries.values()]; }
  async deleteBoundary(id: string) { return this.boundaries.delete(id); }
  async boundariesIn(bbox: BBox) { return [...this.boundaries.values()].filter((b) => bboxesOverlap(b.bbox, bbox)); }
  async ping() { return true; }
}
