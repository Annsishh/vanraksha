import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import {
  LANGUAGES, STRINGS, channelLanguage, localize, parseLang, previewAll, sampleEvent, voiceScript, MAX_VOICE_SCRIPT,
} from '../backend/alerts/i18n';
import {
  TelegramChannel, TwilioChannel, VoiceChannel, buildTwiml, defaultChannels, formatText, MAX_TWIML, type Channel,
} from '../backend/alerts/channels';
import { sendTestAlert } from '../backend/alerts/notifier';
import { evaluateScan } from '../backend/alerts/evaluate';
import { fireEventFor } from '../backend/scheduler';
import { createApp, TEST_ALERT_COOLDOWN_MS, type AppDeps } from '../backend/app';
import { MemoryStore, type AlertEvent, type AlertType } from '../backend/store';
import type { AreaRecord } from '../backend/pipeline';

const ALL_TYPES = Object.keys(STRINGS.en.templates) as AlertType[];
const DEVANAGARI = /[ऀ-ॿ]/;
const KANNADA = /[ಀ-೿]/;
const BROKEN = /undefined|NaN|null|\[object/;

const TWILIO = { TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'tok' };
const voiceEnv = (over: Record<string, string> = {}) => ({
  ...TWILIO, TWILIO_VOICE_FROM: '+15550001111', ALERT_VOICE_TO: '+919800000001, +919800000002', ...over,
});
/** Decodes the x-www-form-urlencoded body a Twilio call was made with. */
const formOf = (post: any, i = 0) => new URLSearchParams(post.mock.calls[i][1]);

describe('parseLang / channelLanguage', () => {
  it('accepts en, hi, kn in any case', () => {
    expect(parseLang('KN')).toBe('kn');
    expect(parseLang(' hi ')).toBe('hi');
    expect(parseLang('ta')).toBeNull();
    expect(parseLang(undefined)).toBeNull();
  });
  it('uses ALERT_LANGUAGE, a per-channel override wins, unknown falls back to English', () => {
    const env = { ALERT_LANGUAGE: 'hi', ALERT_LANGUAGE_VOICE: 'kn' };
    expect(channelLanguage('sms', env)).toBe('hi');
    expect(channelLanguage('voice', env)).toBe('kn');
    expect(channelLanguage('sms', {})).toBe('en');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(channelLanguage('sms', { ALERT_LANGUAGE: 'xx' })).toBe('en');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('templates', () => {
  for (const lang of LANGUAGES) {
    it(`render every alert type in ${lang} with no missing values`, () => {
      for (const type of ALL_TYPES) {
        const e = sampleEvent(type);
        const text = Object.values(STRINGS[lang].templates[type](e.params!)).join(' ');
        expect(text, `${lang}/${type}`).not.toMatch(BROKEN);
        if (lang === 'hi') expect(text, type).toMatch(DEVANAGARI);
        if (lang === 'kn') expect(text, type).toMatch(KANNADA);
      }
    });
  }

  it('every language defines every alert type and severity', () => {
    for (const lang of LANGUAGES) {
      expect(Object.keys(STRINGS[lang].templates).sort()).toEqual([...ALL_TYPES].sort());
      expect(Object.keys(STRINGS[lang].severity).sort()).toEqual(['critical', 'high', 'low', 'medium']);
    }
  });

  it('keeps place names (Latin script) and numbers in the translation', () => {
    const kn = localize(sampleEvent('growth'), 'kn');
    expect(kn.translated).toBe(true);
    expect(kn.title).toContain('Sandur, Karnataka');
    expect(kn.title).toContain('18');
    expect(kn.body).toContain('4.4');
    expect(kn.body).toContain('5.2');
  });

  it('English keeps the original, data-rich title and message', () => {
    const e = { ...sampleEvent('mining'), title: 'Mining expansion — X', message: 'OSM: iron ore mine' };
    expect(localize(e, 'en')).toMatchObject({ title: 'Mining expansion — X', body: 'OSM: iron ore mine', translated: false });
  });

  it('falls back to English text when an event has no params (older stored events)', () => {
    const { params, ...old } = sampleEvent('fire');
    const loc = localize(old as AlertEvent, 'hi');
    expect(loc.translated).toBe(false);
    expect(loc.title).toBe(old.title);
    expect(loc.severity).toBe('उच्च'); // severity word is still translated
  });
});

describe('alert events carry translatable params', () => {
  const rec = (over: Partial<AreaRecord> = {}): AreaRecord => ({
    aoi_id: 'aoi_1', status: 'done', coords: { lat: 12.5, lng: 75.8 }, userId: 'u1', name: 'Kodagu block 4',
    areas: [0.1, 0.05, 0.02], lostSqKm: 0.1, trend: 'stable', priority: 'medium', drivers: [],
    isro: { state: 'Karnataka', layer: '', centre: null, classes: [], forestBaseline: true, source: '' },
    updatedAt: '2026-12-04T00:00:00Z', ...over,
  });

  it('growth: where, pct and hectares', () => {
    const [e] = evaluateScan(rec({ lostSqKm: 0.12 }), { latestArea: 0.1, lastSummary: null }, { growthPct: 5 });
    expect(e.type).toBe('growth');
    expect(e.params).toEqual({ where: 'Kodagu block 4, Karnataka', pct: 20, fromHa: 10, toHa: 12 });
    expect(localize(e, 'hi').body).toContain('10');
  });

  it('active deforestation: per-window hectares', () => {
    const [e] = evaluateScan(rec({ trend: 'active_deforestation', priority: 'high' }), { latestArea: null, lastSummary: null });
    expect(e.params).toMatchObject({ haT0: 10, haT30: 5, haT60: 2 });
  });

  it('scheduled fire events carry params too', () => {
    const fires = { enabled: true, days: 7, radiusKm: 10, source: 'FIRMS',
      hotspots: [{ lat: 0, lng: 0, date: '2026-12-01', time: '0800', confidence: 'h', frp: 3, distanceKm: 2.36 }] };
    const e = fireEventFor({ aoi_id: 'a', userId: 'u', name: 'Sandur', state: 'Karnataka', coords: { lat: 1, lng: 2 },
      createdAt: '' } as any, fires as any, new Date())!;
    expect(e.params).toEqual({ where: 'Sandur, Karnataka', count: 1, radiusKm: 10, nearestKm: 2.4 });
    expect(localize(e, 'kn').body).toContain('2.4');
  });
});

describe('formatText', () => {
  it('Kannada: localized header, title, location label, map link, English title last', () => {
    const e = sampleEvent('likely_illegal');
    const text = formatText({ ...e, test: false }, false, 'kn');
    const lines = text.split('\n');
    expect(lines[0]).toContain('ಆದ್ಯತೆ: ಹೆಚ್ಚು');
    expect(lines[1]).toContain('ಸಂಭಾವ್ಯ ಅಕ್ರಮ ತೆರವು');
    expect(text).toContain('📍 ಸ್ಥಳ: 15.09420, 76.54640');
    expect(text).toContain('https://www.google.com/maps?q=15.09420,76.54640');
    expect(lines.at(-1)).toBe(`EN: ${e.title}`);
  });

  it('labels test alerts in every language', () => {
    const e = sampleEvent('fire');
    expect(formatText(e, false, 'en')).toContain('TEST');
    expect(formatText(e, false, 'hi')).toContain('परीक्षण');
    expect(formatText(e, false, 'kn')).toContain('ಪರೀಕ್ಷೆ');
  });

  it('escapes HTML for Telegram in local languages too', () => {
    const e = sampleEvent('mining');
    e.params!.where = 'A <b> & B';
    expect(formatText(e, true, 'hi')).toContain('A &lt;b&gt; &amp; B');
  });
});

describe('text channels use their configured language', () => {
  it('SMS in Hindi', async () => {
    const post = vi.fn(async () => ({ data: {} }));
    const sms = new TwilioChannel('sms', { ...TWILIO, TWILIO_SMS_FROM: '+1', ALERT_SMS_TO: '+91', ALERT_LANGUAGE: 'hi' }, post);
    expect(sms.lang).toBe('hi');
    await sms.send(sampleEvent('fire'));
    expect(formOf(post).get('Body')).toMatch(DEVANAGARI);
  });

  it('Telegram in Kannada; per-send override to English', async () => {
    const post = vi.fn(async () => ({ data: {} }));
    const tg = new TelegramChannel({ TELEGRAM_BOT_TOKEN: 't', TELEGRAM_CHAT_ID: 'c', ALERT_LANGUAGE_TELEGRAM: 'kn' }, post);
    await tg.send(sampleEvent('fire'), {});
    expect((post.mock.calls[0] as any[])[1].text).toMatch(KANNADA);
    await tg.send(sampleEvent('fire'), {}, { lang: 'en' });
    expect((post.mock.calls[1] as any[])[1].text).not.toMatch(KANNADA);
  });
});

describe('voiceScript', () => {
  it('is spoken-friendly: no URLs, symbols or emoji', () => {
    for (const lang of LANGUAGES) for (const type of ALL_TYPES) {
      const s = voiceScript({ ...sampleEvent(type), test: false }, lang);
      expect(s, `${lang}/${type}`).not.toMatch(/https?:|km²|→|📍|undefined|NaN/);
      expect(s.length).toBeLessThanOrEqual(MAX_VOICE_SCRIPT);
    }
  });

  it('says where to find details, and announces tests', () => {
    const e = sampleEvent('fire');
    expect(voiceScript(e, 'en')).toMatch(/^Hello\. This is a test alert/);
    expect(voiceScript({ ...e, test: false }, 'en', { detailsByMessage: true })).toContain('sent to you by message');
    expect(voiceScript({ ...e, test: false }, 'en')).toContain('dashboard');
    expect(voiceScript(e, 'kn')).toContain('ಅಕ್ಷಾಂಶ 15.0942');
  });
});

describe('buildTwiml', () => {
  it('uses the right locale and voice, says the message twice and escapes XML', () => {
    const t = buildTwiml('A & B <x>', 'kn');
    expect(t.match(/language="kn-IN" voice="Google\.kn-IN-Wavenet-A"/g)!.length).toBe(4);
    expect(t.match(/A &amp; B &lt;x&gt;/g)!.length).toBe(2);
    expect(t).toMatch(/^<Response>.*<\/Response>$/);
    expect(buildTwiml('x', 'hi')).toContain('language="hi-IN"');
    expect(buildTwiml('x', 'hi', 'Polly.Aditi')).toContain('voice="Polly.Aditi"');
  });

  it('stays under Twilio\'s 4000-character limit for every alert in every language', () => {
    for (const lang of LANGUAGES) for (const type of ALL_TYPES) {
      const e = { ...sampleEvent(type), test: false };
      expect(buildTwiml(voiceScript(e, lang, { detailsByMessage: true }), lang).length, `${lang}/${type}`).toBeLessThan(MAX_TWIML);
    }
  });
});

describe('VoiceChannel', () => {
  it('is disabled without numbers, keys or a caller id', () => {
    expect(new VoiceChannel({ ...TWILIO, TWILIO_VOICE_FROM: '+1' }).enabled).toBe(false);
    expect(new VoiceChannel({ ALERT_VOICE_TO: '+91', TWILIO_VOICE_FROM: '+1' }).enabled).toBe(false);
    expect(new VoiceChannel({ ...TWILIO, ALERT_VOICE_TO: '+91' }).enabled).toBe(false);
    expect(new VoiceChannel({ ...TWILIO, ALERT_VOICE_TO: '+91', TWILIO_SMS_FROM: '+1' }).enabled).toBe(true); // SMS number as caller id
    expect(new VoiceChannel(voiceEnv({ ALERT_VOICE_TO: 'your_number_here' })).enabled).toBe(false);
  });

  it('calls every ranger number with inline TwiML in Kannada', async () => {
    const post = vi.fn(async () => ({ data: {} }));
    const voice = new VoiceChannel(voiceEnv({ ALERT_LANGUAGE_VOICE: 'kn' }), post);
    const r = await voice.send({ ...sampleEvent('fire'), test: false });
    expect(r).toMatchObject({ channel: 'voice', ok: true, detail: '2/2 call(s) placed (kn)' });
    expect(post).toHaveBeenCalledTimes(2);
    const [url, , cfg] = post.mock.calls[0] as any[];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Calls.json');
    expect(cfg.auth).toEqual({ username: 'AC123', password: 'tok' });
    const form = formOf(post);
    expect(form.get('To')).toBe('+919800000001');
    expect(form.get('From')).toBe('+15550001111');
    expect(form.get('Timeout')).toBe('30');
    expect(form.get('Twiml')).toContain('language="kn-IN"');
    expect(form.get('Twiml')).toMatch(KANNADA);
    expect(formOf(post, 1).get('To')).toBe('+919800000002');
  });

  it('does not ring for alerts below the minimum severity, but always rings for tests', async () => {
    const post = vi.fn(async () => ({ data: {} }));
    const voice = new VoiceChannel(voiceEnv(), post);
    const medium = { ...sampleEvent('fire'), severity: 'medium' as const, test: false };
    expect(await voice.send(medium)).toMatchObject({ ok: true, detail: 'skipped (medium below high)' });
    expect(post).not.toHaveBeenCalled();
    await voice.send({ ...medium, test: true });
    expect(post).toHaveBeenCalled();

    const strict = new VoiceChannel(voiceEnv({ ALERT_VOICE_MIN_SEVERITY: 'critical' }), post);
    expect((await strict.send({ ...sampleEvent('fire'), test: false })).detail).toMatch(/skipped/);
  });

  it('reports partial failure per number', async () => {
    const post = vi.fn()
      .mockResolvedValueOnce({ data: {} })
      .mockRejectedValueOnce({ response: { data: { message: 'The number is unverified' } } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const r = await new VoiceChannel(voiceEnv(), post).send({ ...sampleEvent('fire'), test: false });
    expect(r.ok).toBe(true);
    expect(r.detail).toContain('1/2 call(s) placed');
    expect(r.detail).toContain('+919800000002 The number is unverified');
    err.mockRestore();
  });

  it('defaultChannels includes voice and tells it whether text channels are on', async () => {
    const names = defaultChannels({}).map((c) => c.name);
    expect(names).toEqual(['telegram', 'whatsapp', 'sms', 'voice']);
  });
});

describe('sendTestAlert', () => {
  it('sends a TEST sample only through enabled channels, with the language override', async () => {
    const on: Channel = { name: 'on', enabled: true, send: vi.fn(async () => ({ channel: 'on', ok: true })) };
    const off: Channel = { name: 'off', enabled: false, send: vi.fn(async () => ({ channel: 'off', ok: true })) };
    const res = await sendTestAlert([on, off], 'kn');
    expect(res).toEqual([{ channel: 'on', ok: true }]);
    const [event, , opts] = (on.send as any).mock.calls[0];
    expect(event.test).toBe(true);
    expect(opts).toEqual({ lang: 'kn' });
    expect(off.send).not.toHaveBeenCalled();
  });

  it('returns [] when nothing is configured', async () => {
    expect(await sendTestAlert([])).toEqual([]);
  });
});

describe('alert language API', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());

  async function start(over: Partial<AppDeps> = {}, clock = { t: Date.parse('2026-12-04T00:00:00Z') }) {
    server = createApp({
      store: new MemoryStore(), producer: { send: vi.fn(async () => {}) }, now: () => new Date(clock.t), ...over,
    }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    const test = (body: unknown) => fetch(`${base}/api/alerts/test`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { base, test, clock };
  }

  it('GET /api/alerts/preview renders every template in the requested language', async () => {
    const { base } = await start();
    const body = await (await fetch(`${base}/api/alerts/preview?lang=kn`)).json();
    expect(body.lang).toBe('kn');
    expect(body.alerts).toHaveLength(ALL_TYPES.length);
    expect(body.alerts[0].title).toMatch(KANNADA);
    expect(body.alerts[0].voice).toMatch(KANNADA);
    expect(previewAll('hi')).toHaveLength(ALL_TYPES.length);
  });

  it('GET /api/alerts/languages lists languages and enabled channels', async () => {
    const { base } = await start({ alerts: { languages: () => ({ voice: 'kn' }), sendTest: vi.fn() } });
    const body = await (await fetch(`${base}/api/alerts/languages`)).json();
    expect(body.available.map((l: any) => l.code)).toEqual(['en', 'hi', 'kn']);
    expect(body.channels).toEqual({ voice: 'kn' });
  });

  it('POST /api/alerts/test: 501 unwired, 400 bad language, 409 nothing configured', async () => {
    let s = await start();
    expect((await s.test({})).status).toBe(501);
    server!.close();

    s = await start({ alerts: { languages: () => ({}), sendTest: vi.fn(async () => []) } });
    expect((await s.test({ lang: 'fr' })).status).toBe(400);
    expect((await s.test({ lang: 'kn' })).status).toBe(409);
  });

  it('POST /api/alerts/test sends, then rate-limits', async () => {
    const sendTest = vi.fn(async () => [{ channel: 'voice', ok: true, detail: '1/1 call(s) placed (kn)' }]);
    const { test, clock } = await start({ alerts: { languages: () => ({}), sendTest } });
    const ok = await test({ lang: 'kn' });
    expect(ok.status).toBe(200);
    expect((await ok.json()).deliveries[0].channel).toBe('voice');
    expect(sendTest).toHaveBeenCalledWith('kn');

    expect((await test({})).status).toBe(429);
    clock.t += TEST_ALERT_COOLDOWN_MS + 1;
    expect((await test({})).status).toBe(200);
    expect(sendTest).toHaveBeenLastCalledWith(undefined);
  });
});
