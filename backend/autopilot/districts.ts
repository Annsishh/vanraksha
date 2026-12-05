import { existsSync, readdirSync, readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { ringsBBox, type Ring } from '../legal/boundaries';
import type { BBox } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// District boundaries for Autopilot, bundled for the demo states by
// scripts/build_districts.ts from geoBoundaries (IND ADM2, ODbL 1.0, source:
// LGD via Pathways Data) with states from IND ADM1 (DataMeet, CC BY 2.5 IN).
// Boundaries are indicative only — they are for choosing what to monitor,
// not for legal purposes.
// ---------------------------------------------------------------------------

export interface DistrictSummary { id: string; name: string; state: string; bbox: BBox; }
export interface District extends DistrictSummary { rings: Ring[]; shapeID?: string; }
export interface StateFile {
  state: string;
  source: { name: string; license: string; url: string; note: string };
  districts: District[];
}

export const DISTRICTS_DIR = fileURLToPath(new URL('../data/districts/', import.meta.url));

// ── geometry helpers (also used by the build script) ─────────────────────────

/** Even-odd point-in-polygon over all rings (outer rings and holes). */
export function pointInRings(lng: number, lat: number, rings: Ring[]): boolean {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

const signedArea = (ring: Ring) => {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return a / 2;
};

/** Area centroid of a ring (vertex mean when the ring has no area). */
export function ringCentroid(ring: Ring): [number, number] {
  const a = signedArea(ring);
  if (Math.abs(a) < 1e-12) {
    const n = ring.length || 1;
    return [ring.reduce((s, p) => s + p[0], 0) / n, ring.reduce((s, p) => s + p[1], 0) / n];
  }
  let cx = 0, cy = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const f = ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    cx += (ring[j][0] + ring[i][0]) * f;
    cy += (ring[j][1] + ring[i][1]) * f;
  }
  return [cx / (6 * a), cy / (6 * a)];
}

/** Rings of a GeoJSON Polygon / MultiPolygon geometry ([lng, lat] only). */
export function featureRings(geometry: any): Ring[] {
  const polys: any[] = geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
  return polys.flatMap((poly) => (Array.isArray(poly) ? poly : []))
    .filter((r: any) => Array.isArray(r) && r.length >= 4)
    .map((r: any[]) => r.map((p) => [Number(p[0]), Number(p[1])] as [number, number]));
}

/** Coordinates rounded to `digits` decimals (~1 m at 5), with repeated points removed. */
export function roundRings(rings: Ring[], digits = 5): Ring[] {
  const f = 10 ** digits;
  return rings.map((ring) => {
    const out: Ring = [];
    for (const [x, y] of ring) {
      const p: [number, number] = [Math.round(x * f) / f, Math.round(y * f) / f];
      const last = out[out.length - 1];
      if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
    }
    return out;
  }).filter((r) => r.length >= 4);
}

export const slugify = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * The state containing a district: the one around the centroid of its largest
 * ring, else the one holding most of its vertices (for odd shapes whose
 * centroid falls outside), else null.
 */
export function assignState(rings: Ring[], states: { name: string; rings: Ring[] }[]): string | null {
  if (!rings.length) return null;
  const largest = [...rings].sort((a, b) => Math.abs(signedArea(b)) - Math.abs(signedArea(a)))[0];
  const [cx, cy] = ringCentroid(largest);
  const direct = states.find((s) => pointInRings(cx, cy, s.rings));
  if (direct) return direct.name;
  const step = Math.max(1, Math.floor(largest.length / 50));
  const votes = new Map<string, number>();
  for (let i = 0; i < largest.length; i += step) {
    const s = states.find((st) => pointInRings(largest[i][0], largest[i][1], st.rings));
    if (s) votes.set(s.name, (votes.get(s.name) ?? 0) + 1);
  }
  return [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function makeDistrict(name: string, state: string, rings: Ring[], shapeID?: string): District {
  return { id: `${slugify(state)}-${slugify(name)}`, name, state, bbox: ringsBBox(rings), rings, ...(shapeID ? { shapeID } : {}) };
}

// ── bundled data ─────────────────────────────────────────────────────────────

let cache: StateFile[] | null = null;
function load(): StateFile[] {
  if (cache) return cache;
  if (!existsSync(DISTRICTS_DIR)) return (cache = []);
  cache = readdirSync(DISTRICTS_DIR).filter((f) => f.endsWith('.json')).sort()
    .map((f) => JSON.parse(readFileSync(`${DISTRICTS_DIR}${f}`, 'utf8')) as StateFile);
  return cache;
}

const summary = (d: District): DistrictSummary => ({ id: d.id, name: d.name, state: d.state, bbox: d.bbox });

export const listStates = () => load().map((s) => ({ name: s.state, districts: s.districts.length, source: s.source }));
export const listDistricts = (state: string): DistrictSummary[] =>
  (load().find((s) => s.state.toLowerCase() === state.trim().toLowerCase())?.districts ?? []).map(summary).sort((a, b) => a.name.localeCompare(b.name));
export const getDistrict = (id: string): District | null => {
  for (const s of load()) { const d = s.districts.find((x) => x.id === id); if (d) return d; }
  return null;
};
export const searchDistricts = (state: string, q: string) => {
  const needle = q.trim().toLowerCase();
  return listDistricts(state).filter((d) => !needle || d.name.toLowerCase().includes(needle));
};
