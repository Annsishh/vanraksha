import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { issueToken } from '../backend/auth';
import { MemoryStore, type AlertEvent } from '../backend/store';
import { transferRoutes } from '../backend/field_transfer';
import { makeEnvelope, checkPayload, alertPayload, verifyFingerprint, MAX_PHOTO_CHARS } from '../mobile-app/src/lib/transfer';

// Photos in field checks and satellite thumbnails in passed-on alerts:
// covered by the fingerprint (a swapped photo is tampering), size-capped.

const ALERT: AlertEvent = { id: 'alt_1', aoi_id: 'aoi_1', type: 'mining', severity: 'high', title: 't', message: 'm', coords: { lat: 15.09, lng: 76.54 }, name: 'n', dedupKey: 'k', createdAt: '2026-12-05T08:00:00Z' };
const jpeg = (chars: number) => `/9j/${'A'.repeat(chars - 4)}`;

describe('photos and thumbnails in packets', () => {
  it('a check keeps a small photo; the fingerprint covers it', () => {
    const p = checkPayload({ alertId: 'alt_1', verdict: 'confirmed', at: '2026-12-05T09:00:00Z', photo: jpeg(9000) });
    expect(p.photo).toHaveLength(9000);
    const env = makeEnvelope('check', p, 'Phone A');
    expect(verifyFingerprint({ ...env, payload: { ...p, photo: jpeg(8000) } })).toBe(false); // swapped photo = tampering
    // An oversized or non-JPEG photo is dropped rather than sent
    expect(checkPayload({ alertId: 'a', verdict: 'unsure', at: 'x', photo: jpeg(MAX_PHOTO_CHARS + 10) }).photo).toBeUndefined();
    expect(checkPayload({ alertId: 'a', verdict: 'unsure', at: 'x', photo: 'iVBORw0KGgo' }).photo).toBeUndefined();
  });

  it('a passed-on alert can carry before/after thumbnails', () => {
    const p = alertPayload(ALERT, { before: jpeg(6000), after: jpeg(7000) });
    expect(p.images).toEqual({ before: jpeg(6000), after: jpeg(7000) });
    expect(alertPayload(ALERT, { before: jpeg(MAX_PHOTO_CHARS + 1) }).images).toBeUndefined();
  });
});

describe('server: photos with field checks', () => {
  let server: Server | undefined;
  afterEach(() => server?.close());
  async function start() {
    const store = new MemoryStore();
    await store.pushAlert(ALERT);
    server = createApp({ store, producer: { send: vi.fn(async () => {}) }, auth: { pin: null, secret: 'x' }, routes: [transferRoutes({ store })] }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    const post = (p: string, body: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { store, post };
  }

  it('stores a photo sent with a direct check or a relayed one; refuses an oversized one', async () => {
    const { store, post } = await start();
    expect((await post('/api/alerts/alt_1/verify', { verdict: 'confirmed', photo: jpeg(9000) })).status).toBe(200);
    expect((await store.listVerifications())[0].photo).toHaveLength(9000);
    expect((await post('/api/alerts/alt_1/verify', { verdict: 'confirmed', photo: jpeg(MAX_PHOTO_CHARS + 100) })).status).toBe(413);
    const env = makeEnvelope('check', checkPayload({ alertId: 'alt_1', verdict: 'false_alarm', at: '2026-12-05T09:00:00Z', photo: jpeg(5000) }), 'Phone A');
    expect((await post('/api/field/transfer', { envelope: env })).status).toBe(200);
    expect((await store.listVerifications())[0]).toMatchObject({ verdict: 'false_alarm', photo: jpeg(5000), relay: { integrity: 'intact' } });
  });

  it('field photos are shown to officers only, never on the public alert or report lists', async () => {
    const store = new MemoryStore();
    await store.pushAlert(ALERT);
    await store.saveReport({ id: 'rep_photo1', coords: { lat: 15.09, lng: 76.54 }, description: 'trucks at night', createdAt: '2026-12-05T08:00:00Z' } as any, null);
    await store.saveVerification({ targetId: 'alt_1', kind: 'alert', verdict: 'confirmed', at: '2026-12-05T09:00:00Z', photo: jpeg(3000) });
    await store.saveVerification({ targetId: 'rep_photo1', kind: 'report', verdict: 'confirmed', at: '2026-12-05T09:00:00Z', photo: jpeg(3000) });
    const auth = { pin: '4821', secret: 'test-secret' };
    server = createApp({ store, producer: { send: vi.fn(async () => {}) }, auth }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    const officer = { Authorization: `Bearer ${issueToken(auth).token}` };
    const get = async (p: string, headers: Record<string, string> = {}) => (await fetch(`${base}${p}`, { headers })).json();

    const [pubAlert] = await get('/api/alerts');
    expect(pubAlert.verification).toMatchObject({ verdict: 'confirmed' });
    expect(pubAlert.verification.photo).toBeUndefined();
    const [pubReport] = await get('/api/reports');
    expect(pubReport.verification.photo).toBeUndefined();

    expect((await get('/api/alerts', officer))[0].verification.photo).toBe(jpeg(3000));
    expect((await get('/api/reports', officer))[0].verification.photo).toBe(jpeg(3000));
  });
});
