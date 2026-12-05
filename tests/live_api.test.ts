import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp, type AppDeps } from '../backend/app';
import { MemoryStore, type AlertEvent, type CitizenReport, type ScanMetric, type ScanSummary } from '../backend/store';
import { authConfig, issueToken, verifyToken, LoginLimiter } from '../backend/auth';
import { computeAccuracy } from '../backend/analysis/accuracy';
import { summarizeMetrics, dashboardSeries } from '../backend/analysis/insights';
import { parseFirmsCsv, clusterFires, getHotspots } from '../backend/sources/hotspots';
import { computeLag } from '../backend/distributed/kafka_wrapper';

let server: Server | undefined;
afterEach(() => server?.close());

const NOW = new Date('2026-12-04T12:00:00Z');

async function start(overrides: Partial<AppDeps> = {}) {
  const store = new MemoryStore(() => NOW.getTime());
  const deps: AppDeps = { store, producer: { send: vi.fn(async () => {}) }, now: () => NOW, ...overrides };
  server = createApp(deps).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const port = (server!.address() as any).port;
  const base = `http://127.0.0.1:${port}`;
  const call = (path: string, init?: RequestInit) => fetch(`${base}${path}`, init);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { store, call, post, base };
}

const alert = (id: string, extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id, aoi_id: 'aoi_1', type: 'growth', severity: 'high', title: 't', message: 'm', coords: { lat: 1, lng: 1 },
  name: 'n', dedupKey: id, createdAt: '2026-12-01T00:00:00Z', ...extra,
});
const report = (id: string, extra: Partial<CitizenReport> = {}): CitizenReport => ({
  id, coords: { lat: 1, lng: 1 }, category: 'logging', note: '', photoMime: null, createdAt: '2026-12-02T00:00:00Z',
  nearbyAois: ['aoi_1'], locationSource: 'map', ...extra,
});

describe('auth tokens', () => {
  const cfg = { pin: '4821', secret: 's3cret' };
  it('issues tokens that verify, and rejects tampered or expired ones', () => {
    const { token } = issueToken(cfg, NOW.getTime());
    expect(verifyToken(cfg, token, NOW.getTime())).toBe('officer');
    expect(verifyToken(cfg, token.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')), NOW.getTime())).toBeNull();
    expect(verifyToken({ ...cfg, secret: 'other' }, token, NOW.getTime())).toBeNull();
    expect(verifyToken(cfg, token, NOW.getTime() + 13 * 3600e3)).toBeNull();
  });

  it('limits failed logins per minute', () => {
    let t = 0;
    const l = new LoginLimiter(2, () => t);
    l.fail('ip'); l.fail('ip');
    expect(l.blocked('ip')).toBe(true);
    t = 61e3;
    expect(l.blocked('ip')).toBe(false);
  });

  it('reads OFFICER_PIN from the environment', () => {
    expect(authConfig({ OFFICER_PIN: ' 1234 ' } as any).pin).toBe('1234');
    expect(authConfig({} as any).pin).toBeNull();
  });
});

describe('officer-only API actions', () => {
  it('blocks deletes and verification without a token once a PIN is set; allows them after login', async () => {
    const { store, call, post } = await start({ auth: { pin: '4821', secret: 'x' } });
    await store.saveWatch({ aoi_id: 'aoi_1', userId: 'u', name: 'n', coords: { lat: 1, lng: 1 }, createdAt: '' });
    await store.pushAlert(alert('alt_1'));

    expect((await call('/api/watches/aoi_1', { method: 'DELETE' })).status).toBe(401);
    expect((await post('/api/alerts/alt_1/verify', { verdict: 'confirmed' })).status).toBe(401);
    expect((await post('/api/auth/login', { pin: '0000' })).status).toBe(401);

    const { token } = await (await post('/api/auth/login', { pin: '4821' })).json();
    const h = { Authorization: `Bearer ${token}` };
    expect(await (await call('/api/auth/me', { headers: h })).json()).toEqual({ role: 'officer', open: false });
    expect((await post('/api/alerts/alt_1/verify', { verdict: 'confirmed', by: 'RFO Sandur' }, h)).status).toBe(200);
    expect((await call('/api/watches/aoi_1', { method: 'DELETE', headers: h })).status).toBe(200);
  });

  it('checks token expiry on the app clock, not the wall clock', async () => {
    // Issued and checked on the same (fake) clock: valid now, expired 13 h later — whatever today's real date is
    let t = new Date('2020-01-01T00:00:00Z');
    const { call, post } = await start({ auth: { pin: '4821', secret: 'x' }, now: () => t });
    const { token } = await (await post('/api/auth/login', { pin: '4821' })).json();
    const h = { Authorization: `Bearer ${token}` };
    expect((await (await call('/api/auth/me', { headers: h })).json()).role).toBe('officer');
    t = new Date(t.getTime() + 13 * 3600e3);
    expect((await (await call('/api/auth/me', { headers: h })).json()).role).toBe('citizen');
  });

  it('stays open (development) when no PIN is configured', async () => {
    const { call } = await start({ auth: { pin: null, secret: 'x' } });
    expect(await (await call('/api/auth/me')).json()).toEqual({ role: 'officer', open: true });
  });
});

describe('field verification and measured accuracy', () => {
  it('validates the verdict and the target', async () => {
    const { store, post } = await start({ auth: { pin: null, secret: 'x' } });
    await store.pushAlert(alert('alt_1'));
    expect((await post('/api/alerts/alt_1/verify', { verdict: 'maybe' })).status).toBe(400);
    expect((await post('/api/alerts/nope/verify', { verdict: 'confirmed' })).status).toBe(404);
  });

  it('precision from verified alerts, recall from confirmed ground reports', () => {
    const alerts = [alert('a1'), alert('a2'), alert('a3'), alert('a4', { aoi_id: 'aoi_2' }), alert('t', { test: true })];
    const verifications = [
      { targetId: 'a1', kind: 'alert' as const, verdict: 'confirmed' as const, at: '2026-12-02T00:00:00Z' },
      { targetId: 'a2', kind: 'alert' as const, verdict: 'confirmed' as const, at: '2026-12-02T00:00:00Z' },
      { targetId: 'a3', kind: 'alert' as const, verdict: 'false_alarm' as const, at: '2026-12-03T00:00:00Z' },
      { targetId: 'r1', kind: 'report' as const, verdict: 'confirmed' as const, at: '2026-12-03T00:00:00Z' },
      { targetId: 'r2', kind: 'report' as const, verdict: 'confirmed' as const, at: '2026-12-03T00:00:00Z' },
    ];
    const reports = [report('r1'), report('r2', { nearbyAois: ['aoi_9'] }), report('r3')];
    const acc = computeAccuracy(alerts, verifications, reports);
    expect(acc.precision).toBeCloseTo(2 / 3);
    expect(acc.reports).toEqual({ confirmed: 2, detected: 1, missed: 1 });
    expect(acc.recall).toBeCloseTo(0.5);
    expect(acc.f1).toBeCloseTo((2 * (2 / 3) * 0.5) / (2 / 3 + 0.5));
    expect(acc.alerts.pending).toBe(1);                 // a4; the test alert is ignored
    expect(acc.missedReports.map((r) => r.id)).toEqual(['r2']);
    expect(acc.byType[0]).toMatchObject({ type: 'growth', confirmed: 2, falseAlarms: 1 });
  });

  it('reports no precision until something is verified (no made-up numbers)', () => {
    expect(computeAccuracy([alert('a')], [], []).precision).toBeNull();
  });

  it('/api/accuracy and /api/alerts reflect a verification immediately', async () => {
    const { store, call, post } = await start({ auth: { pin: null, secret: 'x' } });
    await store.pushAlert(alert('alt_1'));
    await post('/api/alerts/alt_1/verify', { verdict: 'false_alarm', note: 'Plantation harvest' });
    expect((await (await call('/api/accuracy')).json()).alerts.falseAlarms).toBe(1);
    expect((await (await call('/api/alerts')).json())[0].verification).toMatchObject({ verdict: 'false_alarm', note: 'Plantation harvest' });
  });
});

describe('live updates over Server-Sent Events', () => {
  it('streams alerts and scan progress as they happen', async () => {
    const { store, base } = await start();
    const controller = new AbortController();
    const res = await fetch(`${base}/api/stream`, { signal: controller.signal });
    expect(res.headers.get('content-type')).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    let text = '';
    const read = async (until: RegExp) => {
      while (!until.test(text)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await read(/event: hello/);
    await store.pushAlert(alert('alt_live'));
    await store.publishLive({ type: 'scan', aoi_id: 'aoi_1', status: 'processing', progress: { stage: 'YOLOv11 segmentation', step: 2, total: 5 }, at: '' });
    await read(/event: scan/);
    expect(text).toMatch(/event: alert\ndata: .*alt_live/);
    expect(text).toMatch(/YOLOv11 segmentation/);
    controller.abort();
  });

  it('MemoryStore emits scan, watch and report events on writes', async () => {
    const store = new MemoryStore();
    const seen: string[] = [];
    const off = store.subscribeLive((e) => seen.push(e.type));
    await store.setAreaHistory('a', { aoi_id: 'a', status: 'done', updatedAt: '' });
    await store.saveWatch({ aoi_id: 'a', userId: 'u', name: 'n', coords: { lat: 1, lng: 1 }, createdAt: '' });
    await store.saveReport(report('r'), null);
    off();
    await store.setAreaHistory('a', { aoi_id: 'a', status: 'done', updatedAt: '' });
    expect(seen).toEqual(['scan', 'watch', 'report']);
  });
});

describe('live numbers and chart series', () => {
  it('/api/stats is computed from the watchlist, metrics and alerts (nothing hard-coded)', async () => {
    const { store, call } = await start();
    const empty = await (await call('/api/stats')).json();
    expect(empty).toMatchObject({ watched: 0, featured: null, precision: null, medianScanSec: null });

    await store.saveWatch({ aoi_id: 'a', userId: 'u', name: 'Sandur', coords: { lat: 15, lng: 76 }, createdAt: '', state: 'Karnataka',
      lastScanAt: '2026-12-04T10:00:00Z', lastPriority: 'high', lastLostSqKm: 0.04, lastCo2Tonnes: 500, lastDrivers: ['mining'] });
    await store.saveWatch({ aoi_id: 'b', userId: 'u', name: 'Quiet', coords: { lat: 13, lng: 75 }, createdAt: '', lastScanAt: '2026-12-04T10:00:00Z', lastPriority: 'low' });
    await store.recordScanMetric({ aoi_id: 'a', at: '2026-12-04T10:00:00Z', status: 'done', ms: 8000 });
    await store.recordScanMetric({ aoi_id: 'b', at: '2026-12-04T11:00:00Z', status: 'done', ms: 12000 });
    const s = await (await call('/api/stats')).json();
    expect(s).toMatchObject({ watched: 2, scans24h: 2, medianScanSec: 10, lostHa: 4, co2Tonnes: 500, atRisk: 1, states: 1 });
    expect(s.featured).toMatchObject({ aoi_id: 'a', name: 'Sandur', priority: 'high', drivers: ['mining'] });
  });

  it('summarizeMetrics: percentiles, stage means, hourly throughput, failure rate', () => {
    const m: ScanMetric[] = [
      { aoi_id: 'a', at: '2026-12-04T11:30:00Z', status: 'done', ms: 10000, timings: { imagery: 4000, yolo: 3000, total: 10000 } },
      { aoi_id: 'b', at: '2026-12-04T11:10:00Z', status: 'done', ms: 20000, timings: { imagery: 6000, yolo: 5000, total: 20000 } },
      { aoi_id: 'c', at: '2026-12-04T09:00:00Z', status: 'failed', ms: 3000 },
      { aoi_id: 'd', at: '2026-12-01T09:00:00Z', status: 'done', ms: 30000 },
    ];
    const s = summarizeMetrics(m, NOW);
    expect(s.scans24h).toBe(3);
    expect(s.failureRate).toBeCloseTo(1 / 3);
    expect(s.p50Ms).toBe(20000);
    expect(s.stageMs).toEqual([{ stage: 'imagery', ms: 5000 }, { stage: 'yolo', ms: 4000 }]);
    expect(s.throughput).toHaveLength(24);
    expect(s.throughput.at(-2)).toMatchObject({ done: 2, failed: 0 }); // 11:00–12:00; the last bucket is the current hour
  });

  it('dashboardSeries carries each area\'s latest loss forward and counts alerts by severity per day', () => {
    const sum = (at: string, lostSqKm: number): ScanSummary => ({ at, sceneDate: null, areas: [], lostSqKm, trend: 'stable', priority: 'low', drivers: [], co2Tonnes: lostSqKm * 1000, fireCount: 0, confidence: 70 });
    const series = dashboardSeries(new Map([
      ['a', [sum('2026-12-02T10:00:00Z', 0.02), sum('2026-12-04T10:00:00Z', 0.05)]],
      ['b', [sum('2026-12-03T10:00:00Z', 0.01)]],
    ]), [alert('x', { createdAt: '2026-12-03T05:00:00Z', severity: 'critical' })], NOW, 7);
    const day = (d: string) => series.days.find((x) => x.date === d)!;
    expect(series.days).toHaveLength(7);
    expect(day('2026-12-01').trackedLossHa).toBe(0);
    expect(day('2026-12-02').trackedLossHa).toBe(2);
    expect(day('2026-12-03').trackedLossHa).toBe(3);
    expect(day('2026-12-04').trackedLossHa).toBe(6);
    expect(day('2026-12-03').alerts.critical).toBe(1);
    expect(day('2026-12-04')).toMatchObject({ scans: 1, confidence: 70 });
  });
});

describe('live hotspots', () => {
  const csv = [
    'latitude,longitude,bright_ti4,scan,track,acq_date,acq_time,satellite,confidence,version,bright_ti5,frp,daynight',
    '30.71,75.81,330,0.4,0.4,2026-12-04,0812,N20,n,2.0NRT,290,12.5,D',
    '30.72,75.82,331,0.4,0.4,2026-12-04,0812,N20,n,2.0NRT,290,10.0,D',
    '21.40,81.10,340,0.4,0.4,2026-12-04,0745,N20,h,2.0NRT,290,40.0,D',
    '21.41,81.11,330,0.4,0.4,2026-12-04,0745,N20,l,2.0NRT,290,99.0,D',
    '18.02,54.56,307,0.4,0.4,2026-12-04,0002,N20,n,2.0NRT,291,20.8,N',
  ].join('\n');

  it('parses FIRMS CSV and clusters detections, dropping low-confidence pixels', () => {
    const fires = parseFirmsCsv(csv);
    expect(fires).toHaveLength(5);
    const clusters = clusterFires(fires.filter((f) => f.lng > 68));
    expect(clusters.map((c) => c.detections)).toEqual([1, 2]);
    expect(clusters[0].frpMw).toBe(40);
  });

  it('puts forest fires first, counts farm-fire clusters and drops points outside India', async () => {
    const feed = await getHotspots({
      http: { get: vi.fn(async () => ({ data: csv })), post: vi.fn() },
      coverAt: async (c) => (c.lat > 30 ? { label: 'Crops', kind: 'agri_urban' } : { label: 'Trees', kind: 'forest' }),
      stateAt: async (c) => (c.lat > 30 ? 'Punjab' : 'Chhattisgarh'),
      now: () => NOW,
    });
    expect(feed.totalDetections).toBe(5);
    expect(feed.indiaDetections).toBe(4);
    expect(feed.hotspots.map((h) => [h.state, h.forest])).toEqual([['Chhattisgarh', true], ['Punjab', false]]);
    expect(feed.farmFireClusters).toBe(1);
  });
});

describe('Kafka consumer lag', () => {
  it('lag = high watermark − committed offset; uncommitted partitions count from the low watermark', () => {
    const lag = computeLag('t', 'g', [
      { partition: 0, high: '120', low: '0' },
      { partition: 1, high: '50', low: '10' },
    ], [{ partition: 0, offset: '115' }, { partition: 1, offset: '-1' }]);
    expect(lag.partitions.map((p) => p.lag)).toEqual([5, 40]);
    expect(lag.lag).toBe(45);
    expect(lag.produced).toBe(170);
  });
});
