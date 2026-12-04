import axios from 'axios';
import type { Coords, HttpClient } from '../data_fetcher/sentinel_fetcher';
import type { CoverKind } from './landcover';

// ---------------------------------------------------------------------------
// Live hotspots: today's fire detections over India, clustered and checked
// against land cover so forest fires are separated from crop-residue burning
// (in Oct–Dec most Indian detections are stubble fires in Punjab/Haryana).
// Source: NASA FIRMS public 24 h VIIRS (NOAA-20) feed for South Asia — no key.
// These replace the old hard-coded demo locations in the app.
// ---------------------------------------------------------------------------

export const FIRMS_FEEDS = [
  'https://firms.modaps.eosdis.nasa.gov/data/active_fire/noaa-20-viirs-c2/csv/J1_VIIRS_C2_South_Asia_24h.csv',
  'https://firms.modaps.eosdis.nasa.gov/data/active_fire/suomi-npp-viirs-c2/csv/SUOMI_VIIRS_C2_South_Asia_24h.csv',
];

/** Coarse India extent; clusters are then confirmed by an Indian state lookup. */
export const INDIA_BOUNDS = { minLat: 6.5, maxLat: 35.7, minLng: 68.0, maxLng: 97.5 };
/** Cluster cell size in degrees (~5.5 km). */
export const CELL_DEG = 0.05;

export interface FireDetection { lat: number; lng: number; frp: number; confidence: string; date: string; time: string; }

export interface Hotspot {
  id: string;
  lat: number;
  lng: number;
  detections: number;
  /** Total fire radiative power (MW) — a proxy for intensity. */
  frpMw: number;
  latest: string;
  cover: { label: string; kind: CoverKind } | null;
  state: string | null;
  /** Fire in forest/natural vegetation (worth scanning) vs cropland burning. */
  forest: boolean;
}

export interface HotspotFeed {
  source: string;
  fetchedAt: string;
  totalDetections: number;
  indiaDetections: number;
  hotspots: Hotspot[];
  /** Clusters on cropland (stubble/residue burning). */
  farmFireClusters: number;
}

/** Parses the FIRMS CSV (pure, exported for tests). */
export function parseFirmsCsv(csv: string): FireDetection[] {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return [];
  const head = lines[0].split(',');
  const col = (n: string) => head.indexOf(n);
  const [iLat, iLng, iFrp, iConf, iDate, iTime] = ['latitude', 'longitude', 'frp', 'confidence', 'acq_date', 'acq_time'].map(col);
  return lines.slice(1).map((l) => l.split(',')).map((c) => ({
    lat: Number(c[iLat]), lng: Number(c[iLng]), frp: Number(c[iFrp]) || 0,
    confidence: c[iConf] ?? '', date: c[iDate] ?? '', time: (c[iTime] ?? '').padStart(4, '0'),
  })).filter((d) => Number.isFinite(d.lat) && Number.isFinite(d.lng));
}

export const inIndiaBounds = (d: { lat: number; lng: number }) =>
  d.lat >= INDIA_BOUNDS.minLat && d.lat <= INDIA_BOUNDS.maxLat && d.lng >= INDIA_BOUNDS.minLng && d.lng <= INDIA_BOUNDS.maxLng;

/** Groups detections into ~5 km cells, strongest first (pure). */
export function clusterFires(fires: FireDetection[], cellDeg = CELL_DEG) {
  const cells = new Map<string, FireDetection[]>();
  for (const f of fires) {
    if (f.confidence === 'l') continue; // VIIRS low-confidence: often glint or industrial heat
    const key = `${Math.floor(f.lat / cellDeg)}:${Math.floor(f.lng / cellDeg)}`;
    (cells.get(key) ?? cells.set(key, []).get(key)!).push(f);
  }
  return [...cells.entries()].map(([key, list]) => ({
    id: `hs_${key.replace(':', '_').replace(/-/g, 'm')}`,
    lat: list.reduce((a, f) => a + f.lat, 0) / list.length,
    lng: list.reduce((a, f) => a + f.lng, 0) / list.length,
    detections: list.length,
    frpMw: Math.round(list.reduce((a, f) => a + f.frp, 0) * 10) / 10,
    latest: list.map((f) => `${f.date} ${f.time.slice(0, 2)}:${f.time.slice(2)} UTC`).sort().at(-1)!,
  })).sort((a, b) => b.frpMw - a.frpMw || b.detections - a.detections);
}

export async function getHotspots(deps: {
  http?: HttpClient;
  coverAt: (c: Coords) => Promise<{ label: string; kind: CoverKind } | null>;
  stateAt: (c: Coords) => Promise<string | null>;
  limit?: number;
  candidates?: number;
  now?: () => Date;
}): Promise<HotspotFeed> {
  const http = deps.http ?? axios;
  let fires: FireDetection[] = [];
  let source = '';
  for (const url of FIRMS_FEEDS) {
    try {
      const res = await http.get(url, { timeout: 30000, responseType: 'text' });
      fires = parseFirmsCsv(String(res.data));
      source = url.includes('noaa-20') ? 'NASA FIRMS VIIRS NOAA-20, last 24 h' : 'NASA FIRMS VIIRS S-NPP, last 24 h';
      if (fires.length) break;
    } catch (err) {
      console.warn(`[Hotspots] ${url} failed: ${(err as Error).message}`);
    }
  }
  const india = fires.filter(inIndiaBounds);
  const clusters = clusterFires(india).slice(0, deps.candidates ?? 24);

  const checked = await Promise.all(clusters.map(async (c) => {
    const [cover, state] = await Promise.all([
      deps.coverAt({ lat: c.lat, lng: c.lng }).catch(() => null),
      deps.stateAt({ lat: c.lat, lng: c.lng }).catch(() => null),
    ]);
    const forest = !!cover && (cover.kind === 'forest' || cover.kind === 'natural');
    return { ...c, cover, state, forest };
  }));
  // Outside India (no Indian state) is dropped once the state lookup answered for anything
  const stateKnown = checked.some((h) => h.state);
  const inIndia = stateKnown ? checked.filter((h) => h.state) : checked;

  return {
    source,
    fetchedAt: (deps.now?.() ?? new Date()).toISOString(),
    totalDetections: fires.length,
    indiaDetections: india.length,
    hotspots: [...inIndia.filter((h) => h.forest), ...inIndia.filter((h) => !h.forest)].slice(0, deps.limit ?? 12),
    farmFireClusters: inIndia.filter((h) => h.cover?.kind === 'agri_urban').length,
  };
}
