import { describe, it, expect, vi } from 'vitest';
import { evaluateScan, onScanComplete, summaryOf } from '../backend/alerts/evaluate';
import { handleAlertEvent, DEDUP_TTL_SECONDS } from '../backend/alerts/notifier';
import { TelegramChannel, TwilioChannel, appLink, formatText, mapsLink, type Channel } from '../backend/alerts/channels';
import { MemoryStore, type AlertEvent, type ScanSummary } from '../backend/store';
import type { AreaRecord } from '../backend/pipeline';

const coords = { lat: 12.5, lng: 75.8 };
const NOW = new Date('2026-12-04T00:00:00Z');

function record(over: Partial<AreaRecord> = {}): AreaRecord {
  return {
    aoi_id: 'aoi_1', status: 'done', coords, userId: 'u1', name: 'Kodagu block 4',
    areas: [0.1, 0.05, 0.02], lostSqKm: 0.1, trend: 'stable', priority: 'medium', drivers: [],
    frames: [{ label: 'T0', status: 'ok', date: '2026-12-01', windowStart: '', windowEnd: '', sceneId: 's0',
      cloudFraction: 0, imageBase64: 'AFTER', detections: [] }],
    baseline: { label: 'T-365', status: 'ok', date: '2025-12-02', windowStart: '', windowEnd: '', sceneId: 'sb',
      cloudFraction: 0, imageBase64: 'BEFORE', detections: [] },
    isro: { state: 'Karnataka', layer: 'basemap:KA_LULC', centre: null, classes: [], forestBaseline: true, source: '' },
    updatedAt: NOW.toISOString(),
    ...over,
  };
}
const noPrev = { latestArea: null, lastSummary: null };
const types = (es: AlertEvent[]) => es.map((e) => e.type);

describe('evaluateScan', () => {
  it('raises active_deforestation with the growth series', () => {
    const [e] = evaluateScan(record({ trend: 'active_deforestation', priority: 'high' }), noPrev, { now: NOW });
    expect(e.type).toBe('active_deforestation');
    expect(e.title).toBe('Active deforestation — Kodagu block 4, Karnataka');
    expect(e.message).toMatch(/0\.020 → 0\.050 → 0\.100/);
    expect(e.dedupKey).toBe('aoi_1:active_deforestation:2026-12-01');
  });

  it('raises growth only above the threshold over the stored Redis value', () => {
    // lost area (lostSqKm) = 0.1 km²
    expect(types(evaluateScan(record(), { latestArea: 0.09, lastSummary: null }, { growthPct: 5 }))).toEqual(['growth']);
    expect(types(evaluateScan(record(), { latestArea: 0.098, lastSummary: null }, { growthPct: 5 }))).toEqual([]);
    expect(types(evaluateScan(record(), { latestArea: 0, lastSummary: null }, { growthPct: 5 }))).toEqual([]);
  });

  it('confirms a new clearing only when the previous scan also saw it', () => {
    const rec = record({ trend: 'new_clearing', areas: [0.065, 0, 0] });
    expect(types(evaluateScan(rec, noPrev))).toEqual([]);
    const prev: ScanSummary = { ...summaryOf(rec, '2026-11-20T00:00:00Z'), sceneDate: '2026-11-18' };
    const [e] = evaluateScan(rec, { latestArea: null, lastSummary: prev });
    expect(e.type).toBe('new_clearing_confirmed');
    expect(e.message).toMatch(/2026-11-18 and 2026-12-01/);
  });

  it('alerts on high-confidence mining/industrial causes but not medium ones', () => {
    const d = (type: any, confidence: any) => ({ type, label: type, area_sqkm: 0.05, confidence, evidence: ['e'] });
    expect(types(evaluateScan(record({ drivers: [d('mining', 'high'), d('industrial', 'medium')] }), noPrev))).toEqual(['mining']);
  });

  it('uses the latest hotspot date for fire dedup', () => {
    const fires = { enabled: true, days: 7, radiusKm: 10, source: '', hotspots: [
      { lat: 0, lng: 0, date: '2026-12-01', time: '0800', confidence: 'n', frp: 1, distanceKm: 2 },
      { lat: 0, lng: 0, date: '2026-12-03', time: '0700', confidence: 'h', frp: 1, distanceKm: 5 },
    ] };
    const [e] = evaluateScan(record({ fires, priority: 'low' }), noPrev);
    expect(e.type).toBe('fire');
    expect(e.dedupKey).toBe('aoi_1:fire:2026-12-03');
    expect(e.severity).toBe('high'); // a fire is never "low"
  });

  it('raises a critical protected_area alert', () => {
    const rec = record({ priority: 'critical', priorityReasons: ['Inside Nagarhole'],
      protectedAreas: [{ name: 'Nagarhole National Park', kind: 'National Park', strict: true }] });
    const e = evaluateScan(rec, noPrev).find((x) => x.type === 'protected_area')!;
    expect(e.severity).toBe('critical');
    expect(e.title).toMatch(/Nagarhole/);
  });

  it('suppresses YOLO-trend alerts that spectral change contradicts', () => {
    const rec = record({ trend: 'active_deforestation', yoloCorroborated: false, lostSqKm: 0.001 });
    expect(types(evaluateScan(rec, noPrev))).toEqual([]);
  });

  it('measures growth on new loss (lostSqKm), not the YOLO total', () => {
    const rec = record({ areas: [0.55, 0, 0.45], lostSqKm: 0.03 });
    expect(types(evaluateScan(rec, { latestArea: 0.02, lastSummary: null }, { growthPct: 5 }))).toEqual(['growth']);
    expect(types(evaluateScan(rec, { latestArea: 0.03, lastSummary: null }, { growthPct: 5 }))).toEqual([]);
  });

  it('ignores unfinished records', () => {
    expect(evaluateScan(record({ status: 'failed', trend: 'active_deforestation' }), noPrev)).toEqual([]);
  });
});

describe('onScanComplete', () => {
  it('stores the new baseline + history, updates the watch and publishes events', async () => {
    const store = new MemoryStore();
    await store.saveWatch({ aoi_id: 'aoi_1', userId: 'u1', name: 'Kodagu block 4', coords, createdAt: '' });
    await store.setLatestArea('u1', 'aoi_1', 0.05);
    const published: AlertEvent[] = [];
    const events = await onScanComplete(record({ priority: 'high' }), { store, publisher: { publish: async (e) => { published.push(e); } }, now: () => NOW });

    expect(types(events)).toEqual(['growth']);
    expect(published).toEqual(events);
    expect(await store.getLatestArea('u1', 'aoi_1')).toBeCloseTo(0.1);
    expect((await store.getScanSummaries('aoi_1'))[0]).toMatchObject({ lostSqKm: 0.1, sceneDate: '2026-12-01', priority: 'high' });
    expect(await store.getWatch('aoi_1')).toMatchObject({ lastPriority: 'high', state: 'Karnataka', lastLostSqKm: 0.1 });
  });

  it('keeps going if publishing fails (Kafka down)', async () => {
    const store = new MemoryStore();
    await store.setLatestArea('u1', 'aoi_1', 0.01);
    const events = await onScanComplete(record(), { store, publisher: { publish: async () => { throw new Error('broker down'); } } });
    expect(events).toHaveLength(1);
    expect(await store.getLatestArea('u1', 'aoi_1')).toBeCloseTo(0.1);
  });
});

const event: AlertEvent = {
  id: 'alt_1', aoi_id: 'aoi_1', type: 'mining', severity: 'high', title: 'Mining expansion — Kodagu',
  message: '5 ha of forest turned to bare soil', coords, name: 'Kodagu', dedupKey: 'aoi_1:mining:2026-12-01', createdAt: NOW.toISOString(),
};

describe('handleAlertEvent (Redis dedup)', () => {
  it('sends once and suppresses duplicates of the same event', async () => {
    const store = new MemoryStore();
    await store.setAreaHistory('aoi_1', record());
    const send = vi.fn(async () => ({ channel: 'fake', ok: true }));
    const channels: Channel[] = [{ name: 'fake', enabled: true, send }];

    const first = await handleAlertEvent(event, { store, channels });
    const second = await handleAlertEvent({ ...event, id: 'alt_2' }, { store, channels });

    expect(first.sent).toBe(true);
    expect(second).toEqual({ sent: false, reason: 'duplicate' });
    expect(send).toHaveBeenCalledTimes(1);
    // before/after images come from the stored scan
    expect((send.mock.calls[0] as any[])[1]).toMatchObject({ before: 'BEFORE', after: 'AFTER', afterLabel: 'Now · 2026-12-01' });
    expect((await store.listAlerts())[0].deliveries).toEqual([{ channel: 'fake', ok: true }]);
  });

  it('dedup claims expire after the TTL', async () => {
    let t = 0;
    const store = new MemoryStore(() => t);
    expect(await store.claimAlert('k', DEDUP_TTL_SECONDS)).toBe(true);
    expect(await store.claimAlert('k', DEDUP_TTL_SECONDS)).toBe(false);
    t = (DEDUP_TTL_SECONDS + 1) * 1000;
    expect(await store.claimAlert('k', DEDUP_TTL_SECONDS)).toBe(true);
  });

  it('never throws, even if the store fails', async () => {
    const store = new MemoryStore();
    store.claimAlert = async () => { throw new Error('redis down'); };
    await expect(handleAlertEvent(event, { store, channels: [] })).resolves.toMatchObject({ sent: false });
  });
});

describe('channels', () => {
  it('formats a readable message with a satellite Maps link', () => {
    const text = formatText(event);
    expect(text).toMatch(/CanopyWatch HIGH/);
    expect(text).toContain(mapsLink(event));
    expect(mapsLink(event)).toBe('https://www.google.com/maps?q=12.50000,75.80000&t=k');
    expect(formatText({ ...event, title: 'a <b> & c' }, true)).toContain('a &lt;b&gt; &amp; c');
  });

  it('links to the area page only when PUBLIC_URL is configured', () => {
    expect(appLink(event, undefined)).toBeNull();
    expect(appLink(event, 'https://cw.example/')).toBe('https://cw.example/#/app/area/aoi_1');
  });

  it('Telegram is disabled without a token and with placeholders', async () => {
    const post = vi.fn();
    const off = new TelegramChannel({ TELEGRAM_BOT_TOKEN: 'your_telegram_bot_token_here', TELEGRAM_CHAT_ID: '1' }, post);
    expect(off.enabled).toBe(false);
    expect(await off.send(event, {})).toMatchObject({ ok: false, detail: 'not configured' });
    expect(post).not.toHaveBeenCalled();
  });

  it('Telegram sends a before/after media group when images exist, else a text message', async () => {
    const post = vi.fn(async () => ({ data: { ok: true } }));
    const tg = new TelegramChannel({ TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '42' }, post);
    expect(await tg.send(event, { before: 'AAAA', after: 'BBBB' })).toEqual({ channel: 'telegram', ok: true });
    expect((post.mock.calls[0] as any[])[0]).toBe('https://api.telegram.org/botT/sendMediaGroup');
    const form = (post.mock.calls[0] as any[])[1] as FormData;
    expect(JSON.parse(String(form.get('media')))).toHaveLength(2);
    expect(form.get('chat_id')).toBe('42');

    // Real alerts are followed by a map pin carrying the action buttons
    expect((post.mock.calls[1] as any[])[0]).toBe('https://api.telegram.org/botT/sendLocation');

    post.mockClear();
    await tg.send(event, {});
    expect((post.mock.calls[0] as any[])[0]).toBe('https://api.telegram.org/botT/sendMessage');
  });

  it('Telegram reports API errors instead of throwing', async () => {
    const post = vi.fn(async () => { throw Object.assign(new Error('400'), { response: { data: { description: 'chat not found' } } }); });
    const tg = new TelegramChannel({ TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '42' }, post);
    expect(await tg.send(event, {})).toEqual({ channel: 'telegram', ok: false, detail: 'chat not found' });
  });

  it('Twilio WhatsApp posts form data with whatsapp: prefixes and basic auth', async () => {
    const post = vi.fn(async () => ({ data: {} }));
    const wa = new TwilioChannel('whatsapp', {
      TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'tok', TWILIO_WHATSAPP_FROM: '+14155238886', ALERT_WHATSAPP_TO: '+919900000000',
    }, post);
    expect(wa.enabled).toBe(true);
    await wa.send(event);
    const [url, body, cfg] = post.mock.calls[0] as any[];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC1/Messages.json');
    const params = new URLSearchParams(body);
    expect(params.get('To')).toBe('whatsapp:+919900000000');
    expect(params.get('From')).toBe('whatsapp:+14155238886');
    expect(cfg.auth).toEqual({ username: 'AC1', password: 'tok' });
  });

  it('Twilio SMS is disabled until every key is set', () => {
    expect(new TwilioChannel('sms', { TWILIO_ACCOUNT_SID: 'AC1' }).enabled).toBe(false);
  });
});
