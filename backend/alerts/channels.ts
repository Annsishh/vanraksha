import axios from 'axios';
import type { AlertEvent } from '../store';
import { alsoLine, channelLanguage, localize, voiceScript, STRINGS, type Lang } from './i18n';
import { offlineAppLink } from '../alert_link';
import { publicBase } from './telegram_ui';
import { storeTwiml } from './voice_twiml';
import { actionKeyboard } from './telegram_ui';

// ---------------------------------------------------------------------------
// Delivery channels. Each reports whether it is configured; unconfigured
// channels log the message instead of failing.
//   Telegram: TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID (free, @BotFather)
//   Twilio:   TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN, and
//             TWILIO_SMS_FROM + ALERT_SMS_TO and/or TWILIO_WHATSAPP_FROM + ALERT_WHATSAPP_TO
//   Voice:    TWILIO_ACCOUNT_SID + TWILIO_AUTH_TOKEN + ALERT_VOICE_TO (comma-separated),
//             caller id TWILIO_VOICE_FROM (falls back to TWILIO_SMS_FROM)
// Language per channel: ALERT_LANGUAGE (en | hi | kn), overridable per channel
// with ALERT_LANGUAGE_TELEGRAM / _WHATSAPP / _SMS / _VOICE.
// ---------------------------------------------------------------------------

export interface DeliveryResult { channel: string; ok: boolean; detail?: string; }

export interface AlertImages { before?: string | null; after?: string | null; beforeLabel?: string; afterLabel?: string; }

export interface SendOptions {
  /** Overrides the channel's configured language (used by test alerts). */
  lang?: Lang;
}

export interface Channel {
  name: string;
  enabled: boolean;
  /** Language this channel writes/speaks in (English if omitted). */
  lang?: Lang;
  send(event: AlertEvent, images: AlertImages, opts?: SendOptions): Promise<DeliveryResult>;
}

type Post = (url: string, body: any, config?: any) => Promise<{ data: any }>;

const PLACEHOLDER = /^your_|_here$/;
const real = (v: string | undefined) => (v && !PLACEHOLDER.test(v.trim()) ? v.trim() : null);

/** Link to the area's page in the app when PUBLIC_URL is set (e.g. https://canopywatch.example). */
export const appLink = (e: AlertEvent, base = process.env.PUBLIC_URL?.trim()) =>
  base && !PLACEHOLDER.test(base) ? `${base.replace(/\/$/, '')}/#/app/area/${e.aoi_id}` : null;

export const mapsLink = (e: AlertEvent) => `https://www.google.com/maps?q=${e.coords.lat.toFixed(5)},${e.coords.lng.toFixed(5)}&t=k`;

const SEVERITY_ICON: Record<string, string> = { critical: '🚨', high: '🔴', medium: '🟠', low: '🟢' };

export function formatText(e: AlertEvent, html = false, lang: Lang = 'en'): string {
  const esc = (s: string) => (html ? s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : s);
  const b = (s: string) => (html ? `<b>${esc(s)}</b>` : s);
  const icon = SEVERITY_ICON[e.severity] ?? '⚠️';

  const found = typeof e.params?.autopilot === 'string' ? e.params.autopilot : null;
  if (lang === 'en') {
    return [
      `${icon} ${b(`VanRakshak ${e.simulation ? `${STRINGS.en.simulation} · ` : ''}${e.test ? 'TEST · ' : ''}${e.severity.toUpperCase()}`)}`,
      b(e.title),
      ...(found ? [esc(STRINGS.en.autopilot(found))] : []),
      esc(e.message),
      ...(e.also?.length ? [esc(alsoLine(e, 'en'))] : []),
      `📍 ${e.coords.lat.toFixed(5)}, ${e.coords.lng.toFixed(5)}`,
      mapsLink(e),
      ...(appLink(e) ? [`Report: ${appLink(e)}`] : []),
    ].join('\n');
  }

  // Local language first; the English title is kept as a last line so the
  // alert can be forwarded to officers who don't read this language.
  const s = STRINGS[lang];
  const loc = localize(e, lang);
  return [
    `${icon} ${b(`VanRakshak ${e.simulation ? `${s.simulation} · ` : ''}${e.test ? `${s.test} · ` : ''}${loc.priorityLabel}: ${loc.severity}`)}`,
    b(loc.title),
    ...(found ? [esc(s.autopilot(found))] : []),
    esc(loc.body),
    ...(e.also?.length ? [esc(alsoLine(e, lang))] : []),
    `📍 ${s.location}: ${e.coords.lat.toFixed(5)}, ${e.coords.lng.toFixed(5)}`,
    mapsLink(e),
    ...(appLink(e) ? [`${s.report}: ${appLink(e)}`] : []),
    ...(loc.translated ? [esc(`EN: ${e.title}`)] : []),
  ].join('\n');
}

/**
 * SMS text: the link that opens the alert in the phone app goes right under the
 * header, so the 600-character cut never removes it. The alert is packed into
 * the link itself, so it opens with mobile data off (backend/alert_link.ts).
 */
export function smsText(e: AlertEvent, lang: Lang = 'en', base = process.env.PUBLIC_URL): string {
  const [head, ...rest] = formatText(e, false, lang).split('\n');
  const link = offlineAppLink(e, base);
  return [head, ...(link ? [link] : []), ...rest].join('\n');
}

export class TelegramChannel implements Channel {
  name = 'telegram';
  lang: Lang;
  private token: string | null;
  private chatId: string | null;
  constructor(env: NodeJS.ProcessEnv = process.env, private post: Post = axios.post) {
    this.token = real(env.TELEGRAM_BOT_TOKEN);
    this.chatId = real(env.TELEGRAM_CHAT_ID);
    this.lang = channelLanguage('telegram', env);
  }
  get enabled() { return !!(this.token && this.chatId); }
  /** Bot token + group chat, for the bot that receives button presses and commands. */
  get credentials() { return this.enabled ? { token: this.token!, chatId: this.chatId! } : null; }

  async send(e: AlertEvent, images: AlertImages, opts: SendOptions = {}): Promise<DeliveryResult> {
    if (!this.enabled) {
      console.log(`[Alerts][telegram:disabled] ${e.title}`);
      return { channel: this.name, ok: false, detail: 'not configured' };
    }
    const api = `https://api.telegram.org/bot${this.token}`;
    const caption = formatText(e, true, opts.lang ?? this.lang).slice(0, 1024);
    try {
      const photos = [
        images.before ? { data: images.before, label: images.beforeLabel ?? 'Before' } : null,
        images.after ? { data: images.after, label: images.afterLabel ?? 'Now' } : null,
      ].filter((p): p is { data: string; label: string } => !!p);

      if (photos.length) {
        const form = new FormData();
        form.append('chat_id', this.chatId!);
        form.append('media', JSON.stringify(photos.map((p, i) => ({
          type: 'photo', media: `attach://photo${i}`,
          ...(i === photos.length - 1 ? { caption, parse_mode: 'HTML' } : { caption: p.label }),
        }))));
        photos.forEach((p, i) => form.append(`photo${i}`, new Blob([Buffer.from(p.data, 'base64')], { type: 'image/jpeg' }), `photo${i}.jpg`));
        // A slow uplink must not cost the ranger the alert: fall back to text.
        await this.post(`${api}/sendMediaGroup`, form, { timeout: 30000 }).catch(async (err: any) => {
          console.warn(`[Alerts][telegram] photos not sent, sending text only: ${err?.response?.data?.description ?? err?.message}`);
          await this.post(`${api}/sendMessage`, { chat_id: this.chatId, text: caption, parse_mode: 'HTML' }, { timeout: 15000 });
        });
      } else {
        await this.post(`${api}/sendMessage`, { chat_id: this.chatId, text: caption, parse_mode: 'HTML' }, { timeout: 15000 });
      }
      // A map pin the ranger can tap for navigation, carrying the action buttons
      // (✅ / ❌ / ❔ / 🚶). Test alerts aren't stored, so they get no buttons.
      // A failure here never fails the alert itself.
      if (!e.test) {
        await this.post(`${api}/sendLocation`, {
          chat_id: this.chatId, latitude: e.coords.lat, longitude: e.coords.lng,
          reply_markup: { inline_keyboard: actionKeyboard({ kind: 'alert', id: e.id, coords: e.coords, aoi_id: e.aoi_id || undefined }) },
        }, { timeout: 15000 }).catch((err: any) => console.warn(`[Alerts][telegram] action buttons not sent: ${err?.response?.data?.description ?? err?.message}`));
      }
      return { channel: this.name, ok: true };
    } catch (err: any) {
      const detail = err?.response?.data?.description ?? err?.message ?? String(err);
      console.error(`[Alerts][telegram] ${detail}`);
      return { channel: this.name, ok: false, detail };
    }
  }
}

export class TwilioChannel implements Channel {
  lang: Lang;
  private sid: string | null;
  private token: string | null;
  private from: string | null;
  private to: string | null;
  constructor(public name: 'sms' | 'whatsapp', env: NodeJS.ProcessEnv = process.env, private post: Post = axios.post) {
    this.sid = real(env.TWILIO_ACCOUNT_SID);
    this.token = real(env.TWILIO_AUTH_TOKEN);
    this.from = real(name === 'sms' ? env.TWILIO_SMS_FROM : env.TWILIO_WHATSAPP_FROM);
    this.to = real(name === 'sms' ? env.ALERT_SMS_TO : env.ALERT_WHATSAPP_TO);
    this.lang = channelLanguage(name, env);
  }
  get enabled() { return !!(this.sid && this.token && this.from && this.to); }

  async send(e: AlertEvent, _images: AlertImages = {}, opts: SendOptions = {}): Promise<DeliveryResult> {
    if (!this.enabled) {
      console.log(`[Alerts][${this.name}:disabled] ${e.title}`);
      return { channel: this.name, ok: false, detail: 'not configured' };
    }
    const prefix = this.name === 'whatsapp' ? 'whatsapp:' : '';
    const withPrefix = (n: string) => (n.startsWith(prefix) ? n : `${prefix}${n}`);
    const body = new URLSearchParams({
      To: withPrefix(this.to!), From: withPrefix(this.from!),
      Body: (this.name === 'sms' ? smsText(e, opts.lang ?? this.lang) : formatText(e, false, opts.lang ?? this.lang)).slice(0, this.name === 'sms' ? 600 : 1500),
    });
    try {
      await this.post(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Messages.json`, body.toString(), {
        auth: { username: this.sid!, password: this.token! },
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000,
      });
      return { channel: this.name, ok: true };
    } catch (err: any) {
      const detail = err?.response?.data?.message ?? err?.message ?? String(err);
      console.error(`[Alerts][${this.name}] ${detail}`);
      return { channel: this.name, ok: false, detail };
    }
  }
}

// ---------------------------------------------------------------------------
// Voice calls: works on any phone, including basic feature phones, and doesn't
// require the ranger to read. Twilio speaks the alert twice in the chosen
// language. By default only high/critical alerts ring a phone.
// ---------------------------------------------------------------------------

const SEVERITY_RANK: Record<string, number> = { low: 0, medium: 1, high: 2, critical: 3 };

/** Twilio <Say> voice + locale per language (Kannada has Google voices only). */
export const VOICES: Record<Lang, { language: string; voice: string }> = {
  en: { language: 'en-IN', voice: 'Google.en-IN-Wavenet-A' },
  hi: { language: 'hi-IN', voice: 'Google.hi-IN-Wavenet-A' },
  kn: { language: 'kn-IN', voice: 'Google.kn-IN-Wavenet-A' },
};

export const MAX_TWIML = 4000; // Twilio's limit for the inline Twiml parameter

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&apos;');

/** Inline TwiML: the message, a pause, "repeating", the message again, goodbye. */
export function buildTwiml(script: string, lang: Lang, voiceOverride?: string | null): string {
  const { language, voice } = VOICES[lang];
  const s = STRINGS[lang].voice;
  const say = (text: string) => `<Say language="${language}" voice="${xml(voiceOverride || voice)}">${xml(text)}</Say>`;
  return `<Response>${say(script)}<Pause length="1"/>${say(s.repeat)}${say(script)}<Pause length="1"/>${say(s.end)}</Response>`;
}

export class VoiceChannel implements Channel {
  name = 'voice';
  lang: Lang;
  private sid: string | null;
  private token: string | null;
  private from: string | null;
  private to: string[];
  private voiceOverride: string | null;
  private publicUrl: string | undefined;
  readonly minSeverity: string;
  constructor(
    env: NodeJS.ProcessEnv = process.env,
    private post: Post = axios.post,
    /** True when SMS/WhatsApp/Telegram also deliver, so the call can say "map link sent by message". */
    private textChannelsEnabled = false
  ) {
    this.sid = real(env.TWILIO_ACCOUNT_SID);
    this.token = real(env.TWILIO_AUTH_TOKEN);
    this.from = real(env.TWILIO_VOICE_FROM) ?? real(env.TWILIO_SMS_FROM);
    this.to = (real(env.ALERT_VOICE_TO) ?? '').split(',').map((n) => n.trim()).filter(Boolean);
    this.voiceOverride = real(env.ALERT_VOICE_NAME);
    this.publicUrl = env.PUBLIC_URL;
    this.lang = channelLanguage('voice', env);
    const min = (env.ALERT_VOICE_MIN_SEVERITY ?? 'high').trim().toLowerCase();
    this.minSeverity = min in SEVERITY_RANK ? min : 'high';
  }
  get enabled() { return !!(this.sid && this.token && this.from && this.to.length); }

  async send(e: AlertEvent, _images: AlertImages = {}, opts: SendOptions = {}): Promise<DeliveryResult> {
    if (!this.enabled) {
      console.log(`[Alerts][voice:disabled] ${e.title}`);
      return { channel: this.name, ok: false, detail: 'not configured' };
    }
    // Calls interrupt people (and cost money): only ring for urgent alerts. Test alerts always ring.
    if (!e.test && (SEVERITY_RANK[e.severity] ?? 0) < SEVERITY_RANK[this.minSeverity]) {
      return { channel: this.name, ok: true, detail: `skipped (${e.severity} below ${this.minSeverity})` };
    }
    const lang = opts.lang ?? this.lang;
    const twiml = buildTwiml(voiceScript(e, lang, { detailsByMessage: this.textChannelsEnabled }), lang, this.voiceOverride);
    if (twiml.length > MAX_TWIML) {
      return { channel: this.name, ok: false, detail: `voice message too long (${twiml.length} > ${MAX_TWIML} chars)` };
    }

    // With a public PUBLIC_URL, Twilio fetches the script from us (trial accounts refuse inline Twiml)
    const base = publicBase(this.publicUrl);
    const script = base ? { Url: `${base}/api/voice/twiml/${storeTwiml(twiml)}` } : { Twiml: twiml, Timeout: '30' };
    const results = await Promise.all(this.to.map(async (to) => {
      const body = new URLSearchParams({ To: to, From: this.from!, ...script });
      try {
        await this.post(`https://api.twilio.com/2010-04-01/Accounts/${this.sid}/Calls.json`, body.toString(), {
          auth: { username: this.sid!, password: this.token! },
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 15000,
        });
        return { to, ok: true as const };
      } catch (err: any) {
        const detail = err?.response?.data?.message ?? err?.message ?? String(err);
        console.error(`[Alerts][voice] ${to}: ${detail}`);
        return { to, ok: false as const, detail };
      }
    }));

    const failed = results.filter((r) => !r.ok);
    const okCount = results.length - failed.length;
    return {
      channel: this.name,
      ok: okCount > 0,
      detail: `${okCount}/${results.length} call(s) placed (${lang})` +
        (failed.length ? `; failed: ${failed.map((f) => `${f.to} ${f.detail}`).join('; ')}` : ''),
    };
  }
}

export function defaultChannels(env: NodeJS.ProcessEnv = process.env): Channel[] {
  const text: Channel[] = [new TelegramChannel(env), new TwilioChannel('whatsapp', env), new TwilioChannel('sms', env)];
  return [...text, new VoiceChannel(env, axios.post, text.some((c) => c.enabled))];
}
