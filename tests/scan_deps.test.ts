import { describe, it, expect, vi } from 'vitest';
import { buildScanDeps } from '../backend/scan_deps';
import { MemorySharedCache } from '../backend/distributed/shared_cache';
import { MemoryStore, type AlertEvent } from '../backend/store';
import type { AreaRecord } from '../backend/pipeline';

// ---------------------------------------------------------------------------
// The real scan dependencies are built in one factory, shared by the Kafka
// scan worker (server.ts) and the forest simulator (which swaps the imagery
// sources but keeps the real context, legal boundaries and alerting).
// ---------------------------------------------------------------------------

const offline = { get: vi.fn(async () => { throw new Error('offline'); }), post: vi.fn(async () => { throw new Error('offline'); }) };

function build() {
  const store = new MemoryStore();
  const published: AlertEvent[] = [];
  const scan = buildScanDeps({ store, cache: new MemorySharedCache(), publish: async (e) => { published.push(e); }, http: offline as any });
  return { store, published, scan };
}

describe('buildScanDeps', () => {
  it('wires every imagery source and every context source for the pipeline', () => {
    const { scan } = build();
    const d = scan.pipelineDeps();
    for (const k of ['fetchTimeseries', 'detect', 'fetchBands', 'fetchRecentPair', 'fetchRadar', 'fetchLandcover', 'fetchNdviSeries', 'fetchBiomass', 'previousLoss', 'onProgress', 'afterScan'] as const) {
      expect(typeof d[k], k).toBe('function');
    }
    expect(d.bandSizePx).toBe(128);
    for (const k of ['isro', 'protectedAreas', 'osm', 'fires', 'terrain', 'rainfall', 'exposure', 'elevations', 'protectedBoundaries', 'userBoundaries'] as const) {
      expect(typeof d.context![k], k).toBe('function');
    }
    expect(typeof scan.ctx.coverAt).toBe('function');
    expect(typeof scan.ctx.stateAt).toBe('function');
  });

  it('afterScan records the scan metric and publishes the alerts it raises', async () => {
    const { store, published, scan } = build();
    const record: AreaRecord = {
      aoi_id: 'aoi_1', status: 'done', coords: { lat: 15, lng: 76 }, name: 'Sandur', priority: 'high',
      legal: { verdict: 'likely_illegal', headline: '2 ha cleared inside X', reasons: [] } as any,
      timings: { total: 4200 }, updatedAt: '2026-12-05T00:00:00Z',
    };
    const events = await scan.afterScan(record, Date.now());
    expect(events.map((e) => e.type)).toContain('likely_illegal');
    expect(published.map((e) => e.id)).toEqual(events.map((e) => e.id));
    expect((await store.listScanMetrics()).map((m) => m.ms)).toEqual([4200]);
    expect((await store.getCounters()).scans_done).toBe(1);
  });

  it('keeps simulated scans out of the System page metrics', async () => {
    const { store, published, scan } = build();
    const events = await scan.afterScan({
      aoi_id: 'sim_1', status: 'done', coords: { lat: 11, lng: 76 }, simulation: true, priority: 'critical',
      legal: { verdict: 'likely_illegal', headline: 'x', reasons: [] } as any, updatedAt: '2026-12-05T00:00:00Z',
    }, Date.now());
    expect(events.length).toBeGreaterThan(0);
    expect(published.every((e) => e.simulation)).toBe(true);
    expect(await store.listScanMetrics()).toEqual([]);
  });
});
