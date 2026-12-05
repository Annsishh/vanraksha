import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { MemoryStore } from '../backend/store';
import { COVER, CELLS, GRID, encodeMask, decodeMask, makeWorld0, world0Of, type SimSessionInfo } from '../backend/sim/model';
import { forestMaskFromBands, REAL_FOREST_NDVI } from '../backend/sim/real_tile';
import { sessionWorld0, createSession } from '../backend/sim/session';
import { simRoutes } from '../backend/sim/routes';
import type { BandStack } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Seeding the simulated forest from the real tile: the newest clear Sentinel-2
// image decides which cells are forest (NDVI ≥ 0.45), and its true-colour
// picture becomes the ground. Falls back to the synthetic forest.
// ---------------------------------------------------------------------------

/** 128 × 128 bands: forest everywhere except a river down column 40–45 and a clearing top-left. */
function realBands(): BandStack {
  const f = (v: number) => new Float32Array(CELLS).fill(v);
  const b: BandStack = { width: GRID, height: GRID, b02: f(0.025), b03: f(0.05), b04: f(0.03), b08: f(0.33), b11: f(0.15), b12: f(0.07), valid: new Uint8Array(CELLS).fill(1) };
  for (let row = 0; row < GRID; row++) for (let col = 0; col < GRID; col++) {
    const i = row * GRID + col;
    if ((col >= 40 && col < 46) || (row < 20 && col < 20)) { b.b04[i] = 0.1; b.b08[i] = 0.14; } // NDVI ≈ 0.17
  }
  b.valid[GRID * 100 + 100] = 0; // a cloud pixel → assumed forest
  return b;
}

describe('forest mask from real bands', () => {
  it('marks NDVI ≥ 0.45 as forest, the rest as open ground; cloud pixels count as forest', () => {
    const { mask, forestShare } = forestMaskFromBands(realBands());
    expect(REAL_FOREST_NDVI).toBe(0.45);
    expect(mask[GRID * 64 + 64]).toBe(1);        // forest
    expect(mask[GRID * 64 + 42]).toBe(0);        // river
    expect(mask[GRID * 5 + 5]).toBe(0);          // clearing
    expect(mask[GRID * 100 + 100]).toBe(1);      // cloud: unknown → forest
    expect(forestShare).toBeGreaterThan(0.9);
    expect(forestShare).toBeLessThan(0.96);
  });

  it('packs the mask into a short base64 string and back', () => {
    const { mask } = forestMaskFromBands(realBands());
    const b64 = encodeMask(mask);
    expect(b64.length).toBeLessThan(3000); // 16 384 cells → 2 KB of bits
    expect([...decodeMask(b64)]).toEqual([...mask]);
  });

  it('world0 follows the real mask; without one it is the synthetic forest', () => {
    const { mask } = forestMaskFromBands(realBands());
    const w = makeWorld0('seed', mask);
    expect(w.cover[GRID * 64 + 42]).toBe(COVER.GRASS);
    expect(w.cover[GRID * 64 + 64]).toBe(COVER.FOREST);
    expect(w.canopy[GRID * 64 + 42]).toBe(0);
    expect(w.canopy[GRID * 64 + 64]).toBeGreaterThanOrEqual(170);
    const s = { ...createSession({ id: 'ses_seed', now: new Date('2026-12-05T00:00:00Z') }), forestMask: encodeMask(mask) };
    expect(world0Of(s).cover[GRID * 64 + 42]).toBe(COVER.GRASS);
    expect(sessionWorld0(s).cover[GRID * 64 + 42]).toBe(COVER.GRASS);
    expect(world0Of({ seed: 'seed' }).cover).toEqual(makeWorld0('seed').cover);
  });
});

describe('API: sessions seeded from the real tile', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());
  async function start(fetchRealTile: any) {
    const store = new MemoryStore();
    server = createApp({ store, producer: { send: vi.fn(async () => {}) }, auth: { pin: null, secret: 'x' },
      routes: [simRoutes({ store, real: {}, fetchRealTile })] }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    return { store, call: (p: string, init?: RequestInit) => fetch(`${base}${p}`, init) };
  }
  const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  it('stores the mask and serves the real ground image', async () => {
    const fetchRealTile = vi.fn(async () => ({ bands: realBands(), imageBase64: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]).toString('base64'), date: '2026-11-28', sceneId: 'S2B_REAL' }));
    const { call } = await start(fetchRealTile);
    const s: SimSessionInfo = await (await call('/api/sim/sessions', post({ seedFromReal: true }))).json();
    expect(s.realTile).toMatchObject({ date: '2026-11-28', sceneId: 'S2B_REAL' });
    expect(s.realTile!.forestShare).toBeGreaterThan(0.9);
    expect(decodeMask(s.forestMask!)[GRID * 64 + 42]).toBe(0);
    const jpg = await call(`/api/sim/sessions/${s.id}/ground.jpg`);
    expect(jpg.headers.get('content-type')).toBe('image/jpeg');
    // A reset keeps the real forest
    const fresh: SimSessionInfo = await (await call(`/api/sim/sessions/${s.id}/reset`, post({}))).json();
    expect(fresh.forestMask).toBe(s.forestMask);
    expect((await call(`/api/sim/sessions/${fresh.id}/ground.jpg`)).status).toBe(200);
  });

  it('falls back to the synthetic forest (and says why) when the real tile is unavailable', async () => {
    const { call } = await start(vi.fn(async () => { throw new Error('no clear image in 90 days'); }));
    const s: SimSessionInfo = await (await call('/api/sim/sessions', post({ seedFromReal: true }))).json();
    expect(s.forestMask).toBeUndefined();
    expect(s.seedNote).toMatch(/no clear image/);
    expect((await call(`/api/sim/sessions/${s.id}/ground.jpg`)).status).toBe(404);
  });

  it('does not touch the real imagery unless asked', async () => {
    const fetchRealTile = vi.fn();
    const { call } = await start(fetchRealTile);
    await call('/api/sim/sessions', post({}));
    expect(fetchRealTile).not.toHaveBeenCalled();
  });
});
