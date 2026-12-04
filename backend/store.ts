import type { AreaRecord, Trend } from './pipeline';
import type { Coords } from './data_fetcher/sentinel_fetcher';
import type { Priority, DriverType } from './analysis/drivers';
import type { LegalVerdict } from './legal/assess';
import type { Region, RegionTile, RegionTileImages } from './regions';
import { bboxesOverlap, type Boundary } from './legal/boundaries';
import type { BBox } from './data_fetcher/sentinel_fetcher';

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
  lastPriority?: Priority;
  lastTrend?: Trend;
  lastLostSqKm?: number;
  lastDrivers?: DriverType[];
  protected?: boolean;
  lastLegal?: LegalVerdict | null;
  /** Region scan that promoted this tile, if any. */
  regionId?: string;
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
}

export type AlertType = 'active_deforestation' | 'growth' | 'new_clearing_confirmed' | 'mining' | 'industrial' | 'fire' | 'protected_area'
  | 'recent_clearing' | 'radar_loss' | 'likely_illegal';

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
  deliveries?: { channel: string; ok: boolean; detail?: string }[];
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
}

export interface Store {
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
  pushAlert(alert: AlertEvent): Promise<void>;
  listAlerts(limit?: number): Promise<AlertEvent[]>;

  saveReport(report: CitizenReport, photo: Buffer | null): Promise<void>;
  listReports(limit?: number): Promise<CitizenReport[]>;
  getReportPhoto(id: string): Promise<{ data: Buffer; mime: string } | null>;

  saveRegion(region: Region): Promise<void>;
  getRegion(id: string): Promise<Region | null>;
  listRegions(): Promise<Region[]>;
  deleteRegion(id: string): Promise<boolean>;
  saveRegionTile(tile: RegionTile, images?: RegionTileImages): Promise<void>;
  getRegionTiles(id: string): Promise<RegionTile[]>;
  getRegionTileImages(id: string, index: number): Promise<RegionTileImages | null>;
  /** Atomically counts tiles promoted to a full scan; returns the new count. */
  incrRegionPromotions(id: string): Promise<number>;

  saveBoundary(b: Boundary): Promise<void>;
  listBoundaries(): Promise<Boundary[]>;
  deleteBoundary(id: string): Promise<boolean>;
  /** User boundaries whose bounding box overlaps `bbox`. */
  boundariesIn(bbox: BBox): Promise<Boundary[]>;

  ping(): Promise<boolean>;
}

export const HISTORY_LIMIT = 50;
export const ALERTS_LIMIT = 200;
export const REPORTS_LIMIT = 500;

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
  boundaries = new Map<string, Boundary>();
  constructor(private now: () => number = Date.now) {}

  async setAreaHistory(id: string, data: AreaRecord) { this.areas.set(id, data); }
  async getAreaHistory(id: string) { return this.areas.get(id) ?? null; }
  async saveWatch(e: WatchEntry) { this.watches.set(e.aoi_id, e); }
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
  async pushAlert(a: AlertEvent) { this.alerts = [a, ...this.alerts].slice(0, ALERTS_LIMIT); }
  async listAlerts(limit = ALERTS_LIMIT) { return this.alerts.slice(0, limit); }
  async saveReport(r: CitizenReport, photo: Buffer | null) {
    this.reports = [r, ...this.reports].slice(0, REPORTS_LIMIT);
    if (photo && r.photoMime) this.photos.set(r.id, { data: photo, mime: r.photoMime });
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
  }
  async getRegionTiles(id: string) { return [...(this.tiles.get(id)?.values() ?? [])].sort((a, b) => a.index - b.index); }
  async getRegionTileImages(id: string, index: number) { return this.tileImages.get(id)?.get(index) ?? null; }
  async incrRegionPromotions(id: string) { const n = (this.promoted.get(id) ?? 0) + 1; this.promoted.set(id, n); return n; }
  async saveBoundary(b: Boundary) { this.boundaries.set(b.id, b); }
  async listBoundaries() { return [...this.boundaries.values()]; }
  async deleteBoundary(id: string) { return this.boundaries.delete(id); }
  async boundariesIn(bbox: BBox) { return [...this.boundaries.values()].filter((b) => bboxesOverlap(b.bbox, bbox)); }
  async ping() { return true; }
}
