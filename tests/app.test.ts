import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp, parseCoords, buildDashboard, type AppDeps } from '../backend/app';
import { MemoryStore, type WatchEntry } from '../backend/store';

let server: Server | undefined;
afterEach(() => server?.close());

async function start(overrides: Partial<AppDeps> = {}) {
  const store = new MemoryStore();
  const deps: AppDeps = {
    store,
    producer: { send: vi.fn(async () => {}) },
    newId: () => 'aoi_fixed',
    now: () => new Date('2026-12-04T00:00:00Z'),
    ...overrides,
  };
  server = createApp(deps).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const port = (server!.address() as any).port;
  const call = (path: string, init?: RequestInit) => fetch(`http://127.0.0.1:${port}${path}`, init);
  const post = (body: unknown, path = '/api/monitor') => call(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { deps, store, call, post };
}

describe('parseCoords', () => {
  it('parses strings and objects', () => {
    expect(parseCoords('1.5, 99.7')).toEqual({ lat: 1.5, lng: 99.7 });
    expect(parseCoords({ lat: '1.5', lng: 99.7 })).toEqual({ lat: 1.5, lng: 99.7 });
  });
  it('rejects malformed or out-of-range input', () => {
    for (const bad of ['1.5', '1.5,', 'a,b', '91, 0', '0, 181', null, {}, { lat: 1 }]) {
      expect(parseCoords(bad)).toBeNull();
    }
  });
});

describe('POST /api/monitor', () => {
  it('registers the AOI on the watchlist, records queued and produces a Kafka job', async () => {
    const { deps, post, call, store } = await start();
    const res = await post({ userId: 'u1', coords: '12.5, 75.8', name: 'Kodagu block 4' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'queued', aoi_id: 'aoi_fixed' });
    expect(await store.getWatch('aoi_fixed')).toMatchObject({ userId: 'u1', name: 'Kodagu block 4', coords: { lat: 12.5, lng: 75.8 } });
    expect(deps.producer.send).toHaveBeenCalledWith({
      aoi_id: 'aoi_fixed', coords: { lat: 12.5, lng: 75.8 }, userId: 'u1', name: 'Kodagu block 4', jobId: expect.stringMatching(/^aoi_fixed:/),
    });
    const hist = await (await call('/api/history/aoi_fixed')).json();
    expect(hist.status).toBe('queued');
  });

  it('defaults a missing userId and name', async () => {
    const { store, post } = await start();
    await post({ coords: { lat: 1, lng: 2 } });
    expect(await store.getWatch('aoi_fixed')).toMatchObject({ userId: 'user_default', name: '1.0000, 2.0000' });
  });

  it('returns 400 for bad coordinates', async () => {
    const { post, deps } = await start();
    const res = await post({ coords: '200, 0' });
    expect(res.status).toBe(400);
    expect(deps.producer.send).not.toHaveBeenCalled();
  });

  it('returns 503 instead of hanging when Kafka is unavailable', async () => {
    const { post } = await start({ producer: { send: vi.fn(async () => { throw new Error('broker down'); }) } });
    const res = await post({ coords: '1, 2' });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/broker down/);
  });
});

describe('GET /api/history/:aoi_id', () => {
  it('returns 404 for an unknown id', async () => {
    const { call } = await start();
    expect((await call('/api/history/nope')).status).toBe(404);
  });
});

describe('watchlist routes', () => {
  const watch: WatchEntry = { aoi_id: 'aoi_w', userId: 'u1', name: 'W', coords: { lat: 12.5, lng: 75.8 }, createdAt: '2026-12-01T00:00:00Z' };

  it('lists, rescans and deletes watches', async () => {
    const { store, call, deps } = await start();
    await store.saveWatch(watch);
    expect(await (await call('/api/watches')).json()).toEqual([watch]);

    const rescan = await call('/api/watches/aoi_w/rescan', { method: 'POST' });
    await call('/api/watches/aoi_w/rescan', { method: 'POST' });
    const ids = (deps.producer.send as any).mock.calls.map((c: any[]) => c[0].jobId);
    expect(new Set(ids).size).toBe(2); // each request is a distinct job
    expect(await rescan.json()).toEqual({ status: 'queued', aoi_id: 'aoi_w' });
    expect(deps.producer.send).toHaveBeenCalledWith(expect.objectContaining({ aoi_id: 'aoi_w' }));

    expect((await call('/api/watches/aoi_w', { method: 'DELETE' })).status).toBe(200);
    expect((await call('/api/watches/aoi_w', { method: 'DELETE' })).status).toBe(404);
    expect((await call('/api/watches/aoi_w/rescan', { method: 'POST' })).status).toBe(404);
  });

  it('returns scan history and alerts', async () => {
    const { store, call } = await start();
    await store.pushScanSummary('aoi_w', { at: 't', sceneDate: null, areas: [], lostSqKm: 0.1, trend: 'stable', priority: 'low', drivers: [], co2Tonnes: 0, fireCount: 0 });
    expect(await (await call('/api/watches/aoi_w/history')).json()).toHaveLength(1);
    expect(await (await call('/api/alerts')).json()).toEqual([]);
  });
});

describe('dashboard and health', () => {
  it('aggregates priorities, causes and states', () => {
    const d = buildDashboard([
      { aoi_id: 'a', userId: 'u', name: 'a', coords: { lat: 0, lng: 0 }, createdAt: '', state: 'Karnataka', lastPriority: 'critical', lastLostSqKm: 0.05, lastDrivers: ['mining'], protected: true },
      { aoi_id: 'b', userId: 'u', name: 'b', coords: { lat: 0, lng: 0 }, createdAt: '', state: 'Karnataka', lastPriority: 'low', lastLostSqKm: 0 },
      { aoi_id: 'c', userId: 'u', name: 'c', coords: { lat: 0, lng: 0 }, createdAt: '' },
    ], 3, 1);
    expect(d.totals).toMatchObject({ watched: 3, alerts: 3, reports: 1, protectedHits: 1 });
    expect(d.totals.lostHa).toBeCloseTo(5);
    expect(d.byPriority).toMatchObject({ critical: 1, low: 1, pending: 1 });
    expect(d.byDriver).toEqual({ mining: 1 });
    expect(d.byState[0]).toMatchObject({ state: 'Karnataka', watched: 2, atRisk: 1 });
  });

  it('health reports Redis and extra facts', async () => {
    const { call } = await start({ health: async () => ({ features: { firms: false } }) });
    expect(await (await call('/api/health')).json()).toEqual({ redis: true, auth: 'open', features: { firms: false } });
  });
});

describe('citizen reports', () => {
  const form = (fields: Record<string, string>, photo?: { data: Uint8Array; type: string }) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.append(k, v);
    if (photo) { f.append('photo', new Blob([photo.data], { type: photo.type }), 'p.jpg'); f.append('hasPhoto', 'true'); }
    return f;
  };
  const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);

  it('saves a report at the map location, links nearby AOIs and serves the photo', async () => {
    const { call, store } = await start();
    await store.saveWatch({ aoi_id: 'near', userId: 'u', name: 'n', coords: { lat: 12.5, lng: 75.8 }, createdAt: '' });
    await store.saveWatch({ aoi_id: 'far', userId: 'u', name: 'f', coords: { lat: 20, lng: 80 }, createdAt: '' });
    const res = await call('/api/reports', { method: 'POST', body: form(
      { category: 'logging', note: 'Trucks at night', lat: '12.505', lng: '75.8', locationSource: 'map' },
      { data: JPEG, type: 'image/jpeg' }) });
    expect(res.status).toBe(200);
    const r = await res.json();
    expect(r).toMatchObject({ category: 'logging', note: 'Trucks at night', nearbyAois: ['near'], locationSource: 'map', photoMime: 'image/jpeg' });

    const photo = await call(`/api/reports/${r.id}/photo`);
    expect(photo.headers.get('content-type')).toBe('image/jpeg');
    expect(new Uint8Array(await photo.arrayBuffer())).toEqual(JPEG);
    expect(await (await call('/api/reports')).json()).toHaveLength(1);
  });

  it('rejects unknown categories, missing location and non-image files', async () => {
    const { call } = await start();
    const bad = async (fields: Record<string, string>, photo?: any) =>
      (await call('/api/reports', { method: 'POST', body: form(fields, photo) })).json();
    expect((await bad({ category: 'aliens', lat: '1', lng: '1' })).error).toMatch(/category/);
    expect((await bad({ category: 'fire' })).error).toMatch(/Location needed/);
    expect((await bad({ category: 'fire', lat: '1', lng: '1' }, { data: new Uint8Array([1, 2]), type: 'application/pdf' })).error)
      .toMatch(/JPEG, PNG or WebP/);
  });
});
