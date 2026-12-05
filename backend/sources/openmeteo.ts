import axios from 'axios';
import type { Coords, HttpClient } from '../data_fetcher/sentinel_fetcher';
import { TtlCache, coordKey } from './cache';

// ---------------------------------------------------------------------------
// Open-Meteo (free, no key): elevation (Copernicus DEM 90 m) and rainfall.
// Feeds the indicative flood/landslide risk score.
// ---------------------------------------------------------------------------

export const ELEVATION_URL = 'https://api.open-meteo.com/v1/elevation';
export const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

export interface TerrainResult {
  centreElevationM: number;
  meanSlopeDeg: number;
  maxSlopeDeg: number;
}

export interface RainResult { past7dMm: number; next3dMm: number; }

/** Elevations for many points (Open-Meteo accepts up to 100 per call). */
export async function getElevations(points: Coords[], http: HttpClient = axios): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < points.length; i += 100) {
    const chunk = points.slice(i, i + 100);
    const params = new URLSearchParams({
      latitude: chunk.map((p) => p.lat.toFixed(5)).join(','),
      longitude: chunk.map((p) => p.lng.toFixed(5)).join(','),
    });
    const res = await http.get(`${ELEVATION_URL}?${params}`, { timeout: 20000 });
    const elev: number[] = res.data?.elevation ?? [];
    if (elev.length !== chunk.length) throw new Error('Open-Meteo elevation: unexpected response');
    out.push(...elev);
  }
  return out;
}

/** n×n grid of points spanning `spanKm` centred on the coordinate (row-major, north first). */
export function grid({ lat, lng }: Coords, spanKm: number, n: number): Coords[] {
  const dLat = spanKm / 111 / (n - 1);
  const dLng = spanKm / (111.32 * Math.cos((lat * Math.PI) / 180)) / (n - 1);
  const pts: Coords[] = [];
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      pts.push({ lat: lat + (spanKm / 111) / 2 - r * dLat, lng: lng - (spanKm / (111.32 * Math.cos((lat * Math.PI) / 180))) / 2 + c * dLng });
    }
  }
  return pts;
}

/** Slope in degrees at each interior cell of an elevation grid (central differences). */
export function slopesFromGrid(elev: number[], n: number, cellM: number): number[] {
  const at = (r: number, c: number) => elev[r * n + c];
  const out: number[] = [];
  for (let r = 1; r < n - 1; r++) {
    for (let c = 1; c < n - 1; c++) {
      const dzdx = (at(r, c + 1) - at(r, c - 1)) / (2 * cellM);
      const dzdy = (at(r + 1, c) - at(r - 1, c)) / (2 * cellM);
      out.push((Math.atan(Math.hypot(dzdx, dzdy)) * 180) / Math.PI);
    }
  }
  return out;
}

const terrainCache = new TtlCache<TerrainResult>(7 * 24 * 60 * 60 * 1000);

export async function getTerrain(coords: Coords, spanKm = 1.5, http: HttpClient = axios): Promise<TerrainResult> {
  return terrainCache.getOrLoad(coordKey(coords.lat, coords.lng), async () => {
    const n = 7;
    const elev = await getElevations(grid(coords, spanKm, n), http);
    const slopes = slopesFromGrid(elev, n, (spanKm * 1000) / (n - 1));
    return {
      centreElevationM: elev[Math.floor((n * n) / 2)],
      meanSlopeDeg: slopes.reduce((s, v) => s + v, 0) / slopes.length,
      maxSlopeDeg: Math.max(...slopes),
    };
  });
}

const rainCache = new TtlCache<RainResult>(3 * 60 * 60 * 1000);

export async function getRainfall(coords: Coords, http: HttpClient = axios): Promise<RainResult> {
  return rainCache.getOrLoad(coordKey(coords.lat, coords.lng, 2), async () => {
    const params = new URLSearchParams({
      latitude: String(coords.lat), longitude: String(coords.lng),
      daily: 'precipitation_sum', past_days: '7', forecast_days: '4', timezone: 'auto',
    });
    const res = await http.get(`${FORECAST_URL}?${params}`, { timeout: 20000 });
    const days: string[] = res.data?.daily?.time ?? [];
    const rain: (number | null)[] = res.data?.daily?.precipitation_sum ?? [];
    // past_days=7 → first 7 entries are history; next entry is today, then the forecast
    const sum = (xs: (number | null)[]) => xs.reduce<number>((s, v) => s + (v ?? 0), 0);
    if (days.length < 8) throw new Error('Open-Meteo forecast: unexpected response');
    return { past7dMm: sum(rain.slice(0, 7)), next3dMm: sum(rain.slice(8, 11)) };
  });
}

export { terrainCache, rainCache };
