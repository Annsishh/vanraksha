import { describe, it, expect, vi } from 'vitest';
import { dueForRescan, rescanSweep, fireSweep, fireEventFor, jobFor } from '../backend/scheduler';
import { MemoryStore, type WatchEntry } from '../backend/store';
import type { FireResult } from '../backend/sources/firms';

const NOW = new Date('2026-12-04T12:00:00Z');
const w = (id: string, over: Partial<WatchEntry> = {}): WatchEntry => ({
  aoi_id: id, userId: 'u1', name: id, coords: { lat: 12.5, lng: 75.8 }, createdAt: '2026-12-01T00:00:00Z', ...over,
});

describe('dueForRescan', () => {
  it('picks never-scanned and stale watches, skips fresh and in-progress ones', () => {
    const watches = [
      w('never'),
      w('stale', { lastScanAt: '2026-12-03T11:00:00Z', lastStatus: 'done' }),
      w('fresh', { lastScanAt: '2026-12-04T06:00:00Z', lastStatus: 'done' }),
      w('busy', { lastStatus: 'processing' }),
    ];
    expect(dueForRescan(watches, NOW, 24).map((x) => x.aoi_id)).toEqual(['never', 'stale']);
  });
});

describe('rescanSweep', () => {
  it('queues a job per due watch and survives one failing enqueue', async () => {
    const store = new MemoryStore();
    await store.saveWatch(w('a'));
    await store.saveWatch(w('b'));
    const enqueue = vi.fn(async (job: any) => { if (job.aoi_id === 'a') throw new Error('kafka down'); });
    const queued = await rescanSweep({ store, enqueue, now: NOW });
    expect(queued).toEqual(['b']);
    expect(enqueue).toHaveBeenCalledWith({ ...jobFor(w('b'), 'x'), jobId: expect.stringMatching(/^b:/) });
  });
});

const fires = (n: number): FireResult => ({
  enabled: true, days: 7, radiusKm: 10, source: 'FIRMS',
  hotspots: Array.from({ length: n }, (_, i) => ({ lat: 12.5, lng: 75.8, date: `2026-12-0${i + 1}`, time: '0800', confidence: 'h', frp: 3, distanceKm: 1 + i })),
});

describe('fire sweep', () => {
  it('builds a fire event keyed on the latest hotspot date (shared with scan-time alerts)', () => {
    const e = fireEventFor(w('a', { state: 'Karnataka' }), fires(2), NOW)!;
    expect(e.dedupKey).toBe('a:fire:2026-12-02');
    expect(e.title).toBe('Fire detected near a, Karnataka');
    expect(e.severity).toBe('high');
    expect(fireEventFor(w('a', { protected: true }), fires(1), NOW)!.severity).toBe('critical');
    expect(fireEventFor(w('a'), fires(0), NOW)).toBeNull();
  });

  it('publishes events for watches with fires, and stops when FIRMS is disabled', async () => {
    const store = new MemoryStore();
    await store.saveWatch(w('a'));
    await store.saveWatch(w('b'));
    const publish = vi.fn(async () => {});
    const events = await fireSweep({ store, getFires: async () => fires(1), publish, now: NOW });
    expect(events).toHaveLength(2);

    const getFires = vi.fn(async (): Promise<FireResult> => ({ ...fires(0), enabled: false }));
    expect(await fireSweep({ store, getFires, publish })).toEqual([]);
    expect(getFires).toHaveBeenCalledTimes(1);
  });
});
