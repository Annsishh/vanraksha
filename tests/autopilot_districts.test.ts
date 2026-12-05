import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { MemoryStore } from '../backend/store';
import {
  pointInRings, ringCentroid, featureRings, roundRings, slugify, assignState, listStates, listDistricts, getDistrict, searchDistricts,
} from '../backend/autopilot/districts';
import { autopilotRoutes } from '../backend/autopilot/routes';

// ---------------------------------------------------------------------------
// District boundaries bundled for the demo states (geoBoundaries IND ADM2,
// assigned to states with ADM1), served to the Autopilot picker.
// ---------------------------------------------------------------------------

const sq = (x0: number, y0: number, s: number): [number, number][] => [[x0, y0], [x0 + s, y0], [x0 + s, y0 + s], [x0, y0 + s], [x0, y0]];

describe('district geometry helpers', () => {
  it('point-in-polygon with holes (even-odd)', () => {
    const rings = [sq(0, 0, 10), sq(4, 4, 2)];
    expect(pointInRings(1, 1, rings)).toBe(true);
    expect(pointInRings(5, 5, rings)).toBe(false); // in the hole
    expect(pointInRings(11, 5, rings)).toBe(false);
  });

  it('centroid of the largest ring', () => {
    const c = ringCentroid(sq(10, 20, 2));
    expect(c[0]).toBeCloseTo(11, 6);
    expect(c[1]).toBeCloseTo(21, 6);
  });

  it('reads Polygon and MultiPolygon geometries', () => {
    expect(featureRings({ type: 'Polygon', coordinates: [sq(0, 0, 1)] })).toHaveLength(1);
    expect(featureRings({ type: 'MultiPolygon', coordinates: [[sq(0, 0, 1)], [sq(5, 5, 1), sq(5.2, 5.2, 0.1)]] })).toHaveLength(3);
    expect(featureRings({ type: 'Point', coordinates: [0, 0] })).toEqual([]);
  });

  it('rounds to 5 decimals and drops repeated points', () => {
    const r = roundRings([[[76.123456, 15.000001], [76.123459, 15.000004], [76.2, 15.1], [76.3, 15.0], [76.123456, 15.000001]]]);
    expect(r[0][0]).toEqual([76.12346, 15]);
    expect(r[0]).toHaveLength(4); // the second point collapses onto the first
  });

  it('slugs and state assignment by centroid', () => {
    expect(slugify('Uttara Kannada')).toBe('uttara-kannada');
    expect(slugify('Ballari (Bellary)')).toBe('ballari-bellary');
    const states = [{ name: 'West', rings: [sq(0, 0, 10)] }, { name: 'East', rings: [sq(10, 0, 10)] }];
    expect(assignState([sq(2, 2, 1)], states)).toBe('West');
    expect(assignState([sq(15, 2, 1)], states)).toBe('East');
    expect(assignState([sq(50, 50, 1)], states)).toBeNull();
  });
});

describe('bundled district data', () => {
  it('has the demo states', () => {
    const names = listStates().map((s) => s.name);
    for (const s of ['Karnataka', 'Kerala', 'Goa']) expect(names).toContain(s);
    for (const s of listStates()) expect(s.districts).toBeGreaterThan(0);
  });

  it('lists districts without geometry and loads one with its outline', () => {
    const ka = listDistricts('Karnataka');
    expect(ka.length).toBeGreaterThanOrEqual(25);
    expect(ka.every((d) => d.state === 'Karnataka' && !('rings' in d))).toBe(true);
    const goa = listDistricts('Goa');
    expect(goa.length).toBe(2);
    const d = getDistrict(goa[0].id)!;
    expect(d.rings.length).toBeGreaterThan(0);
    expect(d.bbox.minLat).toBeGreaterThan(14.5);
    expect(d.bbox.maxLat).toBeLessThan(16);
    expect(getDistrict('nowhere-x')).toBeNull();
    expect(listDistricts('Atlantis')).toEqual([]);
  });

  it('finds districts by partial name (searchable picker)', () => {
    expect(searchDistricts('Karnataka', 'kod').map((d) => d.name).join(' ')).toMatch(/Kodagu/i);
    expect(searchDistricts('Kerala', '').length).toBe(listDistricts('Kerala').length);
  });
});

describe('district API', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());
  async function start() {
    const store = new MemoryStore();
    server = createApp({ store, producer: { send: vi.fn(async () => {}) }, auth: { pin: null, secret: 'x' }, routes: [autopilotRoutes({ store, producer: { send: vi.fn(async () => {}) } })] }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    return (p: string) => fetch(`${base}${p}`);
  }

  it('GET /api/districts/states, ?state= and /:id', async () => {
    const call = await start();
    const states = await (await call('/api/districts/states')).json();
    expect(states.map((s: any) => s.name)).toContain('Kerala');
    const list = await (await call('/api/districts?state=Kerala')).json();
    expect(list.length).toBeGreaterThanOrEqual(14);
    const one = await (await call(`/api/districts/${list[0].id}`)).json();
    expect(one.rings.length).toBeGreaterThan(0);
    expect((await call('/api/districts/nope')).status).toBe(404);
    expect((await call('/api/districts')).status).toBe(400);
  });
});
