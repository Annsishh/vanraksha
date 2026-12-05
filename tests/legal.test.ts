import { describe, it, expect, vi } from 'vitest';
import { PNG } from 'pngjs';
import { parseBoundaryFile, parseGeoJson, parseKml, ringAreaSqKm, ringsBBox, type Boundary, type Ring } from '../backend/legal/boundaries';
import { assessLegality, rasterize, ringAround } from '../backend/legal/assess';
import { CHANGE_CLASSES } from '../backend/analysis/land_change';
import { getProtectedBoundaries, wdpaBoundaryCache } from '../backend/sources/wdpa';

// A 100 × 100 px tile over a 0.01° box (≈ 11 m pixels near the equator — close enough to Sentinel-2's 10 m)
const BBOX = { minLng: 76.0, minLat: 15.0, maxLng: 76.01, maxLat: 15.01 };
const W = 100, H = 100;
const PIXEL_SQKM = (1.073 / 100) * (1.11 / 100);
const LOSS = CHANGE_CLASSES.indexOf('bare_soil') + 1;

/** Ring covering pixel columns [c0, c1) and rows [r0, r1) of the tile. */
const box = (c0: number, r0: number, c1: number, r1: number): Ring => {
  const lng = (c: number) => BBOX.minLng + (c / W) * 0.01;
  const lat = (r: number) => BBOX.maxLat - (r / H) * 0.01;
  return [[lng(c0), lat(r0)], [lng(c1), lat(r0)], [lng(c1), lat(r1)], [lng(c0), lat(r1)], [lng(c0), lat(r0)]];
};
const boundary = (id: string, kind: Boundary['kind'], rings: Ring[], name = id): Boundary =>
  ({ id, name, kind, source: 'user', rings, bbox: ringsBBox(rings) });

/** Labels with loss in the given pixel rectangle. */
function lossAt(c0: number, r0: number, c1: number, r1: number) {
  const labels = new Uint8Array(W * H);
  for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) labels[r * W + c] = LOSS;
  return labels;
}
const assess = (labels: Uint8Array, boundaries: Boundary[], extra: Partial<Parameters<typeof assessLegality>[0]> = {}) =>
  assessLegality({ labels, width: W, height: H, bbox: BBOX, pixelAreaSqKm: PIXEL_SQKM, boundaries, ...extra });

describe('boundary parsing', () => {
  const square = [[76, 15], [76.01, 15], [76.01, 15.01], [76, 15.01], [76, 15]];

  it('reads GeoJSON Feature, FeatureCollection, MultiPolygon and bare geometry', () => {
    expect(parseGeoJson({ type: 'Polygon', coordinates: [square] })).toHaveLength(1);
    const fc = parseGeoJson({ type: 'FeatureCollection', features: [
      { type: 'Feature', properties: { name: 'Lease A' }, geometry: { type: 'Polygon', coordinates: [square] } },
      { type: 'Feature', properties: {}, geometry: { type: 'MultiPolygon', coordinates: [[square], [square]] } },
      { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [76, 15] } },
    ] });
    expect(fc.map((f) => [f.name, f.rings.length])).toEqual([['Lease A', 1], [null, 2]]);
  });

  it('reads KML placemarks with names and altitude in coordinates', () => {
    const kml = `<?xml version="1.0"?><kml><Document><Placemark><name><![CDATA[ML 2341 Sandur]]></name>
      <Polygon><outerBoundaryIs><LinearRing><coordinates>76,15,0 76.01,15,0 76.01,15.01,0 76,15,0</coordinates></LinearRing></outerBoundaryIs></Polygon>
      </Placemark></Document></kml>`;
    const shapes = parseKml(kml);
    expect(shapes).toHaveLength(1);
    expect(shapes[0].name).toBe('ML 2341 Sandur');
    expect(shapes[0].rings[0][1]).toEqual([76.01, 15]);
    expect(parseBoundaryFile(kml)).toHaveLength(1);
  });

  it('rejects files without polygons, bad JSON and out-of-range coordinates', () => {
    expect(() => parseBoundaryFile('hello')).toThrow(/neither GeoJSON nor KML/);
    expect(() => parseBoundaryFile(JSON.stringify({ type: 'Point', coordinates: [1, 2] }))).toThrow(/No polygons/);
    expect(parseGeoJson({ type: 'Polygon', coordinates: [[[200, 15], [76, 15], [76, 16]]] })).toEqual([]);
  });

  it('computes ring area roughly right (0.01° square at 15°N ≈ 1.19 km²)', () => {
    expect(ringAreaSqKm(square as Ring)).toBeCloseTo(1.11 * 1.0753, 1);
  });
});

describe('rasterize', () => {
  it('fills the pixels inside a polygon and respects holes (even-odd)', () => {
    const m = rasterize({ rings: [box(10, 10, 50, 50), box(20, 20, 30, 30)] }, BBOX, W, H);
    expect(m[15 * W + 15]).toBe(1);   // inside outer
    expect(m[25 * W + 25]).toBe(0);   // inside hole
    expect(m[60 * W + 60]).toBe(0);   // outside
    expect(m.reduce((a, b) => a + b, 0)).toBe(40 * 40 - 10 * 10);
  });

  it('handles polygons much larger than the tile', () => {
    const big: Ring = [[75, 14], [77, 14], [77, 16], [75, 16], [75, 14]];
    expect(rasterize({ rings: [big] }, BBOX, W, H).every((v) => v === 1)).toBe(true);
  });

  it('ringAround marks a buffer outside the mask only', () => {
    const m = rasterize({ rings: [box(40, 40, 60, 60)] }, BBOX, W, H);
    const ring = ringAround(m, W, H, 5);
    expect(ring[50 * W + 50]).toBe(0);
    expect(ring[50 * W + 62]).toBe(1);
    expect(ring[50 * W + 70]).toBe(0);
  });
});

describe('assessLegality', () => {
  it('flags clearing inside a reserved forest as likely illegal', () => {
    const r = assess(lossAt(10, 10, 20, 20), [boundary('rf', 'reserved_forest', [box(0, 0, 50, 50)], 'Donimali RF')]);
    expect(r.verdict).toBe('likely_illegal');
    expect(r.headline).toMatch(/inside Donimali RF \(Reserved forest\)/);
    expect(r.insideRestrictedSqKm).toBeCloseTo(100 * PIXEL_SQKM, 6);
    expect(r.boundaries[0]).toMatchObject({ id: 'rf', lossSqKm: expect.any(Number) });
  });

  it('calls clearing inside the mining lease permitted', () => {
    const r = assess(lossAt(10, 10, 20, 20), [boundary('ml', 'mining_lease', [box(0, 0, 50, 50)], 'ML-1')]);
    expect(r.verdict).toBe('permitted');
    expect(r.headline).toMatch(/inside ML-1/);
  });

  it('flags clearing just beyond the lease boundary (mine creeping out of its lease)', () => {
    // lease ends at column 50; loss in columns 52–62 is within 300 m
    const r = assess(lossAt(52, 10, 62, 20), [boundary('ml', 'mining_lease', [box(0, 0, 50, 50)], 'ML-1')], { extractive: true });
    expect(r.verdict).toBe('likely_illegal');
    expect(r.headline).toMatch(/mining\/industrial clearing within 300 m outside the boundary of ML-1/);
  });

  it('lets an approved diversion inside a reserved forest win', () => {
    const r = assess(lossAt(10, 10, 20, 20), [
      boundary('rf', 'reserved_forest', [box(0, 0, 100, 100)]),
      boundary('div', 'approved_diversion', [box(5, 5, 30, 30)], 'FC diversion 2019'),
    ]);
    expect(r.verdict).toBe('permitted');
  });

  it('is unverified with no boundaries, and cites the ISRO forest record', () => {
    const r = assess(lossAt(10, 10, 20, 20), [], { recordedForest: true });
    expect(r.verdict).toBe('unverified');
    expect(r.reasons.join(' ')).toMatch(/Forest \(Conservation\) Act/);
    expect(r.reasons.join(' ')).toMatch(/No mining lease or approved diversion is on file/);
    expect(r.overlayBase64).toBeNull();
  });

  it('reports no_loss below half a hectare', () => {
    expect(assess(lossAt(10, 10, 12, 12), [boundary('rf', 'reserved_forest', [box(0, 0, 50, 50)])]).verdict).toBe('no_loss');
  });

  it('ignores boundaries that do not reach the tile and draws outlines for those that do', () => {
    const far = boundary('far', 'reserved_forest', [[[80, 20], [80.1, 20], [80.1, 20.1], [80, 20]]]);
    const r = assess(lossAt(10, 10, 20, 20), [far, boundary('rf', 'reserved_forest', [box(0, 0, 50, 50)])]);
    expect(r.boundaries.map((b) => b.id)).toEqual(['rf']);
    const png = PNG.sync.read(Buffer.from(r.overlayBase64!, 'base64'));
    expect(png.width).toBe(256);
    expect(png.data.some((v, i) => i % 4 === 3 && v > 0)).toBe(true);
  });
});

describe('getProtectedBoundaries (WDPA)', () => {
  it('turns WDPA polygons into restricted / context boundaries', async () => {
    wdpaBoundaryCache.clear();
    const http = {
      post: vi.fn(),
      get: vi.fn(async (url: string) => {
        expect(url).toMatch(/returnGeometry=true/);
        expect(url).toMatch(/esriGeometryEnvelope/);
        return { data: { features: [
          { attributes: { wdpaid: 1, name_eng: 'Southbhadra State Forest', desig_eng: 'Reserve Forest', status: 'Designated' },
            geometry: { rings: [box(0, 0, 50, 50)] } },
          { attributes: { wdpaid: 2, name_eng: 'Donimali Block', desig_eng: 'Reserve Forest', status: 'Proposed' },
            geometry: { rings: [box(50, 0, 100, 50)] } },
        ] } };
      }),
    };
    const b = await getProtectedBoundaries(BBOX, http);
    expect(b.map((x) => [x.name, x.kind])).toEqual([['Southbhadra State Forest', 'protected_area'], ['Donimali Block', 'context']]);
    expect(b[1].detail).toBe('Reserve Forest · Proposed');
    await getProtectedBoundaries(BBOX, http);
    expect(http.get).toHaveBeenCalledTimes(1); // cached
  });
});
