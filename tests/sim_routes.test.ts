import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp, type AppDeps } from '../backend/app';
import { MemoryStore, type AlertEvent } from '../backend/store';
import { onScanComplete } from '../backend/alerts/evaluate';
import { bboxAround } from '../backend/data_fetcher/sentinel_fetcher';
import { COVER, TILE_KM, cellsInCircle, encodeCells, makeWorld0, type SimSessionInfo } from '../backend/sim/model';
import { simRoutes, type SimRealDeps } from '../backend/sim/routes';

// ---------------------------------------------------------------------------
// Simulator API (mounted only when SIM_ENABLED). A pass runs the real pipeline
// in-process and its alerts go through the real after-scan step.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const GHATS = { name: 'Western Ghats', kind: 'World Heritage Site (natural or mixed)', strict: true };

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

/** Real context sources are network calls; the fakes wait a little too, so requests overlap like in production. */
const network = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function realDeps(store: MemoryStore, published: AlertEvent[]): SimRealDeps {
  return {
    context: {
      protectedAreas: async () => { await network(); return [GHATS]; },
      protectedBoundaries: async (bbox) => [{
        id: 'wdpa_1', name: 'Western Ghats', kind: 'protected_area', source: 'wdpa',
        rings: [[[bbox.minLng - 1, bbox.minLat - 1], [bbox.maxLng + 1, bbox.minLat - 1], [bbox.maxLng + 1, bbox.maxLat + 1], [bbox.minLng - 1, bbox.maxLat + 1]]],
        bbox: { minLng: bbox.minLng - 1, minLat: bbox.minLat - 1, maxLng: bbox.maxLng + 1, maxLat: bbox.maxLat + 1 },
      }],
    },
    // Publishing goes to Kafka over the network
    afterScan: async (record) => { await network(150); return onScanComplete(record, { store, publisher: { publish: async (e) => { published.push(e); } } }); },
  };
}

async function start(opts: { sim?: boolean; pin?: string | null } = {}) {
  const store = new MemoryStore(() => NOW.getTime());
  const published: AlertEvent[] = [];
  const deps: AppDeps = {
    store, producer: { send: vi.fn(async () => {}) }, now: () => NOW,
    auth: { pin: opts.pin ?? null, secret: 'x' },
    routes: opts.sim === false ? [] : [simRoutes({ store, real: realDeps(store, published) })],
  };
  server = createApp(deps).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const base = `http://127.0.0.1:${(server!.address() as any).port}`;
  const call = (p: string, init?: RequestInit) => fetch(`${base}${p}`, init);
  const post = (p: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    call(p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { store, published, call, post };
}

/** ~1.6 ha of forest cells in the middle of the session's tile. */
const cut = (s: SimSessionInfo) => {
  const w0 = makeWorld0(s.seed);
  return encodeCells(cellsInCircle(640, 640, 72).filter((i) => w0.cover[i] === COVER.FOREST));
};

describe('simulator API', () => {
  it('is not there unless SIM_ENABLED mounts it', async () => {
    const { post } = await start({ sim: false });
    expect((await post('/api/sim/sessions')).status).toBe(404);
  });

  it('creates a session with a SIM watch and the real protected-area lookup', async () => {
    const { post, store, call } = await start();
    const res = await post('/api/sim/sessions', { name: 'Judges demo' });
    expect(res.status).toBe(200);
    const s: SimSessionInfo = await res.json();
    expect(s.name).toBe('SIM · Judges demo');
    expect(s.protectedAreas).toEqual([GHATS]);
    const watch = await store.getWatch(s.aoi_id);
    expect(watch).toMatchObject({ name: 'SIM · Judges demo', simulation: true });
    expect((await (await call(`/api/sim/sessions/${s.id}`)).json()).id).toBe(s.id);
    expect((await call('/api/sim/config')).status).toBe(200);
  });

  it('validates input', async () => {
    const { post, call } = await start();
    expect((await post('/api/sim/sessions', { lat: 95, lng: 76 })).status).toBe(400);
    expect((await call('/api/sim/sessions/ses_nope')).status).toBe(404);
    const s: SimSessionInfo = await (await post('/api/sim/sessions')).json();
    expect((await post(`/api/sim/sessions/${s.id}/events`, { tool: 'laser', cells: encodeCells([1]) })).status).toBe(400);
    expect((await post(`/api/sim/sessions/${s.id}/events`, { tool: 'clearfell', cells: 'not base64!' })).status).toBe(400);
    expect((await post(`/api/sim/sessions/${s.id}/events`, { tool: 'clearfell', cells: '' })).status).toBe(400);
    expect((await call(`/api/sim/sessions/${s.id}/scene/abc.jpg`)).status).toBe(400);
  });

  it('runs a satellite pass through the real pipeline: clear-fell inside the protected area → critical [simulation] alert', async () => {
    const { post, call, published } = await start();
    const s: SimSessionInfo = await (await post('/api/sim/sessions')).json();
    const ev = await post(`/api/sim/sessions/${s.id}/events`, { tool: 'clearfell', cells: cut(s) });
    expect(ev.status).toBe(200);
    expect((await ev.json()).canopyLostHa).toBeGreaterThan(1.4);

    const res = await post(`/api/sim/sessions/${s.id}/pass`);
    expect(res.status).toBe(200);
    const { summary, session } = await res.json();
    expect(summary).toMatchObject({ day: 5, status: 'done', priority: 'critical', legal: { verdict: 'likely_illegal' } });
    expect(summary.confidence.signals.length).toBeGreaterThanOrEqual(2);
    expect(summary.alerts.length).toBeGreaterThan(0);
    expect(session.clockDay).toBe(5);
    expect(session.passes).toHaveLength(1);
    expect(published.length).toBe(summary.alerts.length);
    expect(published.every((e) => e.simulation)).toBe(true);

    const rec = await (await call(`/api/history/${s.aoi_id}`)).json();
    expect(rec).toMatchObject({ status: 'done', simulation: true, priority: 'critical' });

    const jpg = await call(`/api/sim/sessions/${s.id}/scene/5.jpg`);
    expect(jpg.headers.get('content-type')).toBe('image/jpeg');
    expect((await jpg.arrayBuffer()).byteLength).toBeGreaterThan(5000);
  });

  it('runs one pass per session at a time', async () => {
    const { post } = await start();
    const s: SimSessionInfo = await (await post('/api/sim/sessions')).json();
    const [a, b] = await Promise.all([post(`/api/sim/sessions/${s.id}/pass`), post(`/api/sim/sessions/${s.id}/pass`)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
  });

  it('reset starts a fresh session (new area id, so repeat demos alert again) and drops the old watch', async () => {
    const { post, store } = await start();
    const s: SimSessionInfo = await (await post('/api/sim/sessions', { name: 'Demo' })).json();
    const fresh: SimSessionInfo = await (await post(`/api/sim/sessions/${s.id}/reset`)).json();
    expect(fresh.id).not.toBe(s.id);
    expect(fresh.aoi_id).not.toBe(s.aoi_id);
    expect(fresh.name).toBe(s.name);
    expect(fresh.events).toEqual([]);
    expect(await store.getWatch(s.aoi_id)).toBeNull();
    expect(await store.getWatch(fresh.aoi_id)).not.toBeNull();
  });

  it('needs an officer for anything that changes the simulation or pages people', async () => {
    const { post, call } = await start({ pin: '4821' });
    expect((await post('/api/sim/sessions')).status).toBe(401);
    const { token } = await (await post('/api/auth/login', { pin: '4821' })).json();
    const h = { Authorization: `Bearer ${token}` };
    const s: SimSessionInfo = await (await post('/api/sim/sessions', {}, h)).json();
    expect((await post(`/api/sim/sessions/${s.id}/events`, { tool: 'clearfell', cells: cut(s) })).status).toBe(401);
    expect((await post(`/api/sim/sessions/${s.id}/pass`)).status).toBe(401);
    expect((await post(`/api/sim/sessions/${s.id}/reset`)).status).toBe(401);
    expect((await call(`/api/sim/sessions/${s.id}`)).status).toBe(200); // reading is open
    expect((await post(`/api/sim/sessions/${s.id}/events`, { tool: 'clearfell', cells: cut(s) }, h)).status).toBe(200);
  });

  it('uses the default demo tile when no location is given', async () => {
    const { post } = await start();
    const s: SimSessionInfo = await (await post('/api/sim/sessions')).json();
    expect(bboxAround(s.coords, TILE_KM).minLat).toBeLessThan(s.coords.lat);
    expect(s.coords).toEqual({ lat: 11.083, lng: 76.442 });
  });
});
