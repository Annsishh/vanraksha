import axios from 'axios';
import type { BBox, Coords, HttpClient } from '../data_fetcher/sentinel_fetcher';
import { ringsBBox, type Boundary, type Ring } from '../legal/boundaries';
import { TtlCache, coordKey, USER_AGENT } from './cache';

// ---------------------------------------------------------------------------
// World Database on Protected Areas (UNEP-WCMC / IUCN) — the official global
// register, which includes India's national parks, wildlife sanctuaries,
// tiger reserves, reserve forests and eco-sensitive zones. Free, no key.
// ---------------------------------------------------------------------------

export const WDPA_QUERY_URL =
  'https://data-gis.unep-wcmc.org/server/rest/services/ProtectedSites/The_World_Database_of_Protected_Areas/MapServer/1/query';

export interface ProtectedArea {
  name: string;
  /** Designation in English, e.g. "National Park", "Reserve Forest". */
  kind: string;
  status?: string;
  iucn?: string;
  /**
   * Legally designated area where clearing is prohibited or tightly restricted.
   * Proposed zones and broad eco-sensitive buffers are shown as context only,
   * otherwise the whole Western Ghats would be "critical".
   */
  strict: boolean;
}

const STRICT_DESIGNATIONS = /national park|wildlife sanctuary|tiger reserve|reserve(d)? forest|protected forest|conservation reserve|community reserve|biosphere|world heritage|elephant reserve|state forest/i;
const STRICT_STATUSES = /designated|inscribed|established/i;

export function toProtectedArea(a: Record<string, any>): ProtectedArea {
  const kind = String(a.desig_eng ?? a.desig ?? 'Protected area');
  const status = a.status ? String(a.status) : undefined;
  return {
    name: String(a.name_eng ?? a.name ?? 'Unnamed protected area'),
    kind,
    ...(status ? { status } : {}),
    ...(a.iucn_cat && !/not (reported|applicable)/i.test(a.iucn_cat) ? { iucn: String(a.iucn_cat) } : {}),
    strict: STRICT_DESIGNATIONS.test(kind) && (!status || STRICT_STATUSES.test(status)),
  };
}

export const wdpaCache = new TtlCache<ProtectedArea[]>(7 * 24 * 60 * 60 * 1000);

/** Protected areas containing the point (strict ones first). */
export async function getProtectedAreas(coords: Coords, http: HttpClient = axios): Promise<ProtectedArea[]> {
  return wdpaCache.getOrLoad(coordKey(coords.lat, coords.lng), async () => {
    const params = new URLSearchParams({
      geometry: `${coords.lng},${coords.lat}`,
      geometryType: 'esriGeometryPoint',
      inSR: '4326',
      spatialRel: 'esriSpatialRelIntersects',
      outFields: 'name_eng,name,desig_eng,desig,iucn_cat,status',
      returnGeometry: 'false',
      f: 'json',
    });
    const res = await http.get(`${WDPA_QUERY_URL}?${params}`, { timeout: 25000, headers: { 'User-Agent': USER_AGENT } });
    if (res.data?.error) throw new Error(`WDPA: ${res.data.error.message ?? 'query failed'}`);
    const areas: ProtectedArea[] = (res.data?.features ?? []).map((f: any) => toProtectedArea(f.attributes ?? {}));
    const unique = areas.filter((a, i) => areas.findIndex((b) => b.name === a.name && b.kind === a.kind) === i);
    return unique.sort((a, b) => Number(b.strict) - Number(a.strict));
  });
}

// ---------------------------------------------------------------------------
// Boundaries for the legal check: protected-area polygons intersecting a tile.
// Big areas (the Western Ghats eco-sensitive zone) come back as ~60k points,
// so geometry is generalised to ~30 m and cached per tile for a week.
// ---------------------------------------------------------------------------

export const wdpaBoundaryCache = new TtlCache<Boundary[]>(7 * 24 * 60 * 60 * 1000);

export async function getProtectedBoundaries(bbox: BBox, http: HttpClient = axios): Promise<Boundary[]> {
  const key = [bbox.minLng, bbox.minLat, bbox.maxLng, bbox.maxLat].map((v) => v.toFixed(4)).join(',');
  return wdpaBoundaryCache.getOrLoad(key, async () => {
    const params = new URLSearchParams({
      geometry: `${bbox.minLng},${bbox.minLat},${bbox.maxLng},${bbox.maxLat}`,
      geometryType: 'esriGeometryEnvelope',
      inSR: '4326',
      outSR: '4326',
      spatialRel: 'esriSpatialRelIntersects',
      outFields: 'wdpaid,name_eng,name,desig_eng,desig,iucn_cat,status',
      returnGeometry: 'true',
      maxAllowableOffset: '0.0003',
      geometryPrecision: '5',
      f: 'json',
    });
    const res = await http.get(`${WDPA_QUERY_URL}?${params}`, { timeout: 45000, headers: { 'User-Agent': USER_AGENT } });
    if (res.data?.error) throw new Error(`WDPA: ${res.data.error.message ?? 'query failed'}`);
    return (res.data?.features ?? []).map((f: any, i: number): Boundary | null => {
      const rings: Ring[] = (f.geometry?.rings ?? []).filter((r: any) => Array.isArray(r) && r.length >= 3);
      if (!rings.length) return null;
      const pa = toProtectedArea(f.attributes ?? {});
      return {
        id: `wdpa_${f.attributes?.wdpaid ?? i}`,
        name: pa.name,
        kind: pa.strict ? 'protected_area' : 'context',
        source: 'wdpa',
        rings,
        bbox: ringsBBox(rings),
        detail: `${pa.kind}${pa.status ? ` · ${pa.status}` : ''}`,
      };
    }).filter((b: Boundary | null): b is Boundary => !!b);
  });
}
