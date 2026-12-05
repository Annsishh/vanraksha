import axios from 'axios';
import type { Coords, HttpClient } from '../data_fetcher/sentinel_fetcher';
import { TtlCache, coordKey, USER_AGENT } from './cache';

// ---------------------------------------------------------------------------
// OpenStreetMap via the Overpass API (free, no key). Gives the context that
// turns a spectral change into a cause:
//   • mapped mines, quarries, industrial and construction sites near the AOI
//   • villages and rivers around it, for flood/landslide exposure
// Protected areas come from WDPA (wdpa.ts): the public Overpass servers are
// often at capacity, and protected status is too important to depend on them.
// ---------------------------------------------------------------------------

export const OVERPASS_URL = process.env.OVERPASS_URL || 'https://overpass-api.de/api/interpreter';
/**
 * Raced in parallel; the first valid JSON answer wins and the rest are aborted.
 * Measured 2026-12-04 on the same query: overpass-api.de 40 s, kumi.systems
 * 1.3 s, private.coffee 1.9 s, mail.ru 10 s — trying them one after another
 * made every scan wait ~37 s for OpenStreetMap.
 */
export const OVERPASS_MIRRORS = [
  OVERPASS_URL,
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const RETRY_PAUSE_MS = 3000;
const MIRROR_TIMEOUT_MS = 25000;

export type LanduseKind = 'mining' | 'industrial' | 'construction' | 'landfill';
export interface LanduseFeature { kind: LanduseKind; name: string | null; tag: string; }

export interface OsmContext {
  landuse: LanduseFeature[];
  source: string;
}

export interface Place { name: string; lat: number; lng: number; type: string; }
export interface ExposureContext { places: Place[]; rivers: string[]; }

async function queryMirror(url: string, query: string, http: HttpClient, signal: AbortSignal): Promise<any[]> {
  try {
    const res = await http.post(url, `data=${encodeURIComponent(query)}`, {
      timeout: MIRROR_TIMEOUT_MS,
      signal,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
    });
    const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
    // Some mirrors answer 200 with an XML/HTML error page or a "remark" about a runtime error
    if (!Array.isArray(data?.elements)) throw new Error('response has no elements');
    if (typeof data?.remark === 'string' && /error|timed out/i.test(data.remark)) throw new Error(data.remark.slice(0, 100));
    return data.elements;
  } catch (err) {
    throw new Error(`Overpass (${new URL(url).host}): ${(err as Error).message.slice(0, 120)}`);
  }
}

/** One parallel round over every mirror; resolves with the first valid answer. */
async function raceMirrors(query: string, http: HttpClient, mirrors: string[]): Promise<any[]> {
  const controller = new AbortController();
  try {
    return await Promise.any(mirrors.map((url) => queryMirror(url, query, http, controller.signal)));
  } catch (err) {
    const errors = err instanceof AggregateError ? err.errors : [err];
    throw new Error(errors.map((e) => (e as Error).message).join('; '));
  } finally {
    controller.abort(); // cancel the slower mirrors
  }
}

export async function runQuery(query: string, http: HttpClient, mirrors = OVERPASS_MIRRORS, pauseMs = RETRY_PAUSE_MS): Promise<any[]> {
  const unique = [...new Set(mirrors)];
  if (!unique.length) throw new Error('Overpass: no mirrors configured');
  try {
    return await raceMirrors(query, http, unique);
  } catch (err) {
    if (pauseMs <= 0) throw err;
    // Every mirror busy at once is usually momentary ("at capacity") — one more round
    await new Promise((r) => setTimeout(r, pauseMs));
    return raceMirrors(query, http, unique);
  }
}

export function buildContextQuery({ lat, lng }: Coords, radiusM: number): string {
  const around = `around:${radiusM},${lat},${lng}`;
  return `[out:json][timeout:25];
(
  way(${around})["landuse"~"^(quarry|industrial|construction|landfill|brownfield)$"];
  relation(${around})["landuse"~"^(quarry|industrial)$"];
  way(${around})["man_made"~"^(works|spoil_heap|tailings_pond)$"];
  node(${around})["man_made"~"^(mineshaft|adit)$"];
  way(${around})["industrial"~"^(mine|quarry)$"];
);
out tags center;`;
}

/** Maps an OSM element's tags to a land-use cause, or null if irrelevant. */
export function landuseKind(tags: Record<string, string>): { kind: LanduseKind; tag: string } | null {
  if (tags.landuse === 'quarry' || tags.resource || ['mine', 'quarry'].includes(tags.industrial)
      || ['mineshaft', 'adit', 'spoil_heap', 'tailings_pond'].includes(tags.man_made)) {
    const tag = tags.landuse === 'quarry' ? 'landuse=quarry'
      : tags.resource ? `resource=${tags.resource}`
      : tags.industrial ? `industrial=${tags.industrial}` : `man_made=${tags.man_made}`;
    return { kind: 'mining', tag };
  }
  if (tags.landuse === 'industrial' || tags.landuse === 'brownfield' || tags.man_made === 'works' || tags.industrial) {
    return { kind: 'industrial', tag: tags.landuse ? `landuse=${tags.landuse}` : tags.industrial ? `industrial=${tags.industrial}` : 'man_made=works' };
  }
  if (tags.landuse === 'construction') return { kind: 'construction', tag: 'landuse=construction' };
  if (tags.landuse === 'landfill') return { kind: 'landfill', tag: 'landuse=landfill' };
  return null;
}

export function parseContext(elements: any[]): Omit<OsmContext, 'source'> {
  const landuse: LanduseFeature[] = [];
  for (const el of elements) {
    const lu = landuseKind(el.tags ?? {});
    if (lu && !landuse.some((l) => l.tag === lu.tag && l.name === (el.tags?.name ?? null))) {
      landuse.push({ ...lu, name: el.tags?.name ?? null });
    }
  }
  return { landuse };
}

export const osmCache = new TtlCache<OsmContext>(12 * 60 * 60 * 1000);

/** Protected-area membership and mapped land-use features within `radiusM` of the AOI. */
export async function getOsmContext(coords: Coords, radiusM = 1500, http: HttpClient = axios): Promise<OsmContext> {
  return osmCache.getOrLoad(`${coordKey(coords.lat, coords.lng)}:${radiusM}`, async () => ({
    ...parseContext(await runQuery(buildContextQuery(coords, radiusM), http)),
    source: 'OpenStreetMap (Overpass API)',
  }));
}

export const exposureCache = new TtlCache<ExposureContext>(24 * 60 * 60 * 1000);

/** Villages/towns within `radiusM` and named rivers within 5 km — for flood/landslide exposure. */
export async function getExposureContext(coords: Coords, radiusM = 10000, http: HttpClient = axios): Promise<ExposureContext> {
  const { lat, lng } = coords;
  return exposureCache.getOrLoad(`${coordKey(lat, lng)}:${radiusM}`, async () => {
    const query = `[out:json][timeout:30];
node(around:${radiusM},${lat},${lng})["place"~"^(village|town|hamlet|city)$"];
out body;
way(around:5000,${lat},${lng})["waterway"~"^(river|stream)$"]["name"];
out tags;`;
    const elements = await runQuery(query, http);
    const places: Place[] = [];
    const rivers: string[] = [];
    for (const el of elements) {
      const tags = el.tags ?? {};
      if (el.type === 'node' && tags.place && tags.name) {
        places.push({ name: tags['name:en'] ?? tags.name, lat: el.lat, lng: el.lon, type: tags.place });
      } else if (el.type === 'way' && tags.name && !rivers.includes(tags.name)) {
        rivers.push(tags.name);
      }
    }
    return { places, rivers };
  });
}
