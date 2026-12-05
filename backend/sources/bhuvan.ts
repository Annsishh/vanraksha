import axios from 'axios';
import type { Coords, HttpClient } from '../data_fetcher/sentinel_fetcher';
import { TtlCache, coordKey, USER_AGENT } from './cache';

// ---------------------------------------------------------------------------
// ISRO Bhuvan (NRSC) — India's national geoportal. Free WMS, no key.
//   basemap:INDIA_STATE   → state name at a point
//   basemap:<CODE>_LULC   → ISRO 1:50K land use / land cover (mapped from
//                           Resourcesat LISS-III imagery), e.g. "Forest / Deciduous"
// Used as the official Indian baseline: was this point forest according to ISRO?
// ---------------------------------------------------------------------------

export const BHUVAN_WMS = 'https://bhuvan-vec1.nrsc.gov.in/bhuvan/wms';
export const ISRO_LULC_SOURCE = 'ISRO Bhuvan · NRSC LULC 1:50K (Resourcesat LISS-III)';

/** State name (as Bhuvan's INDIA_STATE layer spells it, normalised) → LULC layer code. */
const STATE_LAYER: Record<string, string> = {
  ANDAMANANDNICOBAR: 'AN', ANDAMANNICOBARISLANDS: 'AN', ANDAMANANDNICOBARISLANDS: 'AN',
  ANDHRAPRADESH: 'AP', TELANGANA: 'AP', ARUNACHALPRADESH: 'AR', ASSAM: 'AS', BIHAR: 'BR',
  CHHATTISGARH: 'CG1', CHHATISGARH: 'CG1', CHANDIGARH: 'CH', DELHI: 'DL', NCTOFDELHI: 'DL',
  DADRAANDNAGARHAVELI: 'DN', DAMANANDDIU: 'Daman', GOA: 'GA', GUJARAT: 'GJ',
  HIMACHALPRADESH: 'HP', HARYANA: 'HR', JHARKHAND: 'JH', JAMMUANDKASHMIR: 'JK', LADAKH: 'JK',
  KARNATAKA: 'KA', KERALA: 'KL', LAKSHADWEEP: 'LD', MAHARASHTRA: 'MH', MEGHALAYA: 'ML',
  MANIPUR: 'MN', MADHYAPRADESH: 'MP', MIZORAM: 'MZ', NAGALAND: 'NL', ODISHA: 'OR', ORISSA: 'OR',
  PUNJAB: 'PB', SIKKIM: 'SK', TAMILNADU: 'TN', TRIPURA: 'TR', UTTARAKHAND: 'UK',
  UTTARANCHAL: 'UK', UTTARPRADESH: 'UP', WESTBENGAL: 'WB', RAJASTHAN: 'RJ', PUDUCHERRY: 'PY',
};

export function normaliseStateName(name: string): string {
  return name.toUpperCase().replace(/&/g, 'AND').replace(/[^A-Z]/g, '');
}

export function lulcLayerForState(state: string | null): string | null {
  if (!state) return null;
  const code = STATE_LAYER[normaliseStateName(state)];
  return code ? `basemap:${code}_LULC` : null;
}

export interface IsroLulcClass { level1: string; level2: string | null; code: string | null; }

export interface IsroContext {
  state: string | null;
  layer: string | null;
  /** ISRO class at the AOI centre. */
  centre: IsroLulcClass | null;
  /** Distinct classes found at the centre and the four AOI corners. */
  classes: IsroLulcClass[];
  /** True when ISRO maps any sampled point as forest. */
  forestBaseline: boolean;
  source: string;
}

/** WMS GetFeatureInfo for one point; returns the first feature's properties or null. */
export async function featureInfoAt(layer: string, { lat, lng }: Coords, http: HttpClient = axios): Promise<Record<string, any> | null> {
  const d = 0.0005; // ~55 m query box around the point
  const params = new URLSearchParams({
    service: 'WMS', version: '1.1.1', request: 'GetFeatureInfo',
    layers: layer, query_layers: layer, styles: '', srs: 'EPSG:4326',
    bbox: [lng - d, lat - d, lng + d, lat + d].join(','),
    width: '11', height: '11', x: '5', y: '5',
    info_format: 'application/json', feature_count: '1',
  });
  const res = await http.get(`${BHUVAN_WMS}?${params}`, { timeout: 20000, headers: { 'User-Agent': USER_AGENT } });
  const data = typeof res.data === 'string' ? safeJson(res.data) : res.data;
  return data?.features?.[0]?.properties ?? null;
}

function safeJson(text: string) {
  try { return JSON.parse(text); } catch { return null; }
}

export function toLulcClass(props: Record<string, any> | null): IsroLulcClass | null {
  if (!props?.DESCR_1) return null;
  return {
    level1: String(props.DESCR_1).trim(),
    level2: props.DESCR_2 ? String(props.DESCR_2).trim() : null,
    code: props.LU_Webcode != null ? String(props.LU_Webcode) : null,
  };
}

export const isroCache = new TtlCache<IsroContext>(24 * 60 * 60 * 1000);

/** ISRO state + land-use baseline for the AOI centre and corners. Never throws on missing data. */
export async function getIsroContext(
  coords: Coords,
  samplePoints: Coords[] = [],
  http: HttpClient = axios
): Promise<IsroContext> {
  return isroCache.getOrLoad(coordKey(coords.lat, coords.lng), async () => {
    const stateProps = await featureInfoAt('basemap:INDIA_STATE', coords, http);
    const state = stateProps?.Name ?? stateProps?.NAME ?? stateProps?.name ?? null;
    const layer = lulcLayerForState(state);
    let centre: IsroLulcClass | null = null;
    const classes: IsroLulcClass[] = [];
    if (layer) {
      const results = await Promise.all(
        [coords, ...samplePoints].map((p) => featureInfoAt(layer, p, http).then(toLulcClass).catch(() => null))
      );
      centre = results[0];
      for (const c of results) {
        if (c && !classes.some((x) => x.level1 === c.level1 && x.level2 === c.level2)) classes.push(c);
      }
    }
    return {
      state: state ? titleCase(state) : null,
      layer,
      centre,
      classes,
      forestBaseline: classes.some((c) => /forest/i.test(c.level1)),
      source: ISRO_LULC_SOURCE,
    };
  });
}

const titleCase = (s: string) => s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

/** Indian state at a point (ISRO Bhuvan), or null outside India. */
export async function stateAt(coords: Coords, http: HttpClient = axios): Promise<string | null> {
  const props = await featureInfoAt('basemap:INDIA_STATE', coords, http);
  const state = props?.Name ?? props?.NAME ?? props?.name ?? null;
  return state ? titleCase(state) : null;
}
