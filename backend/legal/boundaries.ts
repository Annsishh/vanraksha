import type { BBox } from '../data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Legal boundaries: where clearing is allowed (mining leases, approved forest
// diversions) and where it is not (reserved forest, protected areas, no-go
// zones). Officers upload these as GeoJSON/KML or trace them on the map;
// protected areas also come automatically from WDPA.
// ---------------------------------------------------------------------------

export type BoundaryKind =
  | 'mining_lease'        // permitted: mineral concession / lease area
  | 'approved_diversion'  // permitted: forest land diverted under the Forest (Conservation) Act
  | 'reserved_forest'     // restricted: notified reserved / protected forest
  | 'protected_area'      // restricted: national park, sanctuary, tiger reserve…
  | 'no_go'               // restricted: any other zone where clearing is prohibited
  | 'context'             // shown only (e.g. proposed reserve, eco-sensitive buffer)
  | 'monitoring_area';    // a forest division or range for Autopilot — never part of the legal check

export const PERMITTED_KINDS: BoundaryKind[] = ['mining_lease', 'approved_diversion'];
export const RESTRICTED_KINDS: BoundaryKind[] = ['reserved_forest', 'protected_area', 'no_go'];
export const USER_KINDS: BoundaryKind[] = ['mining_lease', 'approved_diversion', 'reserved_forest', 'no_go', 'monitoring_area'];

export const KIND_LABEL: Record<BoundaryKind, string> = {
  mining_lease: 'Mining lease',
  approved_diversion: 'Approved forest diversion',
  reserved_forest: 'Reserved forest',
  protected_area: 'Protected area',
  no_go: 'No-go zone',
  context: 'Context boundary',
  monitoring_area: 'Monitoring area (division / range)',
};

/** One ring = closed list of [lng, lat]. Rings of a boundary are filled with the even-odd rule. */
export type Ring = [number, number][];

export interface Boundary {
  id: string;
  name: string;
  kind: BoundaryKind;
  source: 'user' | 'wdpa';
  rings: Ring[];
  bbox: BBox;
  note?: string;
  /** e.g. "Reserve Forest · Designated" for WDPA boundaries. */
  detail?: string;
  createdAt?: string;
}

export const MAX_FEATURES = 50;
export const MAX_POINTS_PER_BOUNDARY = 20000;

export function ringsBBox(rings: Ring[]): BBox {
  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
  for (const r of rings) for (const [lng, lat] of r) {
    if (lng < minLng) minLng = lng; if (lng > maxLng) maxLng = lng;
    if (lat < minLat) minLat = lat; if (lat > maxLat) maxLat = lat;
  }
  return { minLng, minLat, maxLng, maxLat };
}

export const bboxesOverlap = (a: BBox, b: BBox) =>
  a.minLng <= b.maxLng && a.maxLng >= b.minLng && a.minLat <= b.maxLat && a.maxLat >= b.minLat;

function cleanRing(raw: unknown): Ring | null {
  if (!Array.isArray(raw)) return null;
  const pts: Ring = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length < 2) return null;
    const lng = Number(p[0]), lat = Number(p[1]);
    if (!Number.isFinite(lng) || !Number.isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    pts.push([lng, lat]);
  }
  return pts.length >= 3 ? pts : null;
}

export interface ParsedShape { name: string | null; rings: Ring[]; }

/** Polygons from GeoJSON (Geometry, Feature or FeatureCollection; Polygon / MultiPolygon). */
export function parseGeoJson(input: unknown): ParsedShape[] {
  const obj = typeof input === 'string' ? JSON.parse(input) : input;
  const features: any[] = obj?.type === 'FeatureCollection' ? obj.features ?? []
    : obj?.type === 'Feature' ? [obj]
    : obj?.type ? [{ type: 'Feature', properties: {}, geometry: obj }] : [];
  const out: ParsedShape[] = [];
  for (const f of features) {
    const g = f?.geometry;
    const polys: unknown[] = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates ?? [] : [];
    const rings = polys.flatMap((poly) => (Array.isArray(poly) ? poly.map(cleanRing) : [])).filter((r): r is Ring => !!r);
    if (rings.length) out.push({ name: f.properties?.name ?? f.properties?.Name ?? f.properties?.NAME ?? null, rings });
  }
  return out;
}

/** Polygons from KML (<Placemark><name>…<Polygon>…<coordinates>lng,lat[,alt] …). */
export function parseKml(text: string): ParsedShape[] {
  const out: ParsedShape[] = [];
  const placemarks = text.match(/<Placemark[\s\S]*?<\/Placemark>/gi) ?? [];
  for (const pm of placemarks) {
    const name = pm.match(/<name>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/name>/i)?.[1]?.trim() ?? null;
    const rings = (pm.match(/<coordinates>[\s\S]*?<\/coordinates>/gi) ?? [])
      .map((c) => c.replace(/<\/?coordinates>/gi, '').trim().split(/\s+/).map((t) => t.split(',').map(Number)))
      .map(cleanRing)
      .filter((r): r is Ring => !!r);
    if (rings.length) out.push({ name, rings });
  }
  return out;
}

/** Detects KML vs GeoJSON and parses; throws a readable error on anything else. */
export function parseBoundaryFile(text: string): ParsedShape[] {
  const trimmed = text.trim();
  let shapes: ParsedShape[];
  if (trimmed.startsWith('<')) shapes = parseKml(trimmed);
  else {
    try { shapes = parseGeoJson(JSON.parse(trimmed)); } catch { throw new Error('File is neither GeoJSON nor KML'); }
  }
  if (!shapes.length) throw new Error('No polygons found — upload Polygon/MultiPolygon GeoJSON or KML polygons');
  if (shapes.length > MAX_FEATURES) throw new Error(`Too many polygons (${shapes.length}); limit is ${MAX_FEATURES}`);
  for (const s of shapes) {
    const pts = s.rings.reduce((n, r) => n + r.length, 0);
    if (pts > MAX_POINTS_PER_BOUNDARY) throw new Error(`Polygon "${s.name ?? 'unnamed'}" has ${pts} points; limit is ${MAX_POINTS_PER_BOUNDARY}`);
  }
  return shapes;
}

/** Area of a lng/lat ring in km² (equirectangular — fine at lease scale). */
export function ringAreaSqKm(ring: Ring): number {
  if (ring.length < 3) return 0;
  const lat0 = (ring.reduce((s, p) => s + p[1], 0) / ring.length) * Math.PI / 180;
  const kx = 111.32 * Math.cos(lat0), ky = 111.0;
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += (ring[j][0] * kx) * (ring[i][1] * ky) - (ring[i][0] * kx) * (ring[j][1] * ky);
  }
  return Math.abs(a) / 2;
}
