import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { MemoryStore, type AlertEvent, type LiveEvent } from '../backend/store';
import { transferRoutes } from '../backend/field_transfer';
import { makeEnvelope, checkPayload, alertPayload, type Envelope, type CheckPayload } from '../mobile-app/src/lib/transfer';

// ---------------------------------------------------------------------------
// POST /api/field/transfer — a field check that travelled phone-to-phone by
// QR (no network) is uploaded by whichever phone gets signal first. The server
// recomputes the fingerprint itself (Node crypto, independent of the phone's
// JS implementation), rejects altered packets and replays, and records the
// check through the normal verification flow, marked as relayed.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const ALERT: AlertEvent = {
  id: 'alt_7k2m9x', aoi_id: 'aoi_abc', type: 'likely_illegal', severity: 'critical', title: 'Likely illegal clearing — Sandur east',
  message: '2.1 ha', coords: { lat: 15.0942, lng: 76.5464 }, name: 'Sandur east', dedupKey: 'k', createdAt: '2026-12-05T08:00:00Z',
};
const check = (extra: Partial<CheckPayload> = {}): Envelope<CheckPayload> => makeEnvelope('check', checkPayload({
  alertId: ALERT.id, verdict: 'confirmed', note: 'Fresh stumps, tractor tracks', by: 'Ravi (beat guard)',
  lat: 15.0951, lng: 76.5470, accuracyM: 9, at: '2026-12-05T09:30:00Z', ...extra,
}), 'Phone of Ravi', new Date('2026-12-05T09:31:00Z'));

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

async function start(pin: string | null = null) {
  const store = new MemoryStore(() => NOW.getTime());
  await store.pushAlert(ALERT);
  const events: LiveEvent[] = [];
  store.subscribeLive((e) => events.push(e));
  server = createApp({
    store, producer: { send: vi.fn(async () => {}) }, now: () => NOW, auth: { pin, secret: 'x' },
    routes: [transferRoutes({ store })],
  }).listen(0);
  await new Promise((r) => server!.once('listening', r));
  const base = `http://127.0.0.1:${(server!.address() as any).port}`;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/field/transfer`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { store, events, post, base };
}

describe('POST /api/field/transfer', () => {
  it('records a relayed field check made on a phone with no signal', async () => {
    const { store, events, post } = await start();
    const env = { ...check(), hops: 1 }; // passed on once before this phone uploaded it
    const res = await post({ envelope: env, uploadedBy: 'Phone of Asha' });
    expect(res.status).toBe(200);
    const v = (await res.json()).verification;
    expect(v).toMatchObject({
      targetId: ALERT.id, kind: 'alert', verdict: 'confirmed', note: 'Fresh stumps, tractor tracks', by: 'Ravi (beat guard)',
      at: '2026-12-05T09:30:00.000Z', location: { lat: 15.0951, lng: 76.547 }, accuracyM: 9, // when it was checked on the ground
      relay: { from: 'Phone of Ravi', uploadedBy: 'Phone of Asha', hops: 2, transferId: env.id, integrity: 'intact', uploadedAt: NOW.toISOString() },
    });
    expect(v.distanceM).toBeGreaterThan(50);
    expect(v.distanceM).toBeLessThan(200);
    expect((await store.listVerifications())[0].relay?.integrity).toBe('intact');
    expect(events.some((e) => e.type === 'verification' && e.targetId === ALERT.id)).toBe(true);
  });

  it('rejects a packet altered in transit (fingerprint no longer matches)', async () => {
    const { store, post } = await start();
    const env = check({ verdict: 'false_alarm' });
    const forged = { ...env, payload: { ...env.payload, verdict: 'confirmed' } };
    const res = await post({ envelope: forged });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ integrity: 'altered', error: expect.stringMatching(/altered/i) });
    expect(await store.listVerifications()).toEqual([]);
    // The genuine packet with the same id still goes through afterwards
    expect((await post({ envelope: env })).status).toBe(200);
  });

  it('rejects a replay of a packet already uploaded', async () => {
    const { post } = await start();
    const env = check();
    expect((await post({ envelope: env })).status).toBe(200);
    const again = await post({ envelope: env });
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/already/i);
  });

  it('validates the envelope and its check', async () => {
    const { post } = await start();
    expect((await post({})).status).toBe(400);
    expect((await post({ envelope: { v: 2 } })).status).toBe(400);
    const alertEnv = makeEnvelope('alert', alertPayload(ALERT), 'Phone', NOW);
    expect((await post({ envelope: alertEnv })).status).toBe(400); // alerts come from the server, only checks go up
    expect((await post({ envelope: check({ alertId: 'alt_unknown' }) })).status).toBe(404);
    expect((await post({ envelope: check({ verdict: 'maybe' as any }) })).status).toBe(400);
  });

  it('needs an officer when a PIN is set', async () => {
    const { post } = await start('4821');
    expect((await post({ envelope: check() })).status).toBe(401);
  });
});
