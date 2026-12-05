import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { MemoryStore } from '../backend/store';
import { buildScanDeps } from '../backend/scan_deps';
import { MemorySharedCache } from '../backend/distributed/shared_cache';
import { autopilotRoutes } from '../backend/autopilot/routes';
import { ringsBBox, type Boundary, type Ring } from '../backend/legal/boundaries';
import type { BBox } from '../backend/data_fetcher/sentinel_fetcher';

// Autopilot over an uploaded division/range ("monitoring area"). A monitoring
// area says where to look — it must never change a legal verdict.

const ring: Ring = [[74.5, 15.0], [74.56, 15.0], [74.56, 15.05], [74.5, 15.05], [74.5, 15.0]];
const boundary = (id: string, kind: Boundary['kind'], name: string): Boundary => ({ id, name, kind, source: 'user', rings: [ring], bbox: ringsBBox([ring]) });

describe('monitoring areas', () => {
  it('are left out of the legal check (only leases, diversions and no-go zones count)', async () => {
    const store = new MemoryStore();
    await store.saveBoundary(boundary('b_range', 'monitoring_area', 'Anshi Range'));
    await store.saveBoundary(boundary('b_lease', 'mining_lease', 'Lease ML-42'));
    const scan = buildScanDeps({ store, cache: new MemorySharedCache(), publish: async () => {}, http: { get: vi.fn(), post: vi.fn() } as any });
    const legal = await scan.context.userBoundaries!(ringsBBox([ring]));
    expect(legal.map((b) => b.kind)).toEqual(['mining_lease']);
  });

  describe('as an Autopilot target', () => {
    let server: Server | undefined;
    afterEach(() => server?.close());
    it('plans an uploaded division/range; refuses other boundary kinds', async () => {
      const store = new MemoryStore();
      await store.saveBoundary(boundary('b_range', 'monitoring_area', 'Anshi Range'));
      await store.saveBoundary(boundary('b_lease', 'mining_lease', 'Lease ML-42'));
      const fetchRasters = async (bbox: BBox) => [{ bbox, width: 50, height: 50, values: new Uint8Array(2500).fill(10), source: 'ESA WorldCover 2021' }];
      server = createApp({ store, producer: { send: vi.fn(async () => {}) }, auth: { pin: null, secret: 'x' }, routes: [autopilotRoutes({ store, producer: { send: vi.fn(async () => {}) }, fetchRasters })] }).listen(0);
      await new Promise((r) => server!.once('listening', r));
      const post = (body: unknown) => fetch(`http://127.0.0.1:${(server!.address() as any).port}/api/autopilot/plan`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      const ok = await post({ boundaryId: 'b_range' });
      expect(ok.status).toBe(200);
      expect((await ok.json()).district).toMatchObject({ id: 'boundary-b_range', name: 'Anshi Range' });
      expect((await post({ boundaryId: 'b_lease' })).status).toBe(400);
      expect((await post({ boundaryId: 'b_nope' })).status).toBe(404);
    });
  });
});
