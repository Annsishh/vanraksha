import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { issueToken } from '../backend/auth';
import { MemoryStore, type AlertEvent } from '../backend/store';
import { acceptTransfer, transferRoutes } from '../backend/field_transfer';
import { MemoryKV } from '../mobile-app/src/lib/kv';
import { makeEnvelope, checkPayload, type Envelope, type CheckPayload } from '../mobile-app/src/lib/transfer';
import { deviceKey, signEnvelope, type DeviceKey } from '../mobile-app/src/lib/device_key';

// ---------------------------------------------------------------------------
// Device signatures: each phone makes an ECDSA P-256 key pair (private key
// non-extractable, kept in IndexedDB), registers the public key while signed
// in, and signs the checks it seals. The server refuses a packet signed by a
// phone it does not know or whose signature does not match; unsigned packets
// (plain-HTTP phones have no WebCrypto) are accepted unless required.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const ALERT: AlertEvent = {
  id: 'alt_7k2m9x', aoi_id: 'aoi_abc', type: 'likely_illegal', severity: 'critical', title: 'Likely illegal clearing — Sandur east',
  message: '2.1 ha', coords: { lat: 15.0942, lng: 76.5464 }, name: 'Sandur east', dedupKey: 'k', createdAt: '2026-12-05T08:00:00Z',
};
const check = (): Envelope<CheckPayload> => makeEnvelope('check', checkPayload({
  alertId: ALERT.id, verdict: 'confirmed', note: 'Fresh stumps', by: 'Ravi (beat guard)', lat: 15.0951, lng: 76.5470, accuracyM: 9, at: '2026-12-05T09:30:00Z',
}), 'Phone of Ravi', new Date('2026-12-05T09:31:00Z'));

async function registered(store: MemoryStore, dk: DeviceKey, label = 'Phone of Ravi') {
  await store.saveDevice({ id: dk.id, publicJwk: dk.publicJwk, label, registeredAt: NOW.toISOString() });
}

async function setup(opts: { requireSignature?: boolean } = {}) {
  const store = new MemoryStore(() => NOW.getTime());
  await store.pushAlert(ALERT);
  const upload = (env: Envelope) => acceptTransfer({ envelope: env, uploadedBy: 'Phone of Asha' }, { store, now: () => NOW, ...opts });
  return { store, upload };
}

describe('the phone\'s device key', () => {
  it('is made once, kept in storage, and its private half cannot be read out', async () => {
    const kv = new MemoryKV();
    const dk = await deviceKey(kv);
    expect(dk).not.toBeNull();
    expect(dk!.id).toMatch(/^dev_[A-Za-z0-9_-]{8,40}$/);
    expect(dk!.keys.privateKey.extractable).toBe(false);
    expect(dk!.publicJwk).toEqual({ kty: 'EC', crv: 'P-256', x: expect.any(String), y: expect.any(String) });
    expect((await deviceKey(kv))!.id).toBe(dk!.id); // same key next time
    await expect(crypto.subtle.exportKey('jwk', dk!.keys.privateKey)).rejects.toThrow();
  });
});

describe('signed relayed checks', () => {
  it('a check signed by a registered phone is accepted and marked as signed; relaying it on does not break the signature', async () => {
    const { store, upload } = await setup();
    const dk = (await deviceKey(new MemoryKV()))!;
    await registered(store, dk);
    const signed = await signEnvelope(check(), dk);
    expect(signed).toMatchObject({ device: dk.id, sig: expect.stringMatching(/^[A-Za-z0-9_-]{80,90}$/) });
    const r = await upload({ ...signed, hops: 2 }); // passed through two more phones
    expect(r.status).toBe(200);
    expect(r.body.verification).toMatchObject({ relay: { device: dk.id, deviceLabel: 'Phone of Ravi', integrity: 'intact' } });
  });

  it('refuses a packet signed by a phone the server does not know', async () => {
    const { store, upload } = await setup();
    const stranger = (await deviceKey(new MemoryKV()))!;
    const r = await upload(await signEnvelope(check(), stranger));
    expect(r).toMatchObject({ status: 422, body: { reason: 'signature' } });
    expect(String(r.body.error)).toMatch(/does not know/);
    expect((await store.listTransferRejections())[0]).toMatchObject({ reason: 'signature' });
  });

  it('refuses a signature made with another key, or a packet whose sender was changed after signing', async () => {
    const { store, upload } = await setup();
    const ravi = (await deviceKey(new MemoryKV()))!, other = (await deviceKey(new MemoryKV()))!;
    await registered(store, ravi);
    const env = check();
    const forged = { ...(await signEnvelope(env, other)), device: ravi.id }; // claims Ravi's phone
    expect(await upload(forged)).toMatchObject({ status: 422, body: { reason: 'signature' } });
    const renamed = { ...(await signEnvelope(env, ravi)), from: 'Phone of the DFO' }; // fingerprint still matches the payload
    expect(await upload(renamed)).toMatchObject({ status: 422, body: { reason: 'signature' } });
    expect(await upload({ ...(await signEnvelope(env, ravi)), sig: 'AAAA' })).toMatchObject({ status: 422, body: { reason: 'signature' } });
    expect((await upload(await signEnvelope(env, ravi))).status).toBe(200); // the genuine one still goes through
  });

  it('accepts an unsigned packet (phones on plain http cannot sign) unless signatures are required', async () => {
    const open = await setup();
    const r = await open.upload(check());
    expect(r.status).toBe(200);
    expect((r.body.verification as any).relay.device).toBeUndefined();
    const strict = await setup({ requireSignature: true });
    expect(await strict.upload(check())).toMatchObject({ status: 422, body: { reason: 'signature' } });
  });
});

describe('POST /api/field/devices', () => {
  let server: Server | undefined;
  afterEach(() => { server?.close(); server = undefined; });

  it('registers a public key for officers only, never a private key, and never swaps the key of a known phone', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const auth = { pin: '4821', secret: 'test-secret' };
    server = createApp({ store, producer: { send: vi.fn(async () => {}) }, now: () => NOW, auth, routes: [transferRoutes({ store })] }).listen(0);
    await new Promise((r) => server!.once('listening', r));
    const base = `http://127.0.0.1:${(server!.address() as any).port}`;
    const officer = { Authorization: `Bearer ${issueToken(auth, NOW.getTime()).token}` };
    const post = (body: unknown, headers: Record<string, string> = officer) =>
      fetch(`${base}/api/field/devices`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    const dk = (await deviceKey(new MemoryKV()))!;
    const body = { id: dk.id, publicKey: dk.publicJwk, label: 'Phone of Ravi' };

    expect((await post(body, {})).status).toBe(401);
    expect((await post({ ...body, publicKey: { ...dk.publicJwk, d: 'secret' } })).status).toBe(400);
    expect((await post({ ...body, publicKey: { ...dk.publicJwk, crv: 'P-384' } })).status).toBe(400);
    expect((await post({ ...body, publicKey: { ...dk.publicJwk, x: 'AAAA' } })).status).toBe(400);
    expect((await post({ ...body, id: 'not a device id' })).status).toBe(400);
    expect((await post(body)).status).toBe(200);
    expect(await store.getDevice(dk.id)).toMatchObject({ id: dk.id, label: 'Phone of Ravi', publicJwk: dk.publicJwk });
    expect((await post(body)).status).toBe(200); // again: fine
    const other = (await deviceKey(new MemoryKV()))!;
    expect((await post({ ...body, publicKey: other.publicJwk })).status).toBe(409);
    expect((await store.getDevice(dk.id))!.publicJwk).toEqual(dk.publicJwk);
  });
});
