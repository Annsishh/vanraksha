import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { readFileSync } from 'fs';
import path from 'path';
import vm from 'vm';
import express from 'express';
import { IDBFactory } from 'fake-indexeddb';
import { createApp, type AppDeps } from '../backend/app';
import { MemoryStore, type AlertEvent, type WatchEntry } from '../backend/store';
import { handleAlertEvent } from '../backend/alerts/notifier';
import { buildFieldCheckAlert, parseSeverity } from '../backend/alerts/dispatch';
import { localize, voiceScript } from '../backend/alerts/i18n';
import { computeAccuracy, isModelAlert } from '../backend/analysis/accuracy';
import { mountFieldAppStatic, devAllowedHosts, lanAddresses } from '../backend/field_app';
import {
  distanceM, bearingDeg, formatDistance, compassPoint, relativeBearing, headingFromOrientation, mapsLinks, formatCoords,
} from '../mobile-app/src/lib/geo';
import { mergeAlerts, arrivedIds, applyVerification, partitionAlerts, ago } from '../mobile-app/src/lib/alerts';
import { MemoryKV, IdbKV } from '../mobile-app/src/lib/kv';
import { enqueueCheck, flushOutbox, pendingChecks, failedChecks, classifyStatus, type PendingCheck, type SendResult } from '../mobile-app/src/lib/outbox';

// ---------------------------------------------------------------------------
// Ranger phone app (mobile-app/) and the dashboard → phone dispatch path.
// ---------------------------------------------------------------------------

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

const NOW = new Date('2026-12-04T12:00:00Z');
const EVENTS = 'test.deforestation-events';

const watch = (id: string, lat: number, lng: number, name = 'Sandur east'): WatchEntry =>
  ({ aoi_id: id, userId: 'u', name, coords: { lat, lng }, createdAt: NOW.toISOString() });

const alertAt = (id: string, createdAt: string, extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id, aoi_id: 'aoi_x', type: 'growth', severity: 'high', title: id, message: 'm', coords: { lat: 15, lng: 76 },
  name: 'n', dedupKey: id, createdAt, ...extra,
});

async function start(overrides: Partial<AppDeps> = {}) {
  const store = new MemoryStore(() => NOW.getTime());
  const send = vi.fn(async (_m: any, _t?: string) => {});
  const deps: AppDeps = { store, producer: { send }, eventsTopic: EVENTS, now: () => NOW, ...overrides };
  server = createApp(deps).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const base = `http://127.0.0.1:${(server!.address() as any).port}`;
  const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { store, send, base, post };
}

// ── navigation maths ───────────────────────────────────────────────────────
describe('phone navigation maths', () => {
  it('measures distance like a map does', () => {
    expect(distanceM({ lat: 15, lng: 76 }, { lat: 16, lng: 76 })).toBeCloseTo(111195, -2); // 1° latitude ≈ 111.2 km
    expect(distanceM({ lat: 15.0942, lng: 76.5464 }, { lat: 15.0942, lng: 76.5464 })).toBe(0);
    // ~600 m east at this latitude
    expect(distanceM({ lat: 15.0942, lng: 76.5464 }, { lat: 15.0942, lng: 76.552 })).toBeGreaterThan(550);
    expect(distanceM({ lat: 15.0942, lng: 76.5464 }, { lat: 15.0942, lng: 76.552 })).toBeLessThan(650);
  });

  it('gives the compass bearing to the spot', () => {
    const here = { lat: 15, lng: 76 };
    expect(bearingDeg(here, { lat: 15.01, lng: 76 })).toBeCloseTo(0, 0);
    expect(bearingDeg(here, { lat: 15, lng: 76.01 })).toBeCloseTo(90, 0);
    expect(bearingDeg(here, { lat: 14.99, lng: 76 })).toBeCloseTo(180, 0);
    expect(bearingDeg(here, { lat: 15, lng: 75.99 })).toBeCloseTo(270, 0);
    expect(compassPoint(0)).toBe('N');
    expect(compassPoint(44)).toBe('NE');
    expect(compassPoint(350)).toBe('N');
    expect(compassPoint(-90)).toBe('W');
  });

  it('turns the arrow by the phone heading', () => {
    expect(relativeBearing(90, 0)).toBe(90);    // facing north, target east → arrow right
    expect(relativeBearing(90, 90)).toBe(0);    // facing the target → arrow up
    expect(relativeBearing(10, 350)).toBe(20);
    expect(relativeBearing(350, 10)).toBe(340);
  });

  it('reads the heading from iOS and Android orientation events, not from relative ones', () => {
    expect(headingFromOrientation({ alpha: 10, webkitCompassHeading: 123 })).toBe(123);
    expect(headingFromOrientation({ alpha: 90, absolute: true })).toBe(270);
    expect(headingFromOrientation({ alpha: 0, absolute: true })).toBe(0);
    expect(headingFromOrientation({ alpha: 90, absolute: false })).toBeNull();
    expect(headingFromOrientation({ alpha: null, absolute: true })).toBeNull();
  });

  it('formats distances and coordinates for a ranger', () => {
    expect(formatDistance(42.4)).toBe('42 m');
    expect(formatDistance(847)).toBe('850 m');
    expect(formatDistance(2440)).toBe('2.4 km');
    expect(formatDistance(37400)).toBe('37 km');
    expect(formatDistance(NaN)).toBe('—');
    expect(formatCoords({ lat: 15.0942, lng: -76.5 })).toBe('15.09420° N, 76.50000° W');
  });

  it('builds Google Maps and offline-map (geo:) links', () => {
    const l = mapsLinks({ lat: 15.0942, lng: 76.5464 }, 'Sandur east');
    expect(l.google).toBe('https://www.google.com/maps/dir/?api=1&destination=15.094200,76.546400');
    expect(l.geo).toBe('geo:15.094200,76.546400?q=15.094200,76.546400(Sandur%20east)');
  });
});

// ── offline alert copy ─────────────────────────────────────────────────────
describe('phone alert list', () => {
  it('merges by id, newest first, capped — and never loses a known verification', () => {
    const v = { targetId: 'b', kind: 'alert' as const, verdict: 'confirmed' as const, at: '2026-12-03T00:00:00Z' };
    const existing = [alertAt('a', '2026-12-01T00:00:00Z'), alertAt('b', '2026-12-02T00:00:00Z', { verification: v })];
    const incoming = [alertAt('b', '2026-12-02T00:00:00Z', { title: 'b2' }), alertAt('c', '2026-12-03T00:00:00Z')];
    const merged = mergeAlerts(existing, incoming);
    expect(merged.map((a) => a.id)).toEqual(['c', 'b', 'a']);
    expect(merged[1].title).toBe('b2');
    expect(merged[1].verification?.verdict).toBe('confirmed');
    expect(mergeAlerts(existing, incoming, 2).map((a) => a.id)).toEqual(['c', 'b']);
  });

  it('finds alerts that arrived while the phone was away', () => {
    const before = [alertAt('a', '2026-12-01T00:00:00Z')];
    const after = mergeAlerts(before, [alertAt('a', '2026-12-01T00:00:00Z'), alertAt('z', '2026-12-04T00:00:00Z')]);
    expect(arrivedIds(before, after)).toEqual(['z']);
    expect(arrivedIds(after, after)).toEqual([]);
  });

  it('applies verifications and splits "to check" (most severe first) from "checked"', () => {
    const list = [
      alertAt('low1', '2026-12-04T00:00:00Z', { severity: 'low' }),
      alertAt('crit', '2026-12-01T00:00:00Z', { severity: 'critical' }),
      alertAt('high', '2026-12-03T00:00:00Z', { severity: 'high' }),
      alertAt('queued', '2026-12-02T00:00:00Z'),
    ];
    const verified = applyVerification(list, { targetId: 'high', verdict: 'false_alarm', at: '2026-12-04T01:00:00Z' });
    expect(verified.find((a) => a.id === 'high')?.verification).toMatchObject({ targetId: 'high', kind: 'alert', verdict: 'false_alarm' });
    const { todo, done } = partitionAlerts(verified, new Set(['queued']));
    expect(todo.map((a) => a.id)).toEqual(['crit', 'low1']);
    expect(done.map((a) => a.id).sort()).toEqual(['high', 'queued']);
  });

  it('says how long ago', () => {
    const now = Date.parse('2026-12-04T12:00:00Z');
    expect(ago('2026-12-04T11:59:50Z', now)).toBe('just now');
    expect(ago('2026-12-04T11:55:00Z', now)).toBe('5 min ago');
    expect(ago('2026-12-04T09:00:00Z', now)).toBe('3 h ago');
    expect(ago('2026-12-02T12:00:00Z', now)).toBe('2 d ago');
  });
});

// ── storage ────────────────────────────────────────────────────────────────
describe('phone storage', () => {
  for (const [name, make] of [['memory', () => new MemoryKV()], ['IndexedDB', () => new IdbKV(`t${Math.random()}`, new IDBFactory())]] as const) {
    it(`${name}: get / set / delete / list by prefix, values are copies`, async () => {
      const kv = make();
      expect(await kv.get('missing')).toBeUndefined();
      const value = { before: 'AAA', nested: [1, 2] };
      await kv.set('img:a', value);
      await kv.set('img:b', { before: null });
      await kv.set('alerts', [1]);
      value.nested.push(3);
      expect(await kv.get('img:a')).toEqual({ before: 'AAA', nested: [1, 2] });
      expect((await kv.keys('img:')).sort()).toEqual(['img:a', 'img:b']);
      await kv.del('img:a');
      expect(await kv.get('img:a')).toBeUndefined();
      expect((await kv.keys()).sort()).toEqual(['alerts', 'img:b']);
    });
  }

  it('IndexedDB data survives reopening the app', async () => {
    const factory = new IDBFactory();
    await new IdbKV('field', factory).set('alerts', [{ id: 'a' }]);
    expect(await new IdbKV('field', factory).get('alerts')).toEqual([{ id: 'a' }]);
  });
});

// ── offline outbox ─────────────────────────────────────────────────────────
describe('field-check outbox', () => {
  const check = (alertId: string, verdict: PendingCheck['verdict'] = 'confirmed') => ({ alertId, verdict, note: 'n' });

  it('maps HTTP statuses to send / retry / drop', () => {
    expect(classifyStatus(200)).toEqual({ ok: true });
    expect(classifyStatus(401)).toMatchObject({ ok: false, retry: true });
    expect(classifyStatus(503)).toMatchObject({ ok: false, retry: true });
    expect(classifyStatus(429)).toMatchObject({ ok: false, retry: true });
    expect(classifyStatus(404, 'Not found')).toEqual({ ok: false, retry: false, error: 'Not found' });
    expect(classifyStatus(400)).toMatchObject({ ok: false, retry: false });
  });

  it('a newer check for the same alert replaces the queued one', async () => {
    const kv = new MemoryKV();
    await enqueueCheck(kv, check('a', 'confirmed'));
    await enqueueCheck(kv, check('b'));
    await enqueueCheck(kv, check('a', 'false_alarm'));
    const q = await pendingChecks(kv);
    expect(q.map((c) => [c.alertId, c.verdict])).toEqual([['b', 'confirmed'], ['a', 'false_alarm']]);
    expect(q.every((c) => c.attempts === 0 && c.clientId.startsWith('chk_'))).toBe(true);
  });

  it('sends everything when online and empties the queue', async () => {
    const kv = new MemoryKV();
    await enqueueCheck(kv, check('a'));
    await enqueueCheck(kv, check('b'));
    const sent: string[] = [];
    const r = await flushOutbox(kv, async (c) => { sent.push(c.alertId); return { ok: true }; });
    expect(sent).toEqual(['a', 'b']);
    expect(r.remaining).toEqual([]);
    expect(await pendingChecks(kv)).toEqual([]);
  });

  it('with no signal keeps checks in order, counts the attempt and stops at the first failure', async () => {
    const kv = new MemoryKV();
    await enqueueCheck(kv, check('a'));
    await enqueueCheck(kv, check('b'));
    const send = vi.fn(async (): Promise<SendResult> => { throw new TypeError('Failed to fetch'); });
    const r = await flushOutbox(kv, send);
    expect(send).toHaveBeenCalledTimes(1);
    expect(r.sent).toEqual([]);
    expect(r.remaining.map((c) => [c.alertId, c.attempts, c.lastError])).toEqual([['a', 1, 'no connection'], ['b', 0, undefined]]);
    // Back online
    const ok = await flushOutbox(kv, async () => ({ ok: true }));
    expect(ok.sent.map((c) => c.alertId)).toEqual(['a', 'b']);
    expect(await pendingChecks(kv)).toEqual([]);
  });

  it('drops checks the server rejects for good, keeps them for review, and carries on', async () => {
    const kv = new MemoryKV();
    await enqueueCheck(kv, check('gone'));
    await enqueueCheck(kv, check('b'));
    const r = await flushOutbox(kv, async (c) => (c.alertId === 'gone' ? classifyStatus(404, 'Not found') : { ok: true }));
    expect(r.dropped.map((c) => [c.alertId, c.lastError])).toEqual([['gone', 'Not found']]);
    expect(r.sent.map((c) => c.alertId)).toEqual(['b']);
    expect((await failedChecks(kv)).map((c) => c.alertId)).toEqual(['gone']);
  });

  it('keeps a check queued while a flush is running, and concurrent flushes share one run', async () => {
    const kv = new MemoryKV();
    await enqueueCheck(kv, check('a'));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const send = vi.fn(async () => { await gate; return { ok: true } as SendResult; });
    const first = flushOutbox(kv, send);
    const second = flushOutbox(kv, send);
    await new Promise((r) => setTimeout(r, 5));
    await enqueueCheck(kv, check('late'));
    release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1).toBe(r2);
    expect(send).toHaveBeenCalledTimes(1);
    expect((await pendingChecks(kv)).map((c) => c.alertId)).toEqual(['late']);
    // As soon as the shared run is over, a new flush starts (it must not hand back the finished run)
    const r3 = await flushOutbox(kv, send);
    expect(r3.sent.map((c) => c.alertId)).toEqual(['late']);
    expect(await pendingChecks(kv)).toEqual([]);
  });
});

// ── dispatch alert ─────────────────────────────────────────────────────────
describe('field dispatch alert', () => {
  it('builds a field_check alert with its own dedup key and the officer note', () => {
    const a = buildFieldCheckAlert({ coords: { lat: 15, lng: 76 }, name: 'Sandur east', aoi_id: 'aoi_1', severity: 'critical', note: ' JCB seen ', by: 'DFO Rao' }, NOW, 'fld_1');
    expect(a).toMatchObject({
      id: 'fld_1', type: 'field_check', severity: 'critical', aoi_id: 'aoi_1', dedupKey: 'dispatch:fld_1',
      title: 'Field check requested at Sandur east', createdAt: NOW.toISOString(), dispatch: { by: 'DFO Rao', note: 'JCB seen' },
    });
    expect(a.message).toContain('Note: JCB seen');
    const b = buildFieldCheckAlert({ coords: { lat: 15, lng: 76 }, name: 'X', aoi_id: '', severity: 'low' }, NOW);
    expect(b.id).not.toBe(a.id);
    expect(b.dispatch).toEqual({});
    expect(b.message).not.toContain('Note');
  });

  it('parses severity with a safe default', () => {
    expect(parseSeverity(undefined)).toBe('high');
    expect(parseSeverity('')).toBe('high');
    expect(parseSeverity('critical')).toBe('critical');
    expect(parseSeverity('pending')).toBeNull();
    expect(parseSeverity('urgent')).toBeNull();
  });

  it('is worded in Hindi and Kannada for SMS and voice', () => {
    const a = buildFieldCheckAlert({ coords: { lat: 15, lng: 76 }, name: 'Sandur', aoi_id: '', severity: 'high', note: 'JCB' }, NOW, 'fld_2');
    const hi = localize(a, 'hi');
    expect(hi.translated).toBe(true);
    expect(hi.title).toContain('Sandur');
    expect(hi.body).toContain('JCB');
    expect(localize(a, 'kn').body).toContain('JCB');
    expect(voiceScript(a, 'en')).toContain('Field check requested at Sandur');
  });

  it('is not a model prediction: kept out of precision and alert stats', () => {
    const field = buildFieldCheckAlert({ coords: { lat: 15, lng: 76 }, name: 'X', aoi_id: '', severity: 'high' }, NOW, 'fld_3');
    const model = alertAt('m1', NOW.toISOString());
    expect(isModelAlert(field)).toBe(false);
    expect(isModelAlert({ ...model, test: true })).toBe(false);
    expect(isModelAlert(model)).toBe(true);
    const acc = computeAccuracy([field, model], [{ targetId: 'fld_3', kind: 'alert', verdict: 'false_alarm', at: NOW.toISOString() }], []);
    expect(acc.alerts.verified).toBe(0);
  });
});

// ── API ────────────────────────────────────────────────────────────────────
describe('POST /api/alerts/dispatch', () => {
  it('publishes a watched area to the alert-events topic and answers 202', async () => {
    const { store, send, post } = await start();
    await store.saveWatch(watch('aoi_s', 15.0942, 76.5464));
    const res = await post('/api/alerts/dispatch', { aoi_id: 'aoi_s', severity: 'critical', note: 'JCB near ridge', by: 'DFO' });
    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.fieldClients).toBe(0);
    expect(body.alert).toMatchObject({ type: 'field_check', aoi_id: 'aoi_s', name: 'Sandur east', severity: 'critical', coords: { lat: 15.0942, lng: 76.5464 } });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1]).toBe(EVENTS);
    expect(send.mock.calls[0][0]).toMatchObject({ id: body.alert.id, dispatch: { note: 'JCB near ridge', by: 'DFO' } });
  });

  it('links custom coordinates to a watched area within 2 km, otherwise to none', async () => {
    const { store, send, post } = await start();
    await store.saveWatch(watch('aoi_near', 15.0942, 76.5464));
    expect((await post('/api/alerts/dispatch', { coords: '15.0950, 76.5470' })).status).toBe(202);
    expect(send.mock.calls[0][0]).toMatchObject({ aoi_id: 'aoi_near', severity: 'high', name: '15.0950, 76.5470' });
    expect((await post('/api/alerts/dispatch', { coords: { lat: 12, lng: 75 }, name: 'Kodagu' })).status).toBe(202);
    expect(send.mock.calls[1][0]).toMatchObject({ aoi_id: '', name: 'Kodagu' });
  });

  it('rejects bad input', async () => {
    const { post, send } = await start();
    expect((await post('/api/alerts/dispatch', { coords: '15, 76', severity: 'urgent' })).status).toBe(400);
    expect((await post('/api/alerts/dispatch', {})).status).toBe(400);
    expect((await post('/api/alerts/dispatch', { coords: '95, 76' })).status).toBe(400);
    expect((await post('/api/alerts/dispatch', { aoi_id: 'nope' })).status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });

  it('needs an officer when a PIN is set', async () => {
    const { post } = await start({ auth: { pin: '4821', secret: 's' } });
    expect((await post('/api/alerts/dispatch', { coords: '15, 76' })).status).toBe(401);
  });

  it('reports Kafka trouble instead of pretending it was sent', async () => {
    const { post } = await start({ producer: { send: async () => { throw new Error('broker down'); } } });
    const res = await post('/api/alerts/dispatch', { coords: '15, 76' });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/broker down/);
  });

  it('answers 501 when the server has no events topic wired', async () => {
    const { post } = await start({ eventsTopic: undefined });
    expect((await post('/api/alerts/dispatch', { coords: '15, 76' })).status).toBe(501);
  });
});

describe('website → phone, end to end', () => {
  it('a dispatch reaches a connected phone over the live stream, through the notifier and Redis dedup', async () => {
    // The fake producer plays Kafka + notifier: deliver the event to handleAlertEvent like the consumer does
    const store = new MemoryStore(() => NOW.getTime());
    const kafka: AlertEvent[] = [];
    const producer = { send: async (m: AlertEvent, topic?: string) => { if (topic === EVENTS) { kafka.push(m); await handleAlertEvent(m, { store, channels: [] }); } } };
    const { base, post } = await start({ store, producer });

    const controller = new AbortController();
    const res = await fetch(`${base}/api/stream?client=field`, { signal: controller.signal });
    const reader = res.body!.getReader();
    let text = '';
    const read = async (until: RegExp) => { while (!until.test(text)) text += new TextDecoder().decode((await reader.read()).value); };
    await read(/event: hello/);

    const status = await (await fetch(`${base}/api/field/status`)).json();
    expect(status.fieldClients).toBe(1);
    expect(status.severities).toEqual(['critical', 'high', 'medium', 'low']);
    expect(status.urls.every((u: string) => u.endsWith('/mobile-app/'))).toBe(true);

    const sent = await (await post('/api/alerts/dispatch', { coords: '15.0942, 76.5464', note: 'Check the ridge', severity: 'critical' })).json();
    expect(sent.fieldClients).toBe(1);
    await read(/event: alert\ndata: .*\n\n/);
    const data = JSON.parse(text.match(/event: alert\ndata: (.*)\n/)![1]);
    expect(data.alert).toMatchObject({ id: sent.alert.id, type: 'field_check', severity: 'critical', dispatch: { note: 'Check the ridge' } });

    // Kafka is at-least-once: a redelivered dispatch must not alert twice
    await handleAlertEvent(kafka[0], { store, channels: [] });
    expect((await store.listAlerts()).filter((a) => a.id === sent.alert.id)).toHaveLength(1);

    // The phone's list endpoint has it too (catch-up after a reconnect)
    const list = await (await fetch(`${base}/api/alerts`)).json();
    expect(list[0].id).toBe(sent.alert.id);

    controller.abort();
    await new Promise((r) => setTimeout(r, 50));
    expect((await (await fetch(`${base}/api/field/status`)).json()).fieldClients).toBe(0);
  });
});

describe('GET /api/alerts/:id/images', () => {
  it('returns before/after crops of the linked scan, {} for an unlinked spot, 404 for unknown', async () => {
    const { store, base } = await start();
    const frame = (label: string, date: string, img: string) => ({
      label, status: 'ok', date, windowStart: '', windowEnd: '', sceneId: 's', cloudFraction: 0, imageBase64: img, detections: [],
    });
    await store.setAreaHistory('aoi_img', {
      aoi_id: 'aoi_img', status: 'done', updatedAt: '',
      frames: [frame('T-0', '2026-11-30', 'NOW64'), frame('T-60', '2026-10-01', 'OLD64')],
      baseline: frame('T-365', '2025-11-28', 'YEAR64'),
    } as any);
    await store.pushAlert(alertAt('alt_img', NOW.toISOString(), { aoi_id: 'aoi_img' }));
    await store.pushAlert(alertAt('alt_none', NOW.toISOString(), { aoi_id: '' }));

    const r = await fetch(`${base}/api/alerts/alt_img/images`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ before: 'YEAR64', after: 'NOW64', beforeLabel: 'Before · 2025-11-28', afterLabel: 'Now · 2026-11-30' });
    expect(await (await fetch(`${base}/api/alerts/alt_none/images`)).json()).toEqual({});
    expect((await fetch(`${base}/api/alerts/nope/images`)).status).toBe(404);
  });
});

describe('field check with GPS position', () => {
  it('stores where the ranger stood and how far that was from the alert', async () => {
    const { store, post } = await start();
    await store.pushAlert(alertAt('alt_gps', NOW.toISOString(), { coords: { lat: 15.0942, lng: 76.5464 } }));
    const res = await post('/api/alerts/alt_gps/verify', { verdict: 'confirmed', location: { lat: 15.0951, lng: 76.5464 }, accuracyM: 8.6, by: 'Ranger Gowda' });
    expect(res.status).toBe(200);
    const v = await res.json();
    expect(v).toMatchObject({ verdict: 'confirmed', location: { lat: 15.0951, lng: 76.5464 }, accuracyM: 9, by: 'Ranger Gowda' });
    expect(v.distanceM).toBeGreaterThan(90);
    expect(v.distanceM).toBeLessThan(110);
    expect((await post('/api/alerts/alt_gps/verify', { verdict: 'confirmed', location: 'nowhere' })).status).toBe(400);
    // Without a location it still works (desk verification)
    const plain = await (await post('/api/alerts/alt_gps/verify', { verdict: 'unsure' })).json();
    expect(plain.location).toBeUndefined();
    expect(plain.distanceM).toBeUndefined();
  });
});

// ── static PWA files ───────────────────────────────────────────────────────
describe('phone app files', () => {
  it('serves the service worker uncached, the manifest with its media type, and the icons', async () => {
    const app = express();
    mountFieldAppStatic(app);
    server = app.listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;

    const sw = await fetch(`${base}/mobile-app/sw.js`);
    expect(sw.status).toBe(200);
    expect(sw.headers.get('content-type')).toMatch(/javascript/);
    expect(sw.headers.get('cache-control')).toBe('no-cache');

    const manifest = await fetch(`${base}/mobile-app/manifest.webmanifest`);
    expect(manifest.headers.get('content-type')).toMatch(/application\/manifest\+json/);
    const m = await manifest.json();
    expect(m).toMatchObject({ start_url: '/mobile-app/', scope: '/mobile-app/', display: 'standalone' });
    // Android only offers "Install" with a 192 px and a 512 px icon
    expect(m.icons.map((i: any) => i.sizes)).toEqual(expect.arrayContaining(['192x192', '512x512']));
    for (const i of m.icons) {
      const res = await fetch(`${base}${i.src}`);
      expect(res.status, i.src).toBe(200);
    }
  });

  it('service worker is valid JavaScript and never caches API calls', () => {
    const code = readFileSync(path.join(process.cwd(), 'mobile-app', 'public', 'sw.js'), 'utf8');
    expect(() => new vm.Script(code)).not.toThrow();
    expect(code).toMatch(/startsWith\('\/api\/'\)\) return/);
  });

  it('phone page loads the app module and links the manifest', () => {
    const html = readFileSync(path.join(process.cwd(), 'mobile-app', 'index.html'), 'utf8');
    expect(html).toContain('src="/mobile-app/src/main.tsx"');
    expect(html).toContain('href="/mobile-app/manifest.webmanifest"');
  });

  it('lists the Wi-Fi address first and unreachable virtual adapters last', () => {
    const nic = (address: string, internal = false) => ({ address, family: 'IPv4', internal });
    expect(lanAddresses({
      'vEthernet (WSL)': [nic('172.23.48.1')],
      'VirtualBox Host-Only Network': [nic('192.168.56.1')],
      'Ethernet 2': [nic('169.254.10.4')],
      'Wi-Fi': [nic('192.168.31.108'), { address: 'fe80::1', family: 'IPv6', internal: false }],
      'Loopback Pseudo-Interface 1': [nic('127.0.0.1', true)],
      Ethernet: [nic('10.0.0.5')],
    })).toEqual(['192.168.31.108', '10.0.0.5', '172.23.48.1', '192.168.56.1', '169.254.10.4']);
  });

  it('lets tunnel hosts through the dev server host check', () => {
    expect(devAllowedHosts('https://abc.example.org/')).toEqual(expect.arrayContaining(['.trycloudflare.com', 'abc.example.org']));
    expect(devAllowedHosts('not a url')).toContain('.ngrok-free.app');
  });
});
