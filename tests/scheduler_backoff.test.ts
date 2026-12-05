import { describe, it, expect } from 'vitest';
import { dueForRescan, retryDelayMs, rescanSweep, STALE_JOB_MINUTES } from '../backend/scheduler';
import { onScanComplete } from '../backend/alerts/evaluate';
import { MemoryStore, type WatchEntry } from '../backend/store';
import { processMonitoringJob } from '../backend/pipeline';

const NOW = new Date('2026-12-04T12:00:00Z');
const w = (id: string, extra: Partial<WatchEntry> = {}): WatchEntry => ({
  aoi_id: id, userId: 'u', name: id, coords: { lat: 15, lng: 76 }, createdAt: '2026-12-01T00:00:00Z', ...extra,
});
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60e3).toISOString();

describe('rescan backoff (regression: failed scans requeued every 15 min forever)', () => {
  it('retry delay doubles per consecutive failure and is capped at the interval', () => {
    expect(retryDelayMs(1, 24)).toBe(30 * 60e3);
    expect(retryDelayMs(2, 24)).toBe(60 * 60e3);
    expect(retryDelayMs(3, 24)).toBe(120 * 60e3);
    expect(retryDelayMs(20, 24)).toBe(24 * 3600e3);
  });

  it('does not requeue a failed scan before its backoff expires', () => {
    const watches = [
      w('failed_recent', { lastStatus: 'failed', failures: 2, lastAttemptAt: minsAgo(20) }),   // needs 60 min
      w('failed_due', { lastStatus: 'failed', failures: 1, lastAttemptAt: minsAgo(31) }),      // needs 30 min
    ];
    expect(dueForRescan(watches, NOW, 24).map((x) => x.aoi_id)).toEqual(['failed_due']);
  });

  it('skips queued jobs until they are stale, then requeues them', () => {
    const watches = [
      w('queued_fresh', { lastStatus: 'queued', lastQueuedAt: minsAgo(10) }),
      w('queued_stale', { lastStatus: 'queued', lastQueuedAt: minsAgo(STALE_JOB_MINUTES + 1) }),
    ];
    expect(dueForRescan(watches, NOW, 24).map((x) => x.aoi_id)).toEqual(['queued_stale']);
  });

  it('rescanSweep marks a watch queued, so the next tick does not queue it again', async () => {
    const store = new MemoryStore();
    await store.saveWatch(w('a'));
    const sent: string[] = [];
    const enqueue = async (job: { aoi_id: string }) => { sent.push(job.aoi_id); };
    await rescanSweep({ store, enqueue, now: NOW });
    await rescanSweep({ store, enqueue, now: new Date(NOW.getTime() + 15 * 60e3) });
    expect(sent).toEqual(['a']);
    expect((await store.getWatch('a'))!.lastStatus).toBe('queued');
  });

  it('a failed scan updates the watch (failures, error, attempt time); a good one resets it', async () => {
    const store = new MemoryStore();
    await store.saveWatch(w('a', { lastStatus: 'queued', lastQueuedAt: minsAgo(1) }));
    const deps = { store, publisher: { publish: async () => {} }, now: () => NOW };
    await onScanComplete({ aoi_id: 'a', status: 'failed', error: 'no clear image', updatedAt: NOW.toISOString() }, deps);
    await onScanComplete({ aoi_id: 'a', status: 'failed', error: 'no clear image', updatedAt: NOW.toISOString() }, deps);
    let watch = (await store.getWatch('a'))!;
    expect(watch).toMatchObject({ lastStatus: 'failed', failures: 2, lastError: 'no clear image', lastAttemptAt: NOW.toISOString() });

    await onScanComplete({ aoi_id: 'a', status: 'done', coords: { lat: 15, lng: 76 }, updatedAt: NOW.toISOString() }, deps);
    watch = (await store.getWatch('a'))!;
    expect(watch.failures).toBe(0);
    expect(watch.lastStatus).toBe('done');
  });

  it('the pipeline calls afterScan on failure too', async () => {
    const seen: string[] = [];
    await processMonitoringJob({ aoi_id: 'x', coords: { lat: 1, lng: 1 } }, {
      fetchTimeseries: async () => { throw new Error('boom'); },
      detect: async () => [],
      store: { setAreaHistory: async () => {} },
      afterScan: async (r) => { seen.push(r.status); },
    });
    expect(seen).toEqual(['failed']);
  });
});
