import { describe, it, expect, vi } from 'vitest';
import { MemoryKV } from '../mobile-app/src/lib/kv';
import { encodeFrames, verifyFingerprint, makeEnvelope, alertPayload, type Envelope, type CheckPayload } from '../mobile-app/src/lib/transfer';
import {
  checkEnvelope, alertEnvelope, receivedAlert, enqueueRelay, pendingRelays, failedRelays, flushRelays, classifyRelayStatus, markViaTransfer, viaTransferIds,
  PHONE_FRAME_CHARS,
} from '../mobile-app/src/lib/relay';
import type { PendingCheck } from '../mobile-app/src/lib/outbox';
import type { AlertEvent } from '../backend/store';

// ---------------------------------------------------------------------------
// Phone side of airplane-mode transfer: building packets from what the phone
// has, adding a received alert to the feed, and the relay outbox that uploads
// checks received by QR once this phone has signal.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const ALERT: AlertEvent = {
  id: 'alt_7k2m9x', aoi_id: 'aoi_abc', type: 'likely_illegal', severity: 'critical',
  title: 'Likely illegal clearing — Sandur east, Karnataka', message: '2.1 ha cleared inside Ramanadurga Reserve Forest with no approved diversion on file. Confidence 88/100 (confirmed: Sentinel-2 year-over-year change, Sentinel-1 radar backscatter drop).',
  coords: { lat: 15.0942, lng: 76.5464 }, name: 'Sandur east', dedupKey: 'k', createdAt: '2026-12-05T08:00:00Z',
  params: { where: 'Sandur east, Karnataka', ha: 2.1, confidence: 88, confirmation: 'confirmed' },
  deliveries: [{ channel: 'telegram', ok: true }],
};
const pending: PendingCheck = {
  clientId: 'chk_mq1x2y3z', alertId: ALERT.id, verdict: 'confirmed', note: 'Fresh stumps', by: 'Ravi',
  location: { lat: 15.0951, lng: 76.547 }, accuracyM: 9, createdAt: '2026-12-05T09:30:00Z', attempts: 2, lastError: 'no connection',
};

describe('packets built on the phone', () => {
  it('a waiting check becomes one stable packet (same id every time, so it is uploaded once)', () => {
    const a = checkEnvelope(pending, 'Phone of Ravi'), b = checkEnvelope(pending, 'Phone of Ravi');
    expect(a.id).toBe(b.id);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.payload).toEqual({ alertId: ALERT.id, verdict: 'confirmed', note: 'Fresh stumps', by: 'Ravi', lat: 15.0951, lng: 76.547, accuracyM: 9, at: '2026-12-05T09:30:00Z' });
    expect(verifyFingerprint(a)).toBe(true);
  });

  it('fits a pass-on in very few QR frames', () => {
    expect(encodeFrames(alertEnvelope(ALERT, 'Phone of Asha', NOW), PHONE_FRAME_CHARS).length).toBeLessThanOrEqual(4);
    expect(encodeFrames(checkEnvelope(pending, 'Phone of Ravi'), PHONE_FRAME_CHARS).length).toBeLessThanOrEqual(2);
  });

  it('a received alert joins the feed, marked as arrived by airplane transfer', async () => {
    const env = alertEnvelope(ALERT, 'Phone of Asha', NOW);
    const a = receivedAlert(env as Envelope<any>);
    expect(a).toMatchObject({ id: ALERT.id, title: ALERT.title, coords: ALERT.coords, severity: 'critical' });
    expect(a.deliveries).toBeUndefined();
    const kv = new MemoryKV();
    await markViaTransfer(kv, ALERT.id);
    await markViaTransfer(kv, ALERT.id);
    expect(await viaTransferIds(kv)).toEqual([ALERT.id]);
  });
});

describe('relay outbox (checks received by QR, uploaded when this phone has signal)', () => {
  const env = (id: string, verdict: CheckPayload['verdict'] = 'confirmed') =>
    makeEnvelope('check', { alertId: ALERT.id, verdict, at: '2026-12-05T09:30:00Z' }, 'Phone of Ravi', NOW, id) as Envelope<CheckPayload>;

  it('keeps one copy per transfer, newest first in, sent in order', async () => {
    const kv = new MemoryKV();
    await enqueueRelay(kv, env('tx_aaaaaa'), NOW);
    await enqueueRelay(kv, env('tx_aaaaaa'), NOW); // scanned twice
    await enqueueRelay(kv, env('tx_bbbbbb'), NOW);
    expect((await pendingRelays(kv)).map((r) => r.envelope.id)).toEqual(['tx_aaaaaa', 'tx_bbbbbb']);
  });

  it('maps server answers: sent, already uploaded by someone else, altered (drop), no signal (retry)', () => {
    expect(classifyRelayStatus(200)).toEqual({ ok: true });
    expect(classifyRelayStatus(409)).toEqual({ ok: true, duplicate: true });
    expect(classifyRelayStatus(422, 'altered')).toEqual({ ok: false, retry: false, error: 'altered' });
    expect(classifyRelayStatus(404)).toMatchObject({ ok: false, retry: false });
    expect(classifyRelayStatus(401)).toMatchObject({ ok: false, retry: true });
    expect(classifyRelayStatus(503)).toMatchObject({ ok: false, retry: true });
  });

  it('flushes when signal returns; stops at the first retryable failure', async () => {
    const kv = new MemoryKV();
    for (const id of ['tx_one111', 'tx_two222', 'tx_three3']) await enqueueRelay(kv, env(id), NOW);
    const send = vi.fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, retry: false, error: 'altered' })
      .mockRejectedValueOnce(new Error('Failed to fetch'));
    const r = await flushRelays(kv, send);
    expect(r.sent.map((x) => x.envelope.id)).toEqual(['tx_one111']);
    expect(r.dropped.map((x) => x.envelope.id)).toEqual(['tx_two222']);
    expect(r.remaining.map((x) => x.envelope.id)).toEqual(['tx_three3']);
    expect(r.remaining[0]).toMatchObject({ attempts: 1, lastError: 'no connection' });
    expect((await pendingRelays(kv)).map((x) => x.envelope.id)).toEqual(['tx_three3']);
  });

  it('two flushes at once (packet received + reconnect) upload each check once; one received meanwhile is not left behind', async () => {
    const kv = new MemoryKV();
    await enqueueRelay(kv, env('tx_first11'), NOW);
    const uploads: string[] = [];
    const send = vi.fn(async (item: { envelope: Envelope }) => {
      uploads.push(item.envelope.id);
      await new Promise((r) => setTimeout(r, 20)); // the network takes a moment
      return { ok: false as const, retry: false, error: 'Altered in transit' };
    });
    const a = flushRelays(kv, send);
    const b = flushRelays(kv, send);
    await enqueueRelay(kv, env('tx_second2'), NOW); // arrives while the first upload is under way
    const c = flushRelays(kv, send);
    await Promise.all([a, b, c]);
    expect(uploads).toEqual(['tx_first11', 'tx_second2']);
    expect((await failedRelays(kv)).map((x) => x.envelope.id)).toEqual(['tx_first11', 'tx_second2']);
    expect(await pendingRelays(kv)).toEqual([]);
  });
});
