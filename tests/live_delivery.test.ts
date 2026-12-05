import { describe, it, expect, vi } from 'vitest';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { handleAlertEvent } from '../backend/alerts/notifier';
import { TelegramChannel, type Channel } from '../backend/alerts/channels';
import { TelegramBot } from '../backend/alerts/telegram_bot';
import { shrinkPhoto, TELEGRAM_PHOTO_MAX_PX } from '../backend/alerts/photo_shrink';
import { MemoryStore, type AlertEvent, type CitizenReport, type LiveEvent } from '../backend/store';
import { LIVE_TYPES } from '../src/lib/live';

const event: AlertEvent = {
  id: 'alt_live_1', dedupKey: 'live:1', aoi_id: 'aoi_live', type: 'likely_illegal', severity: 'critical',
  title: 'Likely illegal clearing', message: 'm', coords: { lat: 22.85, lng: 82.76 }, createdAt: '2026-12-05T00:00:00Z',
} as AlertEvent;

describe('alerts go live before the channels finish', () => {
  it('publishes the alert first, then its delivery results', async () => {
    const store = new MemoryStore();
    const seen: LiveEvent[] = [];
    store.subscribeLive((e) => seen.push(e));
    let finishTelegram!: () => void;
    const slow = new Promise<void>((r) => { finishTelegram = r; });
    const channels: Channel[] = [{ name: 'telegram', enabled: true, send: vi.fn(async () => { await slow; return { channel: 'telegram', ok: true }; }) }];

    const done = handleAlertEvent(event, { store, channels });
    await vi.waitFor(() => expect(seen.some((e) => e.type === 'alert')).toBe(true));

    // Telegram is still uploading, yet the alert is already stored and live, marked "sending"
    const live = (await store.listAlerts())[0];
    expect(live.id).toBe('alt_live_1');
    expect(live.deliveries).toBeUndefined();
    expect(seen.some((e) => e.type === 'delivery')).toBe(false);

    finishTelegram();
    expect((await done).sent).toBe(true);
    expect((await store.listAlerts())[0].deliveries).toEqual([{ channel: 'telegram', ok: true }]);
    const delivery = seen.find((e) => e.type === 'delivery');
    expect(delivery).toMatchObject({ type: 'delivery', alertId: 'alt_live_1', deliveries: [{ channel: 'telegram', ok: true }] });
    expect(seen.filter((e) => e.type === 'alert')).toHaveLength(1); // no second "new alert" (no double alarm on phones)
  });
});

describe('the website listens for every live event type', () => {
  it('includes the types that were silently dropped before', () => {
    for (const t of ['ack', 'escalation', 'transfer_rejected', 'delivery', 'alert', 'scan', 'report'] as const) expect(LIVE_TYPES).toContain(t);
  });
});

describe('Telegram never loses a message to a failed photo upload', () => {
  it('alert: media group fails → the alert is sent as text', async () => {
    const post = vi.fn(async (url: string) => {
      if (url.endsWith('/sendMediaGroup')) throw new Error('timeout of 30000ms exceeded');
      return { data: { ok: true } };
    });
    const tg = new TelegramChannel({ TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '42' }, post as any);
    expect(await tg.send(event, { before: 'AAAA', after: 'BBBB' })).toEqual({ channel: 'telegram', ok: true });
    const urls = post.mock.calls.map((c) => (c as any[])[0] as string);
    expect(urls).toEqual(['https://api.telegram.org/botT/sendMediaGroup', 'https://api.telegram.org/botT/sendMessage', 'https://api.telegram.org/botT/sendLocation']);
    expect((post.mock.calls[1] as any[])[1].text).toContain('Likely illegal clearing');
  });

  it('report: a big phone photo is shrunk to a ≤1280 px JPEG before upload', async () => {
    const post = vi.fn(async (_url: string, _body: any) => ({ data: { ok: true } }));
    const bot = new TelegramBot({ token: 'T', chatId: '-100', store: new MemoryStore(), post });
    const report: CitizenReport = {
      id: 'rpt_big', coords: { lat: 15, lng: 76 }, category: 'logging', note: 'n', photoMime: 'image/png',
      createdAt: '2026-12-05T00:00:00Z', nearbyAois: [], locationSource: 'device',
    } as CitizenReport;
    const big = noisyPng(2400, 1600);
    expect(await bot.sendReport(report, big)).toBe(true);
    const form = post.mock.calls.find((c) => c[0].endsWith('/sendPhoto'))![1] as FormData;
    const sent = form.get('photo') as Blob;
    expect(sent.type).toBe('image/jpeg');
    expect(sent.size).toBeLessThan(big.length / 3);
    const img = jpeg.decode(Buffer.from(await sent.arrayBuffer()));
    expect(Math.max(img.width, img.height)).toBe(TELEGRAM_PHOTO_MAX_PX);
  });
});

describe('shrinkPhoto', () => {
  it('keeps the aspect ratio and flattens transparency onto white', () => {
    const png = PNG.sync.read(noisyPng(2560, 1280));
    for (let y = 0; y < 200; y++) for (let x = 0; x < 200; x++) png.data[(y * 2560 + x) * 4 + 3] = 0; // transparent corner
    const out = shrinkPhoto(PNG.sync.write(png), 'image/png') as any;
    expect([out.width, out.height]).toEqual([1280, 640]);
    const px = jpeg.decode(out.data);
    expect(px.data[0]).toBeGreaterThan(245); // white, not black

    // An image that is already small stays as it is
    const tiny = PNG.sync.write(new PNG({ width: 64, height: 64 }));
    expect(shrinkPhoto(tiny, 'image/png')).toEqual({ data: tiny, mime: 'image/png' });
  });

  it('returns the original for formats it cannot read (WebP) or broken files', () => {
    const webp = Buffer.from('RIFF....WEBPVP8 ');
    expect(shrinkPhoto(webp, 'image/webp')).toEqual({ data: webp, mime: 'image/webp' });
    const junk = Buffer.from('not a png');
    expect(shrinkPhoto(junk, 'image/png')).toEqual({ data: junk, mime: 'image/png' });
  });
});

/** A PNG that doesn't compress well, like a real photo. */
function noisyPng(w: number, h: number): Buffer {
  const png = new PNG({ width: w, height: h });
  let seed = 7;
  for (let i = 0; i < png.data.length; i += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    png.data[i] = seed & 255; png.data[i + 1] = (seed >> 8) & 255; png.data[i + 2] = (seed >> 16) & 255; png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}
