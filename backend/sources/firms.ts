import axios from 'axios';
import type { Coords, HttpClient } from '../data_fetcher/sentinel_fetcher';
import { TtlCache, coordKey } from './cache';

// ---------------------------------------------------------------------------
// NASA FIRMS active-fire detections (VIIRS 375 m, near-real-time, ~3 h latency).
// Needs a free MAP_KEY (firms.modaps.eosdis.nasa.gov/api/map_key). Without one
// the feature reports itself as disabled instead of failing the scan.
// ---------------------------------------------------------------------------

export const FIRMS_BASE = 'https://firms.modaps.eosdis.nasa.gov/api/area/csv';
export const FIRMS_SOURCE = 'VIIRS_SNPP_NRT';
const PLACEHOLDER = 'your_firms_map_key_here';

export interface FireHotspot {
  lat: number;
  lng: number;
  date: string;        // YYYY-MM-DD
  time: string;        // HHMM UTC
  confidence: string;  // VIIRS: l / n / h
  frp: number | null;  // fire radiative power, MW
  distanceKm: number;
  /** "D" day / "N" night pass (VIIRS). */
  daynight?: string;
  /** e.g. "N" (Suomi NPP), "N20" (NOAA-20), "N21" (NOAA-21). */
  satellite?: string;
}

export interface FireResult {
  enabled: boolean;
  days: number;
  radiusKm: number;
  hotspots: FireHotspot[];
  source: string;
  note?: string;
}

export function getFirmsKey(env: NodeJS.ProcessEnv = process.env): string | null {
  const key = env.FIRMS_MAP_KEY?.trim();
  return key && key !== PLACEHOLDER ? key : null;
}

export function haversineKm(a: Coords, b: Coords): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** Parses FIRMS area CSV into hotspots within `radiusKm` of the centre, nearest first. */
export function parseFirmsCsv(csv: string, centre: Coords, radiusKm: number): FireHotspot[] {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length === 1 && lines[0] === '') return [];
  const header = lines[0].split(',').map((h) => h.trim());
  const col = (name: string) => header.indexOf(name);
  const iLat = col('latitude'), iLng = col('longitude'), iDate = col('acq_date'),
    iTime = col('acq_time'), iConf = col('confidence'), iFrp = col('frp'),
    iDn = col('daynight'), iSat = col('satellite');
  if (iLat < 0 || iLng < 0) {
    // FIRMS returns a plain-text error (e.g. "Invalid MAP_KEY.") with HTTP 200
    throw new Error(`FIRMS: ${lines[0].slice(0, 120)}`);
  }
  const out: FireHotspot[] = [];
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const lat = Number(f[iLat]), lng = Number(f[iLng]);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const distanceKm = haversineKm(centre, { lat, lng });
    if (distanceKm > radiusKm) continue;
    out.push({
      lat, lng, distanceKm,
      date: f[iDate] ?? '', time: f[iTime] ?? '',
      confidence: f[iConf] ?? '',
      frp: iFrp >= 0 && f[iFrp] !== '' ? Number(f[iFrp]) : null,
      ...(iDn >= 0 && f[iDn] ? { daynight: f[iDn].trim() } : {}),
      ...(iSat >= 0 && f[iSat] ? { satellite: f[iSat].trim() } : {}),
    });
  }
  return out.sort((a, b) => a.distanceKm - b.distanceKm);
}

export const firmsCache = new TtlCache<FireResult>(60 * 60 * 1000);

export async function getFireHotspots(
  coords: Coords,
  opts: { days?: number; radiusKm?: number; apiKey?: string | null } = {},
  http: HttpClient = axios
): Promise<FireResult> {
  const days = Math.min(Math.max(opts.days ?? 7, 1), 10);
  const radiusKm = opts.radiusKm ?? 10;
  const source = `NASA FIRMS ${FIRMS_SOURCE}`;
  const key = opts.apiKey === undefined ? getFirmsKey() : opts.apiKey;
  if (!key) {
    return { enabled: false, days, radiusKm, hotspots: [], source, note: 'Set FIRMS_MAP_KEY to enable live fire alerts' };
  }
  return firmsCache.getOrLoad(`${coordKey(coords.lat, coords.lng)}:${days}:${radiusKm}`, async () => {
    const dLat = radiusKm / 111;
    const dLng = radiusKm / (111.32 * Math.cos((coords.lat * Math.PI) / 180));
    const area = [coords.lng - dLng, coords.lat - dLat, coords.lng + dLng, coords.lat + dLat].map((v) => v.toFixed(4)).join(',');
    const res = await http.get(`${FIRMS_BASE}/${key}/${FIRMS_SOURCE}/${area}/${days}`, { timeout: 30000, responseType: 'text' });
    return { enabled: true, days, radiusKm, hotspots: parseFirmsCsv(String(res.data), coords, radiusKm), source };
  });
}

/** The three VIIRS satellites: each crosses India at night around 01:30 local time, about 50 min apart. */
export const VIIRS_SOURCES = ['VIIRS_SNPP_NRT', 'VIIRS_NOAA20_NRT', 'VIIRS_NOAA21_NRT'] as const;

/**
 * Every VIIRS detection inside a box over the last `days` (1–10), from all
 * three satellites. Same CSV as getFireHotspots; `distanceKm` is from the
 * box's centre. A satellite whose feed fails is skipped (logged), so one
 * outage doesn't hide the other two.
 */
export async function getFireDetectionsInBox(
  box: { minLng: number; minLat: number; maxLng: number; maxLat: number },
  opts: { days?: number; apiKey?: string | null; sources?: readonly string[] } = {},
  http: HttpClient = axios,
): Promise<{ enabled: boolean; hotspots: FireHotspot[]; errors: string[] }> {
  const key = opts.apiKey === undefined ? getFirmsKey() : opts.apiKey;
  if (!key) return { enabled: false, hotspots: [], errors: [] };
  const days = Math.min(Math.max(opts.days ?? 2, 1), 10);
  const centre = { lat: (box.minLat + box.maxLat) / 2, lng: (box.minLng + box.maxLng) / 2 };
  const area = [box.minLng, box.minLat, box.maxLng, box.maxLat].map((v) => v.toFixed(4)).join(',');
  const errors: string[] = [];
  const lists = await Promise.all((opts.sources ?? VIIRS_SOURCES).map(async (source) => {
    try {
      const res = await http.get(`${FIRMS_BASE}/${key}/${source}/${area}/${days}`, { timeout: 30000, responseType: 'text' });
      return parseFirmsCsv(String(res.data), centre, Number.POSITIVE_INFINITY)
        .filter((h) => h.lat >= box.minLat && h.lat <= box.maxLat && h.lng >= box.minLng && h.lng <= box.maxLng);
    } catch (err) {
      const said = (err as any)?.response?.data;
      errors.push(`${source}: ${typeof said === 'string' && said.trim() ? said.trim().slice(0, 120) : (err as Error).message.slice(0, 120)}`);
      return [];
    }
  }));
  return { enabled: true, hotspots: lists.flat(), errors };
}
