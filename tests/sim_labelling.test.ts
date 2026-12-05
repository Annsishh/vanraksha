import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { processMonitoringJob, type AreaRecord } from '../backend/pipeline';
import { evaluateScan } from '../backend/alerts/evaluate';
import { formatText } from '../backend/alerts/channels';
import { voiceScript, sampleEvent, LANGUAGES } from '../backend/alerts/i18n';
import { isModelAlert, computeAccuracy } from '../backend/analysis/accuracy';
import { dueForRescan, rescanSweep, fireSweep } from '../backend/scheduler';
import { dueForEscalation, rangerSummary } from '../backend/ranger';
import { reportProgress } from '../backend/citizen';
import { createApp, buildDashboard, type AppDeps } from '../backend/app';
import { MemoryStore, type AlertEvent, type WatchEntry } from '../backend/store';
import type { TimeseriesResult } from '../backend/data_fetcher/sentinel_fetcher';

// ---------------------------------------------------------------------------
// Simulated alerts must be unmistakable: [SIMULATION] in every channel and
// language (voice included), never counted as model alerts, never escalated,
// and simulated watches are never rescanned with real imagery.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const coords = { lat: 11.083, lng: 76.442 };

const simAlert = (id: string, extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id, aoi_id: 'sim_1', type: 'likely_illegal', severity: 'critical', title: 'Likely illegal clearing — SIM · Silent Valley',
  message: '1.6 ha cleared', coords, name: 'SIM · Silent Valley', dedupKey: id, createdAt: '2026-12-05T09:00:00Z',
  params: { where: 'SIM · Silent Valley', ha: 1.6 }, simulation: true, ...extra,
});
const realAlert = (id: string): AlertEvent => ({ ...simAlert(id), aoi_id: 'aoi_real', simulation: undefined });
const watch = (id: string, extra: Partial<WatchEntry> = {}): WatchEntry =>
  ({ aoi_id: id, userId: 'u', name: id, coords, createdAt: '2026-11-01T00:00:00Z', ...extra });

describe('simulation flag flows from the job to the alert', () => {
  it('processMonitoringJob copies job.simulation onto the record', async () => {
    const series: TimeseriesResult = {
      satellite: 'Simulation', bbox: { minLng: 76.43, minLat: 11.07, maxLng: 76.45, maxLat: 11.09 },
      extentKm: { width: 1.28, height: 1.28 }, imageSize: 512, windows: [],
    };
    const writes: AreaRecord[] = [];
    const rec = await processMonitoringJob({ aoi_id: 'sim_1', coords, simulation: true }, {
      fetchTimeseries: async () => series, detect: async () => [],
      store: { setAreaHistory: async (_id, r) => { writes.push(r); } },
    });
    expect(rec.simulation).toBe(true);
    expect(writes.every((w) => w.simulation)).toBe(true);
  });

  it('evaluateScan marks every event of a simulated record', () => {
    const record: AreaRecord = {
      aoi_id: 'sim_1', status: 'done', coords, name: 'SIM · Silent Valley', simulation: true, priority: 'critical',
      legal: { verdict: 'likely_illegal', headline: '1.6 ha cleared inside Western Ghats', reasons: [] } as any,
      protectedAreas: [{ name: 'Western Ghats', kind: 'World Heritage Site', strict: true }],
      updatedAt: NOW.toISOString(),
    };
    const events = evaluateScan(record, { latestArea: null, lastSummary: null }, { now: NOW });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => e.simulation === true)).toBe(true);
    const real = evaluateScan({ ...record, simulation: undefined }, { latestArea: null, lastSummary: null }, { now: NOW });
    expect(real.every((e) => !e.simulation)).toBe(true);
  });
});

describe('[SIMULATION] label in every channel and language', () => {
  for (const lang of LANGUAGES) {
    it(`text alerts (${lang}) start with [SIMULATION]`, () => {
      const e = { ...sampleEvent('likely_illegal', NOW), test: undefined, simulation: true };
      const text = formatText(e, false, lang);
      expect(text.split('\n')[0]).toContain('[SIMULATION]');
      expect(formatText({ ...e, simulation: undefined }, false, lang)).not.toContain('[SIMULATION]');
      expect(formatText(e, true, lang).split('\n')[0]).toContain('[SIMULATION]');
    });

    it(`the voice call (${lang}) says it is a simulation first`, () => {
      const e = { ...sampleEvent('likely_illegal', NOW), test: undefined, simulation: true };
      const script = voiceScript(e, lang);
      const plain = voiceScript({ ...e, simulation: undefined }, lang);
      expect(script).not.toBe(plain);
      expect(script.length).toBeGreaterThan(plain.length);
      if (lang === 'en') expect(script).toMatch(/^.{0,80}simulation/i);
    });
  }
});

describe('simulated alerts stay out of statistics and escalation', () => {
  it('isModelAlert and accuracy ignore them', () => {
    expect(isModelAlert(simAlert('s1'))).toBe(false);
    expect(isModelAlert(realAlert('r1'))).toBe(true);
    const acc = computeAccuracy([simAlert('s1'), realAlert('r1')], [
      { targetId: 's1', kind: 'alert', verdict: 'false_alarm', at: NOW.toISOString() },
      { targetId: 'r1', kind: 'alert', verdict: 'confirmed', at: NOW.toISOString() },
    ], []);
    expect(acc.precision).toBe(1);
    expect(acc.alerts.verified).toBe(1);
  });

  it('are never escalated (no senior-group post, no voice call)', () => {
    const due = dueForEscalation([simAlert('s1'), realAlert('r1')], [], [], [], NOW, 30);
    expect(due.map((a) => a.id)).toEqual(['r1']);
    const s = rangerSummary({ alerts: [simAlert('s1')], acks: [], escalations: [], verifications: [], reports: [], now: NOW });
    expect(s.queue[0].overdue).toBe(false);
  });

  it('are not linked to citizen reports', () => {
    const p = reportProgress({
      id: 'rpt_1', coords, category: 'logging', note: '', photoMime: null, createdAt: '2026-12-05T08:00:00Z', nearbyAois: [], locationSource: 'map',
    }, undefined, [simAlert('s1')], new Map());
    expect(p.status).toBe('received');
  });

  it('dashboard totals leave out simulated watches and alerts', () => {
    const d = buildDashboard([watch('sim_1', { simulation: true, lastPriority: 'critical', lastLostSqKm: 0.016 }), watch('aoi_1', { lastPriority: 'low' })], 1, 0);
    expect(d.totals.watched).toBe(1);
    expect(d.byPriority.critical).toBe(0);
    expect(d.points.map((p) => p.aoi_id)).toEqual(['aoi_1']);
  });
});

describe('simulated watches are never rescanned with real imagery', () => {
  it('dueForRescan, rescanSweep and fireSweep skip them', async () => {
    const watches = [watch('sim_1', { simulation: true }), watch('aoi_1')];
    expect(dueForRescan(watches, NOW).map((w) => w.aoi_id)).toEqual(['aoi_1']);
    const store = new MemoryStore();
    for (const w of watches) await store.saveWatch(w);
    const enqueue = vi.fn(async () => {});
    expect(await rescanSweep({ store, enqueue, now: NOW })).toEqual(['aoi_1']);
    const getFires = vi.fn(async () => ({ enabled: true, radiusKm: 5, days: 1, hotspots: [] } as any));
    await fireSweep({ store, getFires, publish: async () => {}, now: NOW });
    expect(getFires).toHaveBeenCalledTimes(1);
  });

  describe('API', () => {
    let server: Server | undefined;
    afterEach(() => server?.close());
    async function start(overrides: Partial<AppDeps> = {}) {
      const store = new MemoryStore(() => NOW.getTime());
      const send = vi.fn(async () => {});
      server = createApp({ store, producer: { send }, now: () => NOW, auth: { pin: null, secret: 'x' }, ...overrides }).listen(0);
      await new Promise((r) => server!.once('listening', r));
      const base = `http://127.0.0.1:${(server!.address() as any).port}`;
      return { store, send, call: (p: string, init?: RequestInit) => fetch(`${base}${p}`, init) };
    }

    it('refuses a real rescan of a simulated watch (409)', async () => {
      const { store, send, call } = await start();
      await store.saveWatch(watch('sim_1', { simulation: true }));
      const res = await call('/api/watches/sim_1/rescan', { method: 'POST' });
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/simulat/i);
      expect(send).not.toHaveBeenCalled();
    });

    it('/api/stats and /api/dashboard do not count simulated alerts or watches', async () => {
      const { store, call } = await start();
      await store.saveWatch(watch('sim_1', { simulation: true, lastScanAt: NOW.toISOString(), lastPriority: 'critical' }));
      await store.pushAlert({ ...simAlert('s1'), createdAt: NOW.toISOString() });
      const stats = await (await call('/api/stats')).json();
      expect(stats.alerts7d).toBe(0);
      expect(stats.watched).toBe(0);
      expect(stats.featured).toBeNull();
      const dash = await (await call('/api/dashboard')).json();
      expect(dash.totals.alerts).toBe(0);
      expect(dash.totals.watched).toBe(0);
    });
  });
});
