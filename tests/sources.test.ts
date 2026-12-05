import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { HttpClient } from '../backend/data_fetcher/sentinel_fetcher';
import { getIsroContext, isroCache, lulcLayerForState, normaliseStateName, toLulcClass } from '../backend/sources/bhuvan';
import { buildContextQuery, getOsmContext, landuseKind, osmCache, parseContext } from '../backend/sources/overpass';
import { getProtectedAreas, toProtectedArea, wdpaCache } from '../backend/sources/wdpa';
import { firmsCache, getFireHotspots, getFirmsKey, haversineKm, parseFirmsCsv } from '../backend/sources/firms';
import { getRainfall, getTerrain, grid, rainCache, slopesFromGrid, terrainCache } from '../backend/sources/openmeteo';
import { TtlCache } from '../backend/sources/cache';

beforeEach(() => { wdpaCache.clear(); isroCache.clear(); osmCache.clear(); firmsCache.clear(); terrainCache.clear(); rainCache.clear(); });

const http = (get: (url: string) => any, post: (url: string, body: any) => any = () => ({})): HttpClient & { get: any; post: any } => ({
  get: vi.fn(async (url: string) => ({ data: await get(url) })),
  post: vi.fn(async (url: string, body: any) => ({ data: await post(url, body) })),
});

describe('TtlCache', () => {
  it('expires entries and loads once while fresh', async () => {
    let t = 0;
    const c = new TtlCache<number>(1000, 10, () => t);
    const load = vi.fn(async () => 42);
    expect(await c.getOrLoad('k', load)).toBe(42);
    expect(await c.getOrLoad('k', load)).toBe(42);
    expect(load).toHaveBeenCalledTimes(1);
    t = 2000;
    expect(c.get('k')).toBeUndefined();
  });
});

describe('ISRO Bhuvan', () => {
  it('maps Bhuvan state names to LULC layers', () => {
    expect(normaliseStateName('Andaman & Nicobar')).toBe('ANDAMANANDNICOBAR');
    expect(lulcLayerForState('KARNATAKA')).toBe('basemap:KA_LULC');
    expect(lulcLayerForState('Chhattisgarh')).toBe('basemap:CG1_LULC');
    expect(lulcLayerForState('Atlantis')).toBeNull();
    expect(lulcLayerForState(null)).toBeNull();
  });

  it('parses LULC feature properties', () => {
    expect(toLulcClass({ DESCR_1: 'Forest', DESCR_2: 'Deciduous', LU_Webcode: '09' }))
      .toEqual({ level1: 'Forest', level2: 'Deciduous', code: '09' });
    expect(toLulcClass(null)).toBeNull();
  });

  it('queries the state layer, then the state LULC layer at the centre and corners', async () => {
    const h = http((url) => {
      if (url.includes('INDIA_STATE')) return { features: [{ properties: { Name: 'KARNATAKA' } }] };
      if (url.includes('KA_LULC')) {
        const isCorner = url.includes('12.51');
        return { features: [{ properties: isCorner
          ? { DESCR_1: 'Built-up', DESCR_2: 'Rural', LU_Webcode: '02' }
          : { DESCR_1: 'Forest', DESCR_2: 'Deciduous', LU_Webcode: '09' } }] };
      }
      return { features: [] };
    });
    const r = await getIsroContext({ lat: 12.5, lng: 75.8 }, [{ lat: 12.51, lng: 75.81 }], h);
    expect(r.state).toBe('Karnataka');
    expect(r.layer).toBe('basemap:KA_LULC');
    expect(r.centre).toEqual({ level1: 'Forest', level2: 'Deciduous', code: '09' });
    expect(r.classes).toHaveLength(2);
    expect(r.forestBaseline).toBe(true);
    expect(h.get.mock.calls[0][0]).toContain('request=GetFeatureInfo');
  });

  it('returns an empty baseline outside India instead of throwing', async () => {
    const r = await getIsroContext({ lat: 1.5, lng: 99.7 }, [], http(() => ({ features: [] })));
    expect(r).toMatchObject({ state: null, layer: null, centre: null, forestBaseline: false });
  });
});

describe('OpenStreetMap context', () => {
  it('classifies mining, industrial and construction tags', () => {
    expect(landuseKind({ landuse: 'quarry' })).toEqual({ kind: 'mining', tag: 'landuse=quarry' });
    expect(landuseKind({ man_made: 'mineshaft' })?.kind).toBe('mining');
    expect(landuseKind({ resource: 'coal' })).toEqual({ kind: 'mining', tag: 'resource=coal' });
    expect(landuseKind({ landuse: 'industrial' })?.kind).toBe('industrial');
    expect(landuseKind({ landuse: 'construction' })?.kind).toBe('construction');
    expect(landuseKind({ landuse: 'forest' })).toBeNull();
  });

  it('keeps relevant, de-duplicated land-use features', () => {
    const r = parseContext([
      { type: 'way', tags: { landuse: 'quarry', name: 'KIOCL mine' } },
      { type: 'way', tags: { landuse: 'quarry', name: 'KIOCL mine' } },
      { type: 'node', tags: { amenity: 'cafe' } },
    ]);
    expect(r.landuse).toEqual([{ kind: 'mining', tag: 'landuse=quarry', name: 'KIOCL mine' }]);
  });

  it('builds a light around-query and posts it form-encoded', async () => {
    const q = buildContextQuery({ lat: 12.5, lng: 75.8 }, 1500);
    expect(q).toMatch(/around:1500,12\.5,75\.8/);
    expect(q).not.toMatch(/is_in/);
    const h = http(() => ({}), () => ({ elements: [] }));
    await getOsmContext({ lat: 12.5, lng: 75.8 }, 1500, h);
    expect(h.post.mock.calls[0][1]).toMatch(/^data=/);
  });
});

describe('WDPA protected areas', () => {
  it('marks designated parks/reserve forests strict, proposed eco-zones not', () => {
    expect(toProtectedArea({ name_eng: 'Southbhadra State Forest', desig_eng: 'Reserve Forest', status: 'Designated', iucn_cat: 'Not Reported' }))
      .toEqual({ name: 'Southbhadra State Forest', kind: 'Reserve Forest', status: 'Designated', strict: true });
    expect(toProtectedArea({ name_eng: 'Nagarhole', desig_eng: 'National Park', status: 'Designated', iucn_cat: 'II' }))
      .toMatchObject({ strict: true, iucn: 'II' });
    expect(toProtectedArea({ name_eng: 'Western Ghats Eco-sensitive Area', desig_eng: 'Eco Sensitive Area', status: 'Proposed' }).strict).toBe(false);
    expect(toProtectedArea({ name_eng: 'X', desig_eng: 'National Park', status: 'Proposed' }).strict).toBe(false);
  });

  it('queries the point, de-duplicates and lists strict areas first', async () => {
    const h = http(() => ({ features: [
      { attributes: { name_eng: 'Western Ghats Eco-sensitive Area', desig_eng: 'Eco Sensitive Area', status: 'Proposed' } },
      { attributes: { name_eng: 'Kakankote Forest', desig_eng: 'Reserve Forest', status: 'Designated' } },
      { attributes: { name_eng: 'Kakankote Forest', desig_eng: 'Reserve Forest', status: 'Designated' } },
    ] }));
    const r = await getProtectedAreas({ lat: 11.95, lng: 76.15 }, h);
    expect(r.map((a) => a.name)).toEqual(['Kakankote Forest', 'Western Ghats Eco-sensitive Area']);
    expect(h.get.mock.calls[0][0]).toMatch(/geometry=76\.15%2C11\.95.*spatialRel=esriSpatialRelIntersects/);
  });

  it('surfaces ArcGIS errors', async () => {
    await expect(getProtectedAreas({ lat: 1, lng: 1 }, http(() => ({ error: { message: 'Invalid query' } })))).rejects.toThrow(/Invalid query/);
  });
});

describe('NASA FIRMS', () => {
  const csv = [
    'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,instrument,confidence,version,bright_ti5,frp,daynight',
    '12.51,75.80,330.1,0.4,0.4,2026-12-02,0805,N,VIIRS,n,2.0NRT,290.1,4.5,D',
    '12.70,75.80,330.1,0.4,0.4,2026-12-01,0805,N,VIIRS,h,2.0NRT,290.1,9.1,D',
    '13.50,75.80,330.1,0.4,0.4,2026-12-01,0805,N,VIIRS,h,2.0NRT,290.1,9.1,D',
  ].join('\n');

  it('parses hotspots within the radius, nearest first', () => {
    const r = parseFirmsCsv(csv, { lat: 12.5, lng: 75.8 }, 25);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ date: '2026-12-02', time: '0805', confidence: 'n', frp: 4.5 });
    expect(r[0].distanceKm).toBeCloseTo(1.1, 1);
  });

  it('surfaces FIRMS plain-text errors (e.g. bad key)', () => {
    expect(() => parseFirmsCsv('Invalid MAP_KEY.', { lat: 0, lng: 0 }, 10)).toThrow(/Invalid MAP_KEY/);
  });

  it('is disabled (not failing) without a key, and rejects the placeholder', async () => {
    expect(getFirmsKey({ FIRMS_MAP_KEY: 'your_firms_map_key_here' })).toBeNull();
    const h = http(() => csv);
    const r = await getFireHotspots({ lat: 12.5, lng: 75.8 }, { apiKey: null }, h);
    expect(r.enabled).toBe(false);
    expect(h.get).not.toHaveBeenCalled();
  });

  it('calls the area API with key, source, box and day range', async () => {
    const h = http(() => csv);
    const r = await getFireHotspots({ lat: 12.5, lng: 75.8 }, { apiKey: 'KEY', days: 3, radiusKm: 25 }, h);
    expect(r.enabled).toBe(true);
    expect(r.hotspots).toHaveLength(2);
    expect(h.get.mock.calls[0][0]).toMatch(/\/api\/area\/csv\/KEY\/VIIRS_SNPP_NRT\/[\d.,]+\/3$/);
  });

  it('haversine is roughly 111 km per degree of latitude', () => {
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111.2, 0);
  });
});

describe('Open-Meteo terrain and rain', () => {
  it('grid is n×n and centred', () => {
    const g = grid({ lat: 12.5, lng: 75.8 }, 1.5, 7);
    expect(g).toHaveLength(49);
    expect(g[24].lat).toBeCloseTo(12.5, 6);
    expect(g[24].lng).toBeCloseTo(75.8, 6);
  });

  it('computes slope from an elevation ramp', () => {
    // 3×3 grid rising 100 m per 100 m cell eastward → 45°
    const elev = [0, 100, 200, 0, 100, 200, 0, 100, 200];
    expect(slopesFromGrid(elev, 3, 100)[0]).toBeCloseTo(45, 5);
  });

  it('getTerrain reports centre elevation and slopes', async () => {
    const h = http(() => ({ elevation: Array.from({ length: 49 }, (_, i) => (i % 7) * 50) }));
    const t = await getTerrain({ lat: 12.5, lng: 75.8 }, 1.5, h);
    expect(t.centreElevationM).toBe(150);
    expect(t.meanSlopeDeg).toBeCloseTo((Math.atan(50 / 250) * 180) / Math.PI, 3);
  });

  it('splits rainfall into the past 7 days and the next 3', async () => {
    const h = http(() => ({ daily: {
      time: Array.from({ length: 11 }, (_, i) => `d${i}`),
      precipitation_sum: [1, 1, 1, 1, 1, 1, 1, 50, 10, 20, null],
    } }));
    expect(await getRainfall({ lat: 12.5, lng: 75.8 }, h)).toEqual({ past7dMm: 7, next3dMm: 30 });
  });
});

describe('Overpass mirrors', async () => {
  const { runQuery } = await import('../backend/sources/overpass');
  it('falls back to the next mirror on an error or a non-JSON page', async () => {
    const post = vi.fn()
      .mockRejectedValueOnce(new Error('Request failed with status code 504'))
      .mockResolvedValueOnce({ data: '<html>rate_limited</html>' })
      .mockResolvedValueOnce({ data: { elements: [{ type: 'way' }] } });
    const h = { get: vi.fn(), post };
    await expect(runQuery('q', h, ['https://a.test/i', 'https://b.test/i'], 0)).rejects.toThrow(/b\.test/);
    expect(await runQuery('q', h, ['https://c.test/i'], 0)).toEqual([{ type: 'way' }]);
  });
});
