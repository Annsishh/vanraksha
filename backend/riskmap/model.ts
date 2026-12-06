import type { AccessKind } from './rules';

// ---------------------------------------------------------------------------
// Night watch, the poaching risk map: shared types and small helpers.
// Dependency-free (the dashboard and the phone import it).
//
// A forest (a national park or sanctuary an officer clicked, or a box they
// drew) is split into parts of up to 10 × 10 km. Each part is mapped once a
// month from free satellite layers into 30 m cells; every evening the top 1 %
// of each forest's cells is grouped into spots and sent to the patrol chat.
// ---------------------------------------------------------------------------

export interface LatLng { lat: number; lng: number }
export interface Box { minLng: number; minLat: number; maxLng: number; maxLat: number }
export type Ring = [number, number][];

/** ok = posting to the VanRakshak group; no_bot = the Telegram bot isn't set up. */
export type RiskTelegramSetup = 'ok' | 'no_bot';

/** One part of a forest: a fixed piece of the forest's 30 m grid. */
export interface RiskPartPlan {
  id: string;
  /** Exact cell edges (the scored box). */
  bbox: Box;
  /** Cells across / down. */
  width: number;
  height: number;
}

export interface RiskForest {
  id: string;
  name: string;
  kind: 'box' | 'protected_area';
  bbox: Box;
  /** Protected-area outline [lng, lat] (WDPA, generalised to ~30 m); cells outside it aren't scored. */
  rings?: Ring[];
  /** e.g. "National Park · Designated" */
  detail?: string;
  wdpaId?: string;
  /** Degrees per cell, shared by all parts. */
  cellDegLng: number;
  cellDegLat: number;
  parts: RiskPartPlan[];
  createdAt: string;
  createdBy?: string;
  removedAt?: string;
  removedBy?: string;
  /** The saved demo park: never re-mapped by itself, never sent to Telegram, no alerts. */
  demo?: boolean;
  /** Show only this many spots. */
  spotLimit?: number;
  /** Show one real spot per points level instead (100, 80, 70, 60, 50…), this many levels. */
  spotLevels?: number;
}

/** The ready-made park: 10 × 10 km around Bandipur, Bandipur National Park (Karnataka); five spots from high to lower risk. */
export const DEMO_PARK = {
  name: 'Bandipur National Park (Karnataka)', detail: 'National Park · 10 × 10 km around Bandipur',
  centre: { lat: 11.666, lng: 76.634 }, sizeKm: 10, levels: 5,
};

export type PartStatus = 'queued' | 'mapping' | 'ready' | 'failed';

export interface PartSources {
  dem: string | null;
  /** The Sentinel-2 scene used for canopy and open water; null = none found. */
  sentinel2: { sceneId: string; date: string; clearShare: number } | null;
  worldcover: string | null;
  /** OpenStreetMap roads and villages; ok=false = Overpass was down, access used WorldCover only. */
  osm: { ok: boolean; roads: number; villages: number; error?: string } | null;
  notes: string[];
}

export interface PartStats {
  scored: number;
  /** Cells with 80+ points. */
  target: number;
  /** Share of scored cells Sentinel-2 saw clearly. */
  clearShare: number;
  seconds: number;
}

/** What happened to a part (status, when, from which data). Kept apart from the plan so jobs never overwrite each other. */
export interface RiskPartState {
  id: string;
  forestId: string;
  status: PartStatus;
  queuedAt?: string;
  startedAt?: string;
  mappedAt?: string;
  failedAt?: string;
  error?: string;
  /** Failed attempts in a row (backoff). */
  failures?: number;
  sources?: PartSources;
  stats?: PartStats;
  /** Last Sentinel-1 check. */
  radar?: { checkedAt: string; latestScene?: string; latestDate?: string; referenceDate?: string; changes?: number; error?: string };
}

/** A spot of touching top-1 % cells: one coordinate (its best cell) to send a patrol to. */
export interface RiskSpot {
  id: string;
  rank: number;
  forestId: string;
  partId: string;
  lat: number;
  lng: number;
  points: number;
  /** 80+ points (the blueprint's target line). */
  target: boolean;
  cells: number;
  areaHa: number;
  lowGround: 'valley' | 'pocket' | null;
  waterM: number | null;
  waterSource: 'ndwi' | 'terrain' | null;
  canopyPct: number | null;
  tree: boolean;
  accessM: number | null;
  accessKind: AccessKind | null;
  reasons: string[];
  /** Night-fire / radar triggers within 500 m. */
  triggerIds: string[];
}

export interface RiskRanking {
  forestId: string;
  at: string;
  /** Cells scored (natural land inside the outline, with elevation data). */
  scored: number;
  /** Cells in the top share (1 %). */
  top: number;
  /** Lowest points that made the top share. */
  cutoff: number;
  /** Cells with 80+ points in the whole forest. */
  target: number;
  partsReady: number;
  partsTotal: number;
  spots: RiskSpot[];
}

export type TriggerKind = 'night_fire' | 'radar_drop';

export interface TriggerNotice {
  state: 'off' | 'sending' | 'sent' | 'failed';
  at: string;
  attempts: number;
  error?: string;
  text?: string;
}

export interface RiskTrigger {
  id: string;
  /** Dedup key: one trigger per fire event / radar change. */
  key: string;
  kind: TriggerKind;
  forestId: string;
  forestName: string;
  partId?: string;
  coords: LatLng;
  /** When the satellite saw it. */
  at: string;
  /** When Sentinel found it. */
  foundAt: string;
  /** The nearest top-1 % cell. */
  nearest: { lat: number; lng: number; distanceM: number; points: number };
  fire?: { satellites: string[]; detections: number; confidence: string; frpMw: number | null };
  radar?: { dropDb: number; cells: number; areaHa: number; latestDate: string; referenceDate: string; orbit: string };
  notice?: TriggerNotice;
}

export interface RiskSettings {
  briefTime: string;
  tzOffsetMin: number;
  topShare: number;
  refreshDays: number;
  maxParts: number;
  maxForests: number;
  telegramSetup: RiskTelegramSetup;
}

export interface BriefResult { date: string; forestId: string; state: 'sent' | 'failed'; at: string; spots: number; error?: string }

/** The last NASA FIRMS night-heat check of a forest. */
export interface FirmsCheck { at: string; detections: number; night: number; alerts: number; error?: string }

export interface RiskForestView {
  forest: RiskForest;
  parts: (RiskPartPlan & { state: RiskPartState | null })[];
  ranking: RiskRanking | null;
  brief: BriefResult | null;
  /** Last night-heat check (null = not checked yet, or no FIRMS key). */
  firms?: FirmsCheck | null;
}

export interface RiskSummary {
  at: string;
  settings: RiskSettings;
  forests: RiskForestView[];
  triggers: RiskTrigger[];
  /** Local date of tonight's list. */
  date: string;
}

/** True for a real summary (an older server answers unknown routes with the web page). */
export function isRiskSummary(v: unknown): v is RiskSummary {
  const s = v as RiskSummary;
  return !!s && typeof s === 'object' && typeof s.at === 'string' && Array.isArray(s.forests) && Array.isArray(s.triggers) && !!s.settings;
}

// ── time and links ─────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const shifted = (iso: string, tzOffsetMin: number) => new Date(Date.parse(iso) + tzOffsetMin * 60e3);

/** "02:14" in the forest's time zone. */
export const localClock = (iso: string, tzOffsetMin: number) => shifted(iso, tzOffsetMin).toISOString().slice(11, 16);

/** "6 Dec" in the forest's time zone. */
export function localDay(iso: string, tzOffsetMin: number): string {
  const d = shifted(iso, tzOffsetMin);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

/** "2026-12-06" in the forest's time zone. */
export const localDate = (now: Date, tzOffsetMin: number) => new Date(now.getTime() + tzOffsetMin * 60e3).toISOString().slice(0, 10);

/** "IST" in India, otherwise "UTC+05:45". */
export function zoneName(tzOffsetMin: number): string {
  if (tzOffsetMin === 330) return 'IST';
  const a = Math.abs(tzOffsetMin);
  return `UTC${tzOffsetMin < 0 ? '-' : '+'}${String(Math.floor(a / 60)).padStart(2, '0')}:${String(a % 60).padStart(2, '0')}`;
}

/** Google Maps on the satellite layer. */
export const mapLink = (c: LatLng) => `https://www.google.com/maps?q=${c.lat.toFixed(5)},${c.lng.toFixed(5)}&t=k`;

export const coordText = (c: LatLng) => `${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}`;

/** Metres between two points (haversine). */
export function metresBetween(a: LatLng, b: LatLng): number {
  const R = 6371e3, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

export const TRIGGER_LABEL: Record<TriggerKind, string> = { night_fire: 'Night heat', radar_drop: 'Radar change' };

// ── Telegram setup wording (dashboard, phone and server log) ───────────────

export const SETUP_TEXT: Record<RiskTelegramSetup, string> = {
  ok: 'Tonight\'s list and the night-fire / radar alerts go to the VanRakshak Telegram group.',
  no_bot: 'Telegram is off: set up the Telegram bot (TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID). Tonight\'s list stays on the dashboard and phones.',
};

/** Days between re-maps (canopy and water change with the seasons; terrain doesn't). */
export const DEFAULT_REFRESH_DAYS = 30;
