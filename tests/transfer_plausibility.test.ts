import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { issueToken } from '../backend/auth';
import { MemoryStore, type AlertEvent, type LiveEvent } from '../backend/store';
import { acceptTransfer, transferRoutes, CLOCK_SKEW_MS, TRANSFER_MAX_AGE_DAYS, MAX_CHECK_DISTANCE_KM } from '../backend/field_transfer';
import { makeEnvelope, checkPayload, corruptOneByte, verifyFingerprint, type Envelope, type CheckPayload } from '../mobile-app/src/lib/transfer';

// ---------------------------------------------------------------------------
// A relayed field check must be plausible, not just intact: made after its
// alert, not in the future, not months old, from a real GPS position near the
// spot. Every refused packet (altered or implausible) is logged for the ranger
// desk; a duplicate upload of an accepted packet is normal and is not.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const ALERT: AlertEvent = {
  id: 'alt_7k2m9x', aoi_id: 'aoi_abc', type: 'likely_illegal', severity: 'critical', title: 'Likely illegal clearing — Sandur east',
  message: '2.1 ha', coords: { lat: 15.0942, lng: 76.5464 }, name: 'Sandur east', dedupKey: 'k', createdAt: '2026-12-05T08:00:00Z',
};
const OLD_ALERT: AlertEvent = { ...ALERT, id: 'alt_oldoct01', dedupKey: 'k2', createdAt: '2026-10-01T00:00:00Z' };
const check = (extra: Partial<CheckPayload> = {}): Envelope<CheckPayload> => makeEnvelope('check', checkPayload({
  alertId: ALERT.id, verdict: 'confirmed', note: 'Fresh stumps, tractor tracks', by: 'Ravi (beat guard)',
  lat: 15.0951, lng: 76.5470, accuracyM: 9, at: '2026-12-05T09:30:00Z', ...extra,
}), 'Phone of Ravi', new Date('2026-12-05T09:31:00Z'));

async function setup() {
  const store = new MemoryStore(() => NOW.getTime());
  await store.pushAlert(OLD_ALERT);
  await store.pushAlert(ALERT);
  const events: LiveEvent[] = [];
  store.subscribeLive((e) => events.push(e));
  const upload = (env: Envelope, uploadedBy = 'Phone of Asha') => acceptTransfer({ envelope: env, uploadedBy }, { store, now: () => NOW });
  return { store, events, upload };
}

describe('a relayed check must be plausible', () => {
  it('accepts a check made near the spot after the alert, with a little clock drift, or with no GPS fix', async () => {
    const { upload } = await setup();
    expect((await upload(check())).status).toBe(200);
    expect((await upload(check({ at: new Date(NOW.getTime() + 5 * 60e3).toISOString() }))).status).toBe(200); // phone clock 5 min fast
    expect((await upload(check({ lat: undefined, lng: undefined, accuracyM: undefined }))).status).toBe(200);
    expect((await upload(check({ lat: 15.25, lng: 76.62 }))).status).toBe(200); // ~19 km: seen from the ridge road
  });

  it('refuses impossible times: in the future, before the alert existed, or older than the limit', async () => {
    const { upload } = await setup();
    const future = await upload(check({ at: new Date(NOW.getTime() + CLOCK_SKEW_MS + 60e3).toISOString() }));
    expect(future).toMatchObject({ status: 422, body: { reason: 'time', integrity: 'implausible' } });
    expect(String(future.body.error)).toMatch(/future/);
    const early = await upload(check({ at: '2026-12-05T07:30:00Z' })); // the alert was raised at 08:00
    expect(early).toMatchObject({ status: 422, body: { reason: 'time' } });
    expect(String(early.body.error)).toMatch(/before the alert/);
    const stale = await upload(check({ alertId: OLD_ALERT.id, at: '2026-10-02T00:00:00Z' }));
    expect(stale).toMatchObject({ status: 422, body: { reason: 'time' } });
    expect(String(stale.body.error)).toContain(`${TRANSFER_MAX_AGE_DAYS} days`);
  });

  it('refuses a GPS position that is not a real place or is far from the spot', async () => {
    const { upload } = await setup();
    expect((await upload(check({ lat: 123, lng: 76.5 }))).body).toMatchObject({ reason: 'gps' });
    expect((await upload(check({ lat: 0, lng: 0 }))).body).toMatchObject({ reason: 'gps' }); // "null island": no fix
    const far = await upload(check({ lat: 12.97, lng: 77.59 })); // Bengaluru, ~250 km away
    expect(far).toMatchObject({ status: 422, body: { reason: 'gps' } });
    expect(String(far.body.error)).toMatch(/km from the spot/);
    expect(MAX_CHECK_DISTANCE_KM).toBeLessThan(250);
  });

  it('logs every refused packet for the ranger desk, but not a duplicate upload', async () => {
    const { store, events, upload } = await setup();
    const env = check();
    const forged = { ...env, payload: { ...env.payload, verdict: 'false_alarm' as const } };
    expect((await upload(forged)).status).toBe(422);
    expect((await upload(check({ at: '2026-12-05T07:30:00Z' }))).status).toBe(422);
    expect((await upload(env)).status).toBe(200); // the honest copy, same transfer id, still goes through
    expect((await upload(env, 'Phone of Meena')).status).toBe(409); // a second phone relayed it too: normal
    const log = await store.listTransferRejections();
    expect(log.map((r) => r.reason)).toEqual(['time', 'altered']); // newest first
    expect(log[1]).toMatchObject({ transferId: env.id, from: 'Phone of Ravi', uploadedBy: 'Phone of Asha', alertId: ALERT.id, at: NOW.toISOString() });
    expect(log[1].detail).toMatch(/altered/i);
    expect(events.filter((e) => e.type === 'transfer_rejected').map((e: any) => e.reason)).toEqual(['altered', 'time']);
  });

  it('one corrupted byte (the phone\'s demo toggle) is caught as altered in transit', async () => {
    const { upload } = await setup();
    const env = check();
    const bad = corruptOneByte(env);
    const a = JSON.stringify(env.payload), b = JSON.stringify(bad.payload);
    expect(b).toHaveLength(a.length);
    expect([...a].filter((ch, i) => ch !== b[i])).toHaveLength(1);
    expect(bad.id).toBe(env.id);
    expect(verifyFingerprint(bad)).toBe(false);
    expect(await upload(bad)).toMatchObject({ status: 422, body: { integrity: 'altered', reason: 'altered' } });
  });
});

describe('who sees refused packets', () => {
  let server: Server | undefined;
  afterEach(() => { server?.close(); server = undefined; });

  it('the ranger desk and officers see them on the alert until a good check arrives; the public never does', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    await store.pushAlert(ALERT);
    const auth = { pin: '4821', secret: 'test-secret' };
    server = createApp({ store, producer: { send: vi.fn(async () => {}) }, now: () => NOW, auth, routes: [transferRoutes({ store })] }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    const officer = { Authorization: `Bearer ${issueToken(auth, NOW.getTime()).token}` };
    const get = async (p: string, headers: Record<string, string> = {}) => (await fetch(`${base}${p}`, { headers })).json();
    const post = (body: unknown) => fetch(`${base}/api/field/transfer`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...officer }, body: JSON.stringify(body) });

    const env = check();
    expect((await post({ envelope: corruptOneByte(env), uploadedBy: 'Phone of Asha' })).status).toBe(422);

    const desk = await get('/api/ranger', officer);
    expect(desk.activity[0]).toMatchObject({ kind: 'rejection', title: ALERT.title, rejection: { reason: 'altered', from: 'Phone of Ravi' } });
    expect((await get('/api/alerts', officer))[0].transferRejection).toMatchObject({ reason: 'altered', uploadedBy: 'Phone of Asha' });
    expect((await get('/api/alerts'))[0].transferRejection).toBeUndefined();

    // The honest copy arrives later: the verdict replaces the warning on the alert
    expect((await post({ envelope: env, uploadedBy: 'Phone of Meena' })).status).toBe(200);
    const after = (await get('/api/alerts', officer))[0];
    expect(after.verification).toMatchObject({ verdict: 'confirmed' });
    expect(after.transferRejection).toBeUndefined();
  });
});
