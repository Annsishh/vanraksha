import type { AreaRecord } from '../../backend/pipeline';
import type { AlertEvent, CitizenReport, ScanSummary, WatchEntry } from '../../backend/store';
import type { DashboardSummary } from '../../backend/app';
import type { Region, RegionTile, RegionTileImages, RegionProgress, RegionBounds } from '../../backend/regions';
import type { Boundary, BoundaryKind } from '../../backend/legal/boundaries';
import type { AccuracySummary } from '../../backend/analysis/accuracy';
import type { DashboardSeries, MetricsSummary } from '../../backend/analysis/insights';
import type { HotspotFeed, Hotspot } from '../../backend/sources/hotspots';
import type { TopicLag } from '../../backend/distributed/kafka_wrapper';
import type { Verification } from '../../backend/store';
import type { RangerSummary, QueueItem } from '../../backend/ranger';
import type { MyReport, TimelineStep } from '../../backend/citizen';
import type { EvidenceRecord, AlertAck } from '../../backend/store';
import type { EvidenceStatus } from '../../backend/evidence';
import type { RiskForest, RiskSpot, RiskSummary, RiskTrigger } from '../../backend/riskmap/model';
import { authHeader } from './auth';
import { citizenHeader, type CitizenSession } from './citizen';

export type { RangerSummary, QueueItem, MyReport, TimelineStep, EvidenceRecord, AlertAck, EvidenceStatus };
export type { RiskForest, RiskSpot, RiskSummary, RiskTrigger };

/** A national park or sanctuary at a point (Night watch: add a forest by clicking it). */
export interface ProtectedAreaChoice { id: string; name: string; detail: string | null; widthKm: number; heightKm: number; parts: number | null; tooBig: boolean; error: string | null }

/** Fetches an officer-only file (it needs the token, so it can't be a plain link). */
async function officerFile(path: string, fallbackName: string): Promise<{ blob: Blob; filename: string }> {
  const res = await fetch(path, { headers: authHeader() });
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new Error(data?.error ?? `${res.status} ${res.statusText}`);
  }
  const name = res.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] ?? fallbackName;
  return { blob: await res.blob(), filename: name };
}

export interface CitizenProfile {
  user: { id: string; name: string; login: string; createdAt: string };
  reports: MyReport[];
  stats: { total: number; confirmed: number; underReview: number; checked: number; linkedToWatch: number };
}
export type EvidenceCheck = EvidenceRecord & { status: EvidenceStatus; currentHash: string | null };

export type { AccuracySummary, DashboardSeries, MetricsSummary, HotspotFeed, Hotspot, TopicLag, Verification };

export interface LiveStats {
  watched: number; monitoredSqKm: number; states: number; scans24h: number; medianScanSec: number | null;
  alerts7d: number; lostHa: number; co2Tonnes: number; atRisk: number; precision: number | null; verified: number;
  featured: null | {
    aoi_id: string; name: string; state: string | null; coords: { lat: number; lng: number }; priority: string;
    lostHa: number; drivers: string[]; confidence: number | null; confirmation: string | null; scannedAt?: string; tileKm?: number;
  };
}

export interface SystemInfo {
  at: string; redis: boolean; sseClients: number; counters: Record<string, number>;
  metrics: MetricsSummary;
  process: { uptimeSec: number; rssMb: number };
  kafka?: { lag: TopicLag[] | { error: string }; consumers: Record<string, boolean>; producer: boolean; regionPartitions: number };
  cache?: Record<string, { hits: number; misses: number }>;
}

export type { AreaRecord, AlertEvent, CitizenReport, ScanSummary, WatchEntry, DashboardSummary };
export type { Region, RegionTile, RegionTileImages, RegionProgress, RegionBounds, Boundary, BoundaryKind };

export interface Health {
  redis: boolean;
  auth?: 'pin' | 'open';
  kafka?: { producer: boolean; scanWorker: boolean; notifier: boolean; regionWorker?: boolean };
  features?: Record<string, boolean>;
}

export interface Delivery { channel: string; ok: boolean; detail?: string; }

/** Autopilot run: compact tiles for a district map (i = tile index, s = status). */
export interface AutopilotTile { i: number; row: number; col: number; s: RegionTile['status']; lat: number; lng: number; lossHa?: number; flagged?: boolean; watchId?: string }
export interface AutopilotStatus { region: Region; progress: RegionProgress; tiles: AutopilotTile[] }

export type AutopilotTarget = { districtId: string } | { boundaryId: string };

/** Autopilot: a district and its screening plan. */
export interface DistrictSummary { id: string; name: string; state: string; bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number } }
export interface AutopilotPlan {
  district: { id: string; name: string; state: string };
  outline: [number, number][][];
  totalTiles: number;
  forestTiles: number;
  areaSqKm: number;
  minForest: number;
  landcover: string;
  estMinutes: number;
  tileKm: number;
  maxTiles: number;
}

/** Ranger phones listening right now, and the URLs a phone should open. */
export interface FieldStatus { fieldClients: number; urls: string[]; severities: string[] }
export interface DispatchRequest {
  aoi_id?: string;
  coords?: string;
  name?: string;
  severity?: string;
  note?: string;
  by?: string;
}
export interface AlertLanguages {
  available: { code: string; name: string }[];
  /** Enabled channel → its language code. */
  channels: Record<string, string>;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init?.headers ?? {}), ...authHeader(), ...citizenHeader() } });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const api = {
  monitor: (coords: string | { lat: number; lng: number }, name?: string) =>
    request<{ status: string; aoi_id: string }>('/api/monitor', json({ coords, name, userId: 'demo_user' })),
  /** Raw response (status + body) so the poller can interpret 404s and network errors itself. */
  historyRaw: async (aoiId: string): Promise<{ status: number; data: any } | { networkError: string }> => {
    try {
      const res = await fetch(`/api/history/${aoiId}`);
      return { status: res.status, data: await res.json().catch(() => null) };
    } catch (err) {
      return { networkError: (err as Error).message };
    }
  },
  history: (aoiId: string) => request<AreaRecord>(`/api/history/${aoiId}`),
  watches: () => request<WatchEntry[]>('/api/watches'),
  removeWatch: (aoiId: string) => request<{ removed: boolean }>(`/api/watches/${aoiId}`, { method: 'DELETE' }),
  rescan: (aoiId: string) => request<{ status: string; aoi_id: string }>(`/api/watches/${aoiId}/rescan`, { method: 'POST' }),
  scanHistory: (aoiId: string) => request<ScanSummary[]>(`/api/watches/${aoiId}/history`),
  alerts: () => request<AlertEvent[]>('/api/alerts'),
  alertLanguages: () => request<AlertLanguages>('/api/alerts/languages'),
  testAlert: (lang?: string) => request<{ lang: string; deliveries: Delivery[] }>('/api/alerts/test', json({ lang })),
  fieldStatus: () => request<FieldStatus>('/api/field/status'),
  dispatch: (body: DispatchRequest) => request<{ alert: AlertEvent; fieldClients: number }>('/api/alerts/dispatch', json(body)),
  dashboard: () => request<DashboardSummary>('/api/dashboard'),
  health: () => request<Health>('/api/health'),
  reports: () => request<CitizenReport[]>('/api/reports'),
  submitReport: (form: FormData) => request<CitizenReport>('/api/reports', { method: 'POST', body: form }),

  createRegion: (name: string, bounds: RegionBounds) =>
    request<{ region: Region; progress: RegionProgress }>('/api/regions', json({ name, bounds, userId: 'demo_user' })),
  regions: () => request<{ region: Region; progress: RegionProgress }[]>('/api/regions'),
  region: (id: string) => request<{ region: Region; tiles: RegionTile[]; progress: RegionProgress }>(`/api/regions/${id}`),
  regionTileImages: (id: string, index: number) => request<RegionTileImages>(`/api/regions/${id}/tiles/${index}/images`),
  deleteRegion: (id: string) => request<{ removed: boolean }>(`/api/regions/${id}`, { method: 'DELETE' }),

  boundaries: () => request<Boundary[]>('/api/boundaries'),
  uploadBoundary: (body: { kind: BoundaryKind; name?: string; note?: string; text?: string; geojson?: unknown }) =>
    request<Boundary[]>('/api/boundaries', json(body)),
  deleteBoundary: (id: string) => request<{ removed: boolean }>(`/api/boundaries/${id}`, { method: 'DELETE' }),

  stats: () => request<LiveStats>('/api/stats'),
  hotspots: () => request<HotspotFeed>('/api/hotspots'),
  series: (days = 60) => request<DashboardSeries>(`/api/dashboard/series?days=${days}`),
  system: () => request<SystemInfo>('/api/system'),
  accuracy: () => request<AccuracySummary>('/api/accuracy'),
  verifyAlert: (id: string, verdict: Verification['verdict'], note?: string, by?: string) =>
    request<Verification>(`/api/alerts/${id}/verify`, json({ verdict, note, by })),
  verifyReport: (id: string, verdict: Verification['verdict'], note?: string, by?: string) =>
    request<Verification>(`/api/reports/${id}/verify`, json({ verdict, note, by })),
  login: (pin: string) => request<{ role: string; token: string; expiresAt: string; open?: boolean }>('/api/auth/login', json({ pin })),
  me: () => request<{ role: 'officer' | 'citizen'; open: boolean }>('/api/auth/me'),

  citizenRegister: (name: string, login: string, password: string) => request<CitizenSession>('/api/citizen/register', json({ name, login, password })),
  citizenLogin: (login: string, password: string) => request<CitizenSession>('/api/citizen/login', json({ login, password })),
  citizenMe: () => request<CitizenProfile>('/api/citizen/me'),

  issueEvidence: (kind: 'area' | 'report', id: string) => request<EvidenceRecord>('/api/evidence', json({ kind, id })),
  checkEvidence: (ref: string) => request<EvidenceCheck>(`/api/evidence/${encodeURIComponent(ref)}`),

  ranger: () => request<RangerSummary>('/api/ranger'),

  districtStates: () => request<{ name: string; districts: number }[]>('/api/districts/states'),
  districts: (state: string) => request<DistrictSummary[]>(`/api/districts?state=${encodeURIComponent(state)}`),
  /** Target: a bundled district ({districtId}) or an uploaded monitoring area ({boundaryId}). */
  autopilotPlan: (target: AutopilotTarget) => request<AutopilotPlan>('/api/autopilot/plan', json(target)),
  autopilotStart: (target: AutopilotTarget, keepWatching = true) => request<{ region: Region; progress: RegionProgress }>('/api/autopilot', json({ ...target, keepWatching })),
  autopilotSetWatching: (id: string, keepWatching: boolean) =>
    request<{ keepWatching: boolean; checkEveryMinutes: number }>(`/api/autopilot/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keepWatching }) }),
  autopilotCheckNow: (id: string) => request<{ regionId: string; images: number; tilesQueued: number; lastSeen?: string }>(`/api/autopilot/${encodeURIComponent(id)}/check`, json({})),
  autopilotRuns: () => request<{ region: Region; progress: RegionProgress; fullScans: number }[]>('/api/autopilot'),
  autopilotStatus: (id: string) => request<AutopilotStatus>(`/api/autopilot/${encodeURIComponent(id)}`),
  ackAlert: (id: string, by?: string) => request<AlertAck>(`/api/alerts/${id}/ack`, json({ by })),

  // Night watch: the poaching risk map (officers only)
  riskmap: () => request<RiskSummary>('/api/riskmap'),
  protectedAt: (lat: number, lng: number) => request<{ areas: ProtectedAreaChoice[] }>(`/api/riskmap/protected?lat=${lat}&lng=${lng}`),
  addForestBox: (bounds: { south: number; west: number; north: number; east: number }, name?: string, by?: string) =>
    request<{ forest: RiskForest }>('/api/riskmap/forests', json({ bounds, name, by })),
  addForestPark: (area: { id: string; lat: number; lng: number }, name?: string, by?: string) =>
    request<{ forest: RiskForest }>('/api/riskmap/forests', json({ protectedArea: area, name, by })),
  /** The saved demo park (created once; a second call returns the saved one). */
  demoPark: () => request<{ forest: RiskForest; existing?: boolean }>('/api/riskmap/demo', json({})),
  remapForest: (id: string) => request<{ queued: number }>(`/api/riskmap/forests/${encodeURIComponent(id)}/remap`, json({})),
  removeForest: (id: string, by?: string) =>
    request<{ removed: string }>(`/api/riskmap/forests/${encodeURIComponent(id)}${by ? `?by=${encodeURIComponent(by)}` : ''}`, { method: 'DELETE' }),
  /** A part's heat map (PNG) as a blob URL for the map; revoke it when done. */
  riskHeatmap: async (partId: string) => URL.createObjectURL((await officerFile(`/api/riskmap/parts/${encodeURIComponent(partId)}/heatmap.png`, 'heatmap.png')).blob),
  spotsCsv: (forestId: string) => officerFile(`/api/riskmap/forests/${encodeURIComponent(forestId)}/spots.csv`, 'night-watch-spots.csv'),
};

/** Addresses a phone can reach this server on (PUBLIC_URL first, then Wi-Fi). */
export const fieldUrls = () => api.fieldStatus().then((s) => s.urls);
