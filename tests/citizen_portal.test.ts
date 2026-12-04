import { describe, expect, it } from 'vitest';
import { parseRoute, resolveRoute } from '../src/lib/route';
import { TILE_KM, tilePreview } from '../src/lib/region';
import { bboxAround } from '../backend/data_fetcher/sentinel_fetcher';

describe('citizen portal routing', () => {
  it('parses the portal pages', () => {
    expect(parseRoute('#/citizen')).toEqual({ page: 'citizen', view: 'reports' });
    expect(parseRoute('#/citizen/')).toEqual({ page: 'citizen', view: 'reports' });
    expect(parseRoute('#/citizen/report')).toEqual({ page: 'citizen', view: 'report' });
    expect(parseRoute('#/citizen/anything')).toEqual({ page: 'citizen', view: 'reports' });
    expect(parseRoute('#/citizenship')).toEqual({ page: 'landing' });
  });

  it('a signed-in citizen can never open the officer app (no scan, dashboard, rangers…)', () => {
    for (const hash of ['#/app', '#/app/scan', '#/app/dashboard', '#/app/ranger', '#/app/watchlist', '#/app/system', '#/app/boundaries', '#/app/area/aoi_x', '#/app/region/reg_1']) {
      const r = resolveRoute(parseRoute(hash), { citizen: true });
      expect(r.route).toEqual({ page: 'citizen', view: 'reports' });
      expect(r.redirect).toBe('#/citizen');
    }
    expect(resolveRoute(parseRoute('#/app/report'), { citizen: true })).toEqual({ route: { page: 'citizen', view: 'report' }, redirect: '#/citizen/report' });
  });

  it('visitors and officers keep the full app; old "My reports" links move to the portal', () => {
    expect(resolveRoute(parseRoute('#/app/scan'), { citizen: false })).toEqual({ route: { page: 'app', tab: 'scan' } });
    expect(resolveRoute(parseRoute('#/app/ranger'), { citizen: false }).redirect).toBeUndefined();
    expect(resolveRoute(parseRoute('#/app/me'), { citizen: false })).toEqual({ route: { page: 'citizen', view: 'reports' }, redirect: '#/citizen' });
  });

  it('landing, evidence and the portal itself are untouched for everyone', () => {
    for (const citizen of [true, false]) {
      expect(resolveRoute(parseRoute('#/'), { citizen }).redirect).toBeUndefined();
      expect(resolveRoute(parseRoute('#/evidence/CW-20261204-1A2B3C4D'), { citizen }).redirect).toBeUndefined();
      expect(resolveRoute(parseRoute('#/citizen/report'), { citizen }).redirect).toBeUndefined();
    }
  });
});

describe('landing tile preview box', () => {
  it('draws exactly the tile the backend scans', () => {
    const c = { lat: 15.5629, lng: 76.9072 };
    const v = tilePreview(c);
    const [w, s, e, n] = v.bbox;
    const tile = bboxAround(c, TILE_KM);
    // Box fractions × picture span = the backend tile span, both axes
    expect((e - w) * v.box.width).toBeCloseTo(tile.maxLng - tile.minLng, 9);
    expect((n - s) * v.box.height).toBeCloseTo(tile.maxLat - tile.minLat, 9);
    expect(v.hectares).toBeCloseTo(163.84, 2);
    expect(v.box.height).toBeCloseTo(1 / 1.6, 9);
    expect(v.box.width).toBeCloseTo(1 / 1.6 / (4 / 3), 9);
    // Picture stays 4:3 on the ground
    expect(v.picture.widthKm / v.picture.heightKm).toBeCloseTo(4 / 3, 9);
  });

  it('follows the server tile size and latitude', () => {
    expect(tilePreview({ lat: 20, lng: 80 }, 2).hectares).toBeCloseTo(400, 6);
    const south = tilePreview({ lat: 8, lng: 77 }), north = tilePreview({ lat: 32, lng: 77 });
    const span = (v: ReturnType<typeof tilePreview>) => v.bbox[2] - v.bbox[0];
    expect(span(north)).toBeGreaterThan(span(south)); // same km, more degrees of longitude further north
  });
});
