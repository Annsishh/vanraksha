import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import jpeg from 'jpeg-js';
import { createApp, type AppDeps } from '../backend/app';
import { MemoryStore, type AlertEvent, type CitizenReport, type Verification } from '../backend/store';
import {
  issueCitizenToken, verifyCitizenToken, verifyToken, issueToken, hashPassword, passwordMatches, normalizeLogin, maskLogin,
} from '../backend/auth';
import { canonicalJson, buildEvidence, checkEvidence, areaFacts, reportFacts, evidenceRef, EVIDENCE_REF } from '../backend/evidence';
import { dueForEscalation, rangerSummary, fmtMinutes } from '../backend/ranger';
import { escalationSweep } from '../backend/alerts/escalation';
import { callbackData, parseCallback, actionKeyboard, publicBase, displayName, directionsUrl } from '../backend/alerts/telegram_ui';
import { TelegramBot, parseScanArgs } from '../backend/alerts/telegram_bot';
import { TelegramChannel } from '../backend/alerts/channels';
import { validateRegistration, reportProgress, citizenStats } from '../backend/citizen';
import { applicableLaws } from '../src/lib/laws';
import { buildReportPdf, buildReceiptPdf } from '../src/lib/pdf';
import { parseRoute } from '../src/lib/route';
import type { AreaRecord } from '../backend/pipeline';

const NOW = new Date('2026-12-04T12:00:00Z');
const minsAgo = (m: number) => new Date(NOW.getTime() - m * 60000).toISOString();

const alert = (id: string, extra: Partial<AlertEvent> = {}): AlertEvent => ({
  id, aoi_id: 'aoi_1', type: 'growth', severity: 'high', title: `Alert ${id}`, message: 'm', coords: { lat: 15.05, lng: 76.62 },
  name: 'Sandur', dedupKey: id, createdAt: minsAgo(45), ...extra,
});
const report = (id: string, extra: Partial<CitizenReport> = {}): CitizenReport => ({
  id, coords: { lat: 15.05, lng: 76.62 }, category: 'logging', note: 'chainsaws at night', photoMime: null, createdAt: minsAgo(120),
  nearbyAois: ['aoi_1'], locationSource: 'device', ...extra,
});

let server: Server | undefined;
afterEach(() => server?.close());

async function start(overrides: Partial<AppDeps> = {}) {
  const store = new MemoryStore(() => NOW.getTime());
  const auth = { pin: '4821', secret: 'test-secret' };
  const deps: AppDeps = { store, producer: { send: vi.fn(async () => {}) }, now: () => NOW, auth, ...overrides };
  server = createApp(deps).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const base = `http://127.0.0.1:${(server!.address() as any).port}`;
  const call = (path: string, init?: RequestInit) => fetch(`${base}${path}`, init);
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    call(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const officer = { Authorization: `Bearer ${issueToken(auth, NOW.getTime()).token}` };
  return { store, call, post, officer, auth };
}

// ── Citizen accounts ──────────────────────────────────────────────────────────
describe('citizen auth primitives', () => {
  const cfg = { pin: '1', secret: 's' };
  it('issues citizen tokens that carry the user id and are not officer tokens', () => {
    const { token } = issueCitizenToken(cfg, 'usr_abc123', NOW.getTime());
    expect(verifyCitizenToken(cfg, token, NOW.getTime())).toBe('usr_abc123');
    expect(verifyToken(cfg, token, NOW.getTime())).toBeNull();
    expect(verifyCitizenToken(cfg, issueToken(cfg, NOW.getTime()).token, NOW.getTime())).toBeNull();
    expect(verifyCitizenToken(cfg, token.replace('usr_abc123', 'usr_zzz999'), NOW.getTime())).toBeNull();
    expect(verifyCitizenToken(cfg, token, NOW.getTime() + 31 * 86400e3)).toBeNull();
    expect(() => issueCitizenToken(cfg, 'bad.id')).toThrow();
  });
  it('hashes passwords with a salt and checks them', () => {
    const h = hashPassword('forest123');
    expect(h).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(hashPassword('forest123')).not.toBe(h);
    expect(passwordMatches(h, 'forest123')).toBe(true);
    expect(passwordMatches(h, 'forest124')).toBe(false);
    expect(passwordMatches(h, undefined)).toBe(false);
  });
  it('normalises phone numbers and emails, masks them for display', () => {
    expect(normalizeLogin('+91 98450 12345')).toBe('9845012345');
    expect(normalizeLogin('09845012345')).toBe('9845012345');
    expect(normalizeLogin(' Ravi@Example.COM ')).toBe('ravi@example.com');
    expect(normalizeLogin('12345')).toBeNull();
    expect(normalizeLogin('5845012345')).toBeNull(); // Indian mobiles start 6–9
    expect(maskLogin('9845012345')).toBe('98•••••345');
    expect(maskLogin('ravi@example.com')).toBe('r•••@example.com');
  });
  it('validates registration input', () => {
    expect(validateRegistration({ name: 'Asha', login: '9845012345', password: 'secret1' })).toMatchObject({ ok: true, login: '9845012345' });
    expect(validateRegistration({ name: 'A', login: '9845012345', password: 'secret1' })).toMatchObject({ ok: false });
    expect(validateRegistration({ name: 'Asha', login: 'x', password: 'secret1' })).toMatchObject({ ok: false });
    expect(validateRegistration({ name: 'Asha', login: '9845012345', password: '123' })).toMatchObject({ ok: false });
  });
});

describe('citizen report progress', () => {
  const names = new Map([['aoi_1', 'Sandur iron-ore belt']]);
  it('moves from received → with officers → outcome', () => {
    const lonely = reportProgress(report('rpt_1', { nearbyAois: [] }), undefined, [], names);
    expect(lonely.status).toBe('received');
    expect(lonely.timeline.map((s) => s.done)).toEqual([true, true, false, false]);

    const linked = reportProgress(report('rpt_2'), undefined, [], names);
    expect(linked.status).toBe('under_review');
    expect(linked.timeline[1].detail).toContain('Sandur iron-ore belt');

    const v: Verification = { targetId: 'rpt_2', kind: 'report', verdict: 'confirmed', by: 'RFO Kumar', at: minsAgo(10), distanceM: 40 };
    const done = reportProgress(report('rpt_2'), v, [], names);
    expect(done.status).toBe('confirmed');
    expect(done.timeline.every((s) => s.done)).toBe(true);
    expect(done.timeline[2].detail).toContain('40 m');
    expect(reportProgress(report('rpt_2'), { ...v, verdict: 'false_alarm' }, [], names).status).toBe('not_confirmed');
  });
  it('links satellite alerts raised near the spot after the report', () => {
    const near = alert('alt_near', { createdAt: minsAgo(30) });
    const far = alert('alt_far', { coords: { lat: 16, lng: 77 }, createdAt: minsAgo(30) });
    const test = alert('alt_test', { test: true, createdAt: minsAgo(30) });
    const p = reportProgress(report('rpt_3', { nearbyAois: [] }), undefined, [near, far, test], names);
    expect(p.relatedAlerts.map((a) => a.id)).toEqual(['alt_near']);
    expect(p.status).toBe('under_review');
    expect(citizenStats([p, reportProgress(report('rpt_4'), { targetId: 'rpt_4', kind: 'report', verdict: 'confirmed', at: NOW.toISOString() }, [], names)]))
      .toEqual({ total: 2, confirmed: 1, underReview: 1, checked: 1, linkedToWatch: 1 });
  });
});

describe('citizen API', () => {
  it('registers, rejects duplicates, signs in and lists only my reports', async () => {
    const { post, call, store } = await start();
    const reg = await post('/api/citizen/register', { name: 'Asha Rao', login: '+91 98450 12345', password: 'forest1' });
    expect(reg.status).toBe(200);
    const s = await reg.json();
    expect(s.user).toMatchObject({ name: 'Asha Rao', login: '98•••••345' });
    expect(JSON.stringify(s)).not.toContain('scrypt');

    expect((await post('/api/citizen/register', { name: 'Other', login: '9845012345', password: 'forest1' })).status).toBe(409);
    expect((await post('/api/citizen/login', { login: '9845012345', password: 'wrong!!' })).status).toBe(401);
    const login = await (await post('/api/citizen/login', { login: '09845012345', password: 'forest1' })).json();
    expect(login.user.id).toBe(s.user.id);

    // File one report signed in, one anonymously
    const form = (signed: boolean) => {
      const f = new FormData();
      f.append('category', 'mining'); f.append('lat', '15.05'); f.append('lng', '76.62'); f.append('note', 'new pit');
      return call('/api/reports', { method: 'POST', body: f, headers: signed ? { 'X-Citizen-Token': login.token } : {} });
    };
    const mine = await (await form(true)).json();
    expect(mine).toMatchObject({ userId: s.user.id, reporter: 'Asha Rao' });
    await form(false);
    expect(store.reports).toHaveLength(2);

    expect((await call('/api/citizen/me')).status).toBe(401);
    const me = await (await call('/api/citizen/me', { headers: { 'X-Citizen-Token': login.token } })).json();
    expect(me.reports.map((r: any) => r.id)).toEqual([mine.id]);
    expect(me.reports[0].timeline).toHaveLength(4);
    expect(me.stats.total).toBe(1);
  });

  it('the public report list never reveals who filed a report; officers still see it', async () => {
    const { post, call, officer } = await start();
    const s = await (await post('/api/citizen/register', { name: 'Asha Rao', login: 'asha@example.org', password: 'forest1' })).json();
    const f = new FormData();
    f.append('category', 'logging'); f.append('lat', '15.05'); f.append('lng', '76.62');
    await call('/api/reports', { method: 'POST', body: f, headers: { 'X-Citizen-Token': s.token } });

    const pub = await (await call('/api/reports')).json();
    expect(pub).toHaveLength(1);
    expect(pub[0]).not.toHaveProperty('reporter');
    expect(pub[0]).not.toHaveProperty('userId');
    expect(JSON.stringify(pub)).not.toContain('Asha');
    // A citizen token is not an officer token
    expect(JSON.stringify(await (await call('/api/reports', { headers: { 'X-Citizen-Token': s.token } })).json())).not.toContain('Asha');

    const forOfficer = await (await call('/api/reports', { headers: officer })).json();
    expect(forOfficer[0]).toMatchObject({ reporter: 'Asha Rao', userId: s.user.id });
  });

  it('calls onReport after a report is saved (Telegram post) and never fails the request if it throws', async () => {
    const onReport = vi.fn(() => { throw new Error('telegram down'); });
    const { call } = await start({ onReport });
    const f = new FormData();
    f.append('category', 'fire'); f.append('lat', '12'); f.append('lng', '76');
    const res = await call('/api/reports', { method: 'POST', body: f });
    expect(res.status).toBe(200);
    expect(onReport).toHaveBeenCalledTimes(1);
  });
});

// ── Evidence integrity ───────────────────────────────────────────────────────
describe('evidence fingerprints', () => {
  it('hashes facts independent of key order', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: 3 }] })).toBe(canonicalJson({ a: [1, { c: 3, d: 2 }], b: 1 }));
  });
  const rec: AreaRecord = {
    aoi_id: 'aoi_1', status: 'done', updatedAt: '2026-12-04T10:00:00Z', coords: { lat: 15.0583, lng: 76.6271 }, lostSqKm: 0.032,
    priority: 'high', frames: [{ label: 'T0', status: 'ok', date: '2026-11-21', imageBase64: 'AAAA', detections: [] } as any],
  };
  it('builds a reference, and detects genuine / superseded / altered / missing', () => {
    const e = buildEvidence('area', 'aoi_1', areaFacts(rec), NOW);
    expect(e.ref).toMatch(EVIDENCE_REF);
    expect(e.ref).toBe(evidenceRef(e.hash, NOW));
    expect(checkEvidence(e, areaFacts(rec)).status).toBe('genuine');
    expect(checkEvidence(e, areaFacts({ ...rec, updatedAt: '2026-12-05T10:00:00Z' })).status).toBe('superseded');
    expect(checkEvidence(e, areaFacts({ ...rec, lostSqKm: 0.5 })).status).toBe('altered');
    // A changed image (same scan time) is tampering, not a rescan
    expect(checkEvidence(e, areaFacts({ ...rec, frames: [{ ...rec.frames![0], imageBase64: 'BBBB' }] })).status).toBe('altered');
    expect(checkEvidence(e, null).status).toBe('missing');
  });
  it('fingerprints the photo of a citizen report', () => {
    const r = report('rpt_x', { photoMime: 'image/jpeg' });
    expect(reportFacts(r, Buffer.from('a')).photo).not.toBe(reportFacts(r, Buffer.from('b')).photo);
  });
  it('registers and checks evidence over the API', async () => {
    const { post, call, store } = await start();
    await store.setAreaHistory('aoi_1', rec);
    const e = await (await post('/api/evidence', { kind: 'area', id: 'aoi_1' })).json();
    expect(e.ref).toMatch(EVIDENCE_REF);
    const again = await (await post('/api/evidence', { kind: 'area', id: 'aoi_1' })).json();
    expect(again.ref).toBe(e.ref);
    expect(await (await call(`/api/evidence/${e.ref}`)).json()).toMatchObject({ status: 'genuine', hash: e.hash });
    await store.setAreaHistory('aoi_1', { ...rec, lostSqKm: 9 });
    expect((await (await call(`/api/evidence/${e.ref}`)).json()).status).toBe('altered');
    expect((await call('/api/evidence/CW-20261204-00000000')).status).toBe(404);
    expect((await call('/api/evidence/nope')).status).toBe(400);
    expect((await post('/api/evidence', { kind: 'area', id: 'aoi_missing' })).status).toBe(404);
  });
  it('routes the QR target to the public evidence page', () => {
    expect(parseRoute('#/evidence/CW-20261204-1a2b3c4d')).toEqual({ page: 'evidence', ref: 'CW-20261204-1A2B3C4D' });
    expect(parseRoute('#/evidence/<script>')).toEqual({ page: 'landing' });
    expect(parseRoute('#/app/ranger')).toEqual({ page: 'app', tab: 'ranger' });
    expect(parseRoute('#/app/me')).toEqual({ page: 'app', tab: 'me' });
  });
});

// ── Ranger desk + escalation ─────────────────────────────────────────────────
describe('ranger response logic', () => {
  it('escalates only urgent, unanswered alerts past the threshold and inside the window', () => {
    const alerts = [
      alert('a_due'),                                          // high, 45 min, nothing → due
      alert('a_young', { createdAt: minsAgo(10) }),            // too young
      alert('a_low', { severity: 'medium' }),                  // not urgent
      alert('a_acked'), alert('a_verified'), alert('a_done'),  // answered / already escalated
      alert('a_old', { createdAt: minsAgo(25 * 60) }),         // outside 24 h window
      alert('a_test', { test: true }),
    ];
    const due = dueForEscalation(alerts,
      [{ alertId: 'a_acked', by: 'R', via: 'web', at: minsAgo(5) }],
      [{ targetId: 'a_verified', kind: 'alert', verdict: 'confirmed', at: minsAgo(5) }],
      [{ alertId: 'a_done', at: minsAgo(5), delivered: [] }], NOW, 30);
    expect(due.map((a) => a.id)).toEqual(['a_due']);
  });

  it('orders the queue overdue → severity → age and computes response stats', () => {
    const s = rangerSummary({
      alerts: [
        alert('a_med_old', { severity: 'medium', createdAt: minsAgo(300) }),
        alert('a_crit_new', { severity: 'critical', createdAt: minsAgo(5) }),
        alert('a_high_overdue', { createdAt: minsAgo(60) }),
        alert('a_ok', { createdAt: minsAgo(200) }),
        alert('a_going', { createdAt: minsAgo(90) }),
      ],
      acks: [{ alertId: 'a_going', by: 'Ravi', via: 'telegram', at: minsAgo(70) }],
      escalations: [],
      verifications: [{ targetId: 'a_ok', kind: 'alert', verdict: 'confirmed', by: 'Ravi', at: minsAgo(160) }],
      reports: [report('rpt_1'), report('rpt_2')],
      now: NOW, escalateAfterMin: 30,
    });
    expect(s.queue.map((i) => i.alert.id)).toEqual(['a_high_overdue', 'a_crit_new', 'a_going', 'a_med_old']);
    expect(s.queue[0].overdue).toBe(true);
    expect(s.stats).toMatchObject({ open: 4, awaitingResponse: 3, onTheWay: 1, overdue: 1, verified7d: 1, responded30d: 2 });
    expect(s.stats.medianResponseMin).toBe(30); // 20 min (ack) and 40 min (verdict)
    expect(s.team[0]).toMatchObject({ by: 'Ravi', checks: 1, confirmed: 1, onTheWay: 1 });
    expect(s.reportsToCheck).toHaveLength(2);
    expect(fmtMinutes(45)).toBe('45 min');
    expect(fmtMinutes(130)).toBe('2 h 10 min');
  });

  it('escalation sweep notifies once, rings voice and records it', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    await store.pushAlert(alert('a_due'));
    await store.pushAlert(alert('a_young', { createdAt: minsAgo(5) }));
    const notify = vi.fn(async () => true);
    const voice = { name: 'voice', enabled: true, send: vi.fn(async () => ({ channel: 'voice', ok: true })) };
    expect(await escalationSweep({ store, notify, voice, now: () => NOW, afterMin: 30 })).toEqual(['a_due']);
    expect(await escalationSweep({ store, notify, voice, now: () => NOW, afterMin: 30 })).toEqual([]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(voice.send).toHaveBeenCalledTimes(1);
    expect((voice.send.mock.calls[0] as any[])[0].title).toMatch(/^Escalation: /);
    expect(await store.listEscalations()).toEqual([{ alertId: 'a_due', at: NOW.toISOString(), delivered: ['telegram', 'voice'] }]);
  });

  it('serves the ranger desk to officers only and records "on my way"', async () => {
    const { store, call, post, officer } = await start();
    await store.pushAlert(alert('alt_1'));
    expect((await call('/api/ranger')).status).toBe(401);
    expect((await post('/api/alerts/alt_1/ack', { by: 'Ravi' })).status).toBe(401);
    const ack = await (await post('/api/alerts/alt_1/ack', { by: 'Ravi' }, officer)).json();
    expect(ack).toMatchObject({ alertId: 'alt_1', by: 'Ravi', via: 'web' });
    // Idempotent: the first responder stays recorded
    expect((await (await post('/api/alerts/alt_1/ack', { by: 'Someone else' }, officer)).json()).by).toBe('Ravi');
    expect((await post('/api/alerts/nope/ack', {}, officer)).status).toBe(404);
    const desk = await (await call('/api/ranger', { headers: officer })).json();
    expect(desk.queue[0]).toMatchObject({ state: 'on_the_way', overdue: false });
  });
});

// ── Telegram ─────────────────────────────────────────────────────────────────
describe('telegram buttons', () => {
  it('round-trips callback data within Telegram\'s 64-byte limit', () => {
    const d = callbackData('alert', 'false_alarm', 'fld_mib3x9k2abc123');
    expect(d.length).toBeLessThanOrEqual(64);
    expect(parseCallback(d)).toEqual({ kind: 'alert', action: 'false_alarm', id: 'fld_mib3x9k2abc123' });
    expect(parseCallback(callbackData('report', 'confirmed', 'rpt_1'))).toEqual({ kind: 'report', action: 'confirmed', id: 'rpt_1' });
    for (const bad of ['', 'cw|x|c|a', 'cw|a|z|a', 'cw|a|c|bad id', 'xx|a|c|a', 42]) expect(parseCallback(bad)).toBeNull();
  });

  it('shows verdict + on-my-way buttons, then replaces them with the outcome', () => {
    const c = { lat: 15.05, lng: 76.62 };
    const fresh = actionKeyboard({ kind: 'alert', id: 'alt_1', coords: c, aoi_id: 'aoi_1' }, {}, 'https://cw.example.org');
    expect(fresh[0].map((b) => b.text)).toEqual(['✅ Confirmed', '❌ False alarm', '❔ Unsure']);
    expect(fresh[1][0].text).toBe('🚶 On my way');
    expect(fresh[2].map((b) => b.url)).toEqual([directionsUrl(c), 'https://cw.example.org/#/app/area/aoi_1']);

    const going = actionKeyboard({ kind: 'alert', id: 'alt_1', coords: c }, { ack: { alertId: 'alt_1', by: 'Ravi', via: 'telegram', at: NOW.toISOString() } }, null);
    expect(going[1][0].text).toMatch(/^🚶 Ravi on the way · \d\d:\d\d$/);
    expect(going.at(-1)!.map((b) => b.text)).toEqual(['🗺 Directions']);

    const done = actionKeyboard({ kind: 'alert', id: 'alt_1', coords: c }, { verification: { targetId: 'alt_1', kind: 'alert', verdict: 'confirmed', by: 'Ravi', at: NOW.toISOString() } }, null);
    expect(done).toHaveLength(2);
    expect(done[0][0].text).toMatch(/^✅ Confirmed on the ground · Ravi/);

    // Reports have no "on my way"
    expect(actionKeyboard({ kind: 'report', id: 'rpt_1', coords: c }, {}, null)).toHaveLength(2);
  });

  it('only builds app links for public URLs (Telegram rejects localhost buttons)', () => {
    expect(publicBase('https://canopywatch.example.org/')).toBe('https://canopywatch.example.org');
    for (const bad of [undefined, '', 'http://localhost:3000', 'http://192.168.1.4:3000', 'http://127.0.0.1', 'ftp://x.org', 'your_url_here', 'http://myhost'])
      expect(publicBase(bad)).toBeNull();
    expect(displayName({ first_name: 'Ravi', last_name: 'K', username: 'ravik' })).toBe('Ravi K (@ravik)');
    expect(displayName(undefined)).toBe('Telegram user');
  });

  it('TelegramChannel sends a location pin with buttons for real alerts, not for tests', async () => {
    const post = vi.fn(async () => ({ data: { ok: true } }));
    const tg = new TelegramChannel({ TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '42' }, post);
    await tg.send(alert('alt_9'), {});
    const loc = (post.mock.calls as any[]).find((c) => c[0].endsWith('/sendLocation'));
    expect(loc[1]).toMatchObject({ chat_id: '42', latitude: 15.05, longitude: 76.62 });
    expect(parseCallback(loc[1].reply_markup.inline_keyboard[0][0].callback_data)).toEqual({ kind: 'alert', action: 'confirmed', id: 'alt_9' });
    post.mockClear();
    await tg.send(alert('alt_t', { test: true }), {});
    expect((post.mock.calls as any[]).some((c) => c[0].endsWith('/sendLocation'))).toBe(false);
    // A failing pin never fails the alert
    const flaky = vi.fn(async (url: string) => { if (url.endsWith('/sendLocation')) throw new Error('boom'); return { data: { ok: true } }; });
    expect((await new TelegramChannel({ TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '42' }, flaky).send(alert('alt_8'), {})).ok).toBe(true);
  });
});

describe('telegram bot', () => {
  const setup = async (extra: Partial<ConstructorParameters<typeof TelegramBot>[0]> = {}) => {
    const store = new MemoryStore(() => NOW.getTime());
    const post = vi.fn(async (_url: string, _body: any) => ({ data: { ok: true, result: [] } }));
    const bot = new TelegramBot({ token: 'T', chatId: '-100', store, post, now: () => NOW, ...extra });
    const calls = (method: string) => post.mock.calls.filter((c) => c[0].endsWith(`/${method}`)).map((c) => c[1]);
    return { store, post, bot, calls };
  };
  const press = (data: string, chat = -100, msgId = 7) => ({
    update_id: 1, callback_query: { id: 'cq1', data, from: { first_name: 'Ravi', username: 'ravik' }, message: { message_id: msgId, chat: { id: chat } } },
  });

  it('records a verdict from a button press, updates the buttons and replies in the thread', async () => {
    const { store, bot, calls } = await setup();
    await store.pushAlert(alert('alt_1'));
    await bot.handleUpdate(press(callbackData('alert', 'confirmed', 'alt_1')));
    expect(await store.listVerifications()).toEqual([
      { targetId: 'alt_1', kind: 'alert', verdict: 'confirmed', by: 'Ravi (@ravik)', at: NOW.toISOString() },
    ]);
    expect(calls('answerCallbackQuery')[0].text).toMatch(/Recorded/);
    expect(calls('editMessageReplyMarkup')[0]).toMatchObject({ chat_id: '-100', message_id: 7 });
    expect(calls('editMessageReplyMarkup')[0].reply_markup.inline_keyboard[0][0].text).toMatch(/Confirmed on the ground/);
    expect(calls('sendMessage')[0]).toMatchObject({ reply_to_message_id: 7 });

    // A second press does not overwrite the first verdict
    await bot.handleUpdate(press(callbackData('alert', 'false_alarm', 'alt_1')));
    expect((await store.listVerifications())[0].verdict).toBe('confirmed');
    expect(calls('answerCallbackQuery')[1].text).toMatch(/Already marked/);
  });

  it('records "on my way", verifies citizen reports and ignores other chats', async () => {
    const { store, bot, calls } = await setup();
    await store.pushAlert(alert('alt_1'));
    await store.saveReport(report('rpt_1'), null);
    await bot.handleUpdate(press(callbackData('alert', 'on_my_way', 'alt_1')));
    expect(await store.listAcks()).toEqual([{ alertId: 'alt_1', by: 'Ravi (@ravik)', via: 'telegram', at: NOW.toISOString() }]);
    await bot.handleUpdate(press(callbackData('report', 'false_alarm', 'rpt_1')));
    expect((await store.listVerifications())[0]).toMatchObject({ targetId: 'rpt_1', kind: 'report', verdict: 'false_alarm' });

    await bot.handleUpdate(press(callbackData('alert', 'confirmed', 'alt_1'), 555));
    expect(calls('answerCallbackQuery').at(-1)).toMatchObject({ show_alert: true });
    expect((await store.listVerifications()).some((v) => v.targetId === 'alt_1')).toBe(false);
    await bot.handleUpdate(press(callbackData('alert', 'confirmed', 'alt_gone')));
    expect(calls('answerCallbackQuery').at(-1).text).toMatch(/no longer/);
    await bot.handleUpdate(press(callbackData('report', 'false_alarm', 'rpt_gone')));
    const last = calls('answerCallbackQuery').at(-1);
    expect(last.text).toMatch(/report is no longer on this VanRakshak server/);
    expect(last.text).toMatch(/same bot token/);
    expect(last.text.length).toBeLessThanOrEqual(200); // Telegram's limit for callback answers
  });

  it('answers /status, /today, /alerts and queues /scan', async () => {
    const startScan = vi.fn(async () => ({ aoi_id: 'aoi_new' }));
    const { store, bot, calls } = await setup({ startScan });
    await store.pushAlert(alert('alt_1'));
    const msg = (text: string, chat = -100) => ({ update_id: 2, message: { text, chat: { id: chat } } });

    await bot.handleUpdate(msg('/status@CanopyBot'));
    expect(calls('sendMessage').at(-1).text).toMatch(/Open alerts: <b>1<\/b>/);
    await bot.handleUpdate(msg('/today'));
    expect(calls('sendMessage').at(-1).text).toContain('Alert alt_1');
    await bot.handleUpdate(msg('/alerts'));
    expect(calls('sendMessage').at(-1).reply_markup.inline_keyboard[0]).toHaveLength(3);
    await bot.handleUpdate(msg('/scan 15.06, 76.63 Sandur north'));
    expect(startScan).toHaveBeenCalledWith({ lat: 15.06, lng: 76.63 }, 'Sandur north');
    expect(calls('sendMessage').at(-1).text).toContain('aoi_new');
    await bot.handleUpdate(msg('/scan nowhere'));
    expect(calls('sendMessage').at(-1).text).toContain('Usage');

    // Strangers learn the chat id, nothing else
    const before = startScan.mock.calls.length;
    await bot.handleUpdate(msg('/scan 15, 76', 999));
    await bot.handleUpdate(msg('/start', 999));
    expect(startScan.mock.calls.length).toBe(before);
    expect(calls('sendMessage').at(-1).text).toContain('999');
  });

  it('still posts a citizen report as text when the photo upload fails (e.g. a slow 1.4 MB upload timing out)', async () => {
    const { bot, calls, post } = await setup();
    post.mockImplementationOnce(async (url: string) => {
      if (url.endsWith('/sendPhoto')) throw new Error('timeout of 60000ms exceeded');
      return { data: { ok: true, result: [] } };
    });
    const ok = await bot.sendReport(report('rpt_photo', { photoMime: 'image/jpeg' }), Buffer.alloc(1_400_000), 'Asha');
    expect(ok).toBe(true);
    expect(calls('sendPhoto')).toHaveLength(1); // tried the photo first
    const rep = calls('sendMessage')[0];
    expect(rep.text).toContain('Citizen report');
    expect(rep.text).toContain("Photo couldn't be attached");
    expect(parseCallback(rep.reply_markup.inline_keyboard[0][0].callback_data)?.id).toBe('rpt_photo');
  });

  it('sends a report with a photo as one sendPhoto when the upload works', async () => {
    const { bot, calls } = await setup();
    expect(await bot.sendReport(report('rpt_ok', { photoMime: 'image/jpeg' }), Buffer.alloc(10), null as any)).toBe(true);
    expect(calls('sendPhoto')).toHaveLength(1);
    expect(calls('sendMessage')).toHaveLength(0);
  });

  it('parses /scan arguments', () => {
    expect(parseScanArgs('12.5 75.8')).toEqual({ coords: { lat: 12.5, lng: 75.8 }, name: '12.5000, 75.8000' });
    expect(parseScanArgs('95, 10')).toBeNull();
    expect(parseScanArgs('')).toBeNull();
  });

  it('posts citizen reports and escalations with buttons; long-poll advances the offset', async () => {
    const { bot, calls, post } = await setup({ escalationChatId: '-200' });
    expect(await bot.sendReport(report('rpt_1'), null, 'Asha')).toBe(true);
    const rep = calls('sendMessage')[0];
    expect(rep.text).toContain('Citizen report');
    expect(rep.text).toContain('Asha');
    expect(parseCallback(rep.reply_markup.inline_keyboard[0][0].callback_data)?.kind).toBe('report');
    expect(await bot.sendEscalation(alert('alt_1'), 30)).toBe(true);
    expect(calls('sendMessage')[1]).toMatchObject({ chat_id: '-200' });
    expect(calls('sendMessage')[1].text).toContain('No ranger has responded in 30 min');

    post.mockImplementationOnce(async () => ({ data: { ok: true, result: [{ update_id: 41, message: { text: '/help', chat: { id: -100 } } }] } }));
    expect(await bot.pollOnce(0)).toBe(1);
    expect(calls('sendMessage').at(-1).text).toContain('ranger bot');
    await bot.pollOnce(0);
    expect(calls('getUpdates').at(-1).offset).toBe(42);
  });
});

// ── Officer PDF + citizen receipt ────────────────────────────────────────────
describe('officer-grade PDF', () => {
  const img = () => {
    const data = Buffer.alloc(32 * 32 * 4, 120);
    return jpeg.encode({ data, width: 32, height: 32 }, 80).data.toString('base64');
  };
  const frame = (label: string, date: string) => ({ label, status: 'ok' as const, date, windowStart: '', windowEnd: '', sceneId: label, cloudFraction: 0, imageBase64: img(), detections: [] });
  const rec: AreaRecord = {
    aoi_id: 'aoi_x', status: 'done', updatedAt: '2026-12-04T00:00:00Z', coords: { lat: 15.0583, lng: 76.6271 }, name: 'Sandur', priority: 'high',
    frames: [frame('T0', '2026-11-21') as any], baseline: frame('T-365', '2025-12-31') as any,
    bbox: { minLat: 15.05, maxLat: 15.066, minLng: 76.62, maxLng: 76.636 }, extentKm: { width: 1.28, height: 1.28 },
    drivers: [{ type: 'mining', label: 'Mining expansion', area_sqkm: 0.03, confidence: 'high', evidence: [] }], lostSqKm: 0.032,
    isro: { state: 'Karnataka', layer: null, centre: null, classes: [], forestBaseline: true, source: '' } as any,
    protectedAreas: [{ name: 'Donimali', kind: 'Reserve Forest', strict: false }],
  };

  it('picks the legal provisions from what the scan found', () => {
    const laws = applicableLaws(rec);
    expect(laws.map((l) => l.section)).toEqual(['Section 2', 'Section 26', 'Sections 4(1) and 21']);
    expect(laws[0].act).toMatch(/Forest \(Conservation\) Act/);
    expect(laws[2].act).toMatch(/^Mines and Minerals/);
    expect(applicableLaws({ ...rec, lostSqKm: 0, legal: undefined })).toEqual([]);
    expect(applicableLaws({ ...rec, protectedAreas: [{ name: 'Bhadra', kind: 'Tiger Reserve', strict: true }], drivers: [] })
      .map((l) => l.section)).toEqual(expect.arrayContaining(['Section 29', 'Section 35(6)']));
  });

  it('adds summary, annotated imagery, provisions, sign-off and the integrity seal', () => {
    const doc = buildReportPdf(rec, NOW, {
      evidence: { ref: 'CW-20261204-1A2B3C4D', hash: 'ab'.repeat(32), issuedAt: NOW.toISOString() },
      verifyUrl: 'https://cw.example.org/#/evidence/CW-20261204-1A2B3C4D',
      verification: { targetId: 'alt_1', kind: 'alert', verdict: 'confirmed', by: 'RFO Kumar', at: NOW.toISOString(), distanceM: 35 },
    });
    const text = Buffer.from(doc.output('arraybuffer')).toString('latin1');
    for (const s of ['NEW FOREST LOSS', 'Provisions that may apply', 'Section 26', 'Field verification and sign-off', 'Range Forest Officer',
      'Evidence integrity', 'CW-20261204-1A2B3C4D', 'abababab', 'Confirmed by RFO Kumar', '35 m from the alert spot', 'north up', '500 m']) {
      expect(text).toContain(s);
    }
  });

  it('keeps a no-loss report on one page with no sign-off block', () => {
    const doc = buildReportPdf({ aoi_id: 'a', status: 'done', updatedAt: '2026-12-04T00:00:00Z' }, NOW,
      { evidence: { ref: 'CW-20261204-1A2B3C4D', hash: 'cd'.repeat(32), issuedAt: NOW.toISOString() } });
    const text = Buffer.from(doc.output('arraybuffer')).toString('latin1');
    expect(doc.getNumberOfPages()).toBe(1);
    expect(text).not.toContain('Range Forest Officer');
    expect(text).toContain('Evidence integrity');
  });

  it('builds a citizen receipt with the reference and fingerprint', () => {
    const doc = buildReceiptPdf(report('rpt_1'), {
      reporterName: 'Asha', evidence: { ref: 'CW-20261204-0A0B0C0D', hash: 'ef'.repeat(32), issuedAt: NOW.toISOString() },
    });
    const text = Buffer.from(doc.output('arraybuffer')).toString('latin1');
    expect(doc.getNumberOfPages()).toBe(1);
    for (const s of ['Acknowledgement of a citizen forest report', 'rpt_1', 'Tree felling / logging', 'CW-20261204-0A0B0C0D', 'Proof of filing', 'Thank you, Asha'])
      expect(text).toContain(s);
  });
});

describe('map framing', () => {
  it('frames every point with padding, and nothing when there are no points', async () => {
    const { pointsBounds } = await import('../src/lib/region');
    expect(pointsBounds([])).toBeNull();
    expect(pointsBounds([{ lat: 15, lng: 76 }, { lat: 12, lng: 75 }], 0.5)).toEqual([[11.5, 74.5], [15.5, 76.5]]);
  });
});
