import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { sha256Hex } from '../backend/sha256';
import { canonicalJson } from '../backend/canonical';
import { canonicalJson as evidenceCanonical, sha256 as nodeSha256 } from '../backend/evidence';
import {
  makeEnvelope, verifyFingerprint, fingerprintOf, encodeFrames, FrameCollector, parseFrame, FRAME_PREFIX, MAX_FRAME_CHARS,
  alertPayload, checkPayload, type Envelope,
} from '../mobile-app/src/lib/transfer';

// ---------------------------------------------------------------------------
// Airplane-mode transfer packets: an envelope with a SHA-256 fingerprint of
// the canonical JSON payload, cut into short base64url frames for animated QR.
// The phone and the server must compute the same fingerprint.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const alert = {
  id: 'alt_7k2m9x', aoi_id: 'aoi_abc', type: 'likely_illegal' as const, severity: 'critical' as const,
  title: 'Likely illegal clearing — Sandur east, Karnataka', message: '2.1 ha cleared inside a reserve forest. ಅರಣ್ಯ ✓',
  coords: { lat: 15.0942, lng: 76.5464 }, name: 'Sandur east', dedupKey: 'x', createdAt: '2026-12-05T09:00:00Z',
  params: { where: 'Sandur east, Karnataka', ha: 2.1 },
};

describe('pure-JS SHA-256 (works without WebCrypto on plain-HTTP phones)', () => {
  it('matches Node crypto', () => {
    for (const s of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'a'.repeat(1000), 'वन ಅರಣ್ಯ 🌳 ✓']) {
      expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
    }
    expect(sha256Hex(new Uint8Array([0, 1, 2, 255]))).toBe(createHash('sha256').update(Buffer.from([0, 1, 2, 255])).digest('hex'));
  });
});

describe('canonical JSON', () => {
  it('is shared by the evidence seal and the transfer packets', () => {
    expect(evidenceCanonical).toBe(canonicalJson);
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: null }], e: undefined })).toBe('{"a":[2,{"c":null,"d":1}],"b":1}');
  });
});

describe('envelope', () => {
  it('fingerprints the payload exactly like the server does', () => {
    const env = makeEnvelope('alert', alertPayload(alert), 'Phone of Ravi', NOW, 'tx_abcdef123456');
    expect(env).toMatchObject({ v: 1, kind: 'alert', id: 'tx_abcdef123456', from: 'Phone of Ravi', createdAt: NOW.toISOString(), hops: 0 });
    expect(env.fingerprint).toBe(nodeSha256(canonicalJson(env.payload)));
    expect(verifyFingerprint(env)).toBe(true);
  });

  it('detects a payload changed after sealing', () => {
    const env = makeEnvelope('check', checkPayload({ alertId: 'alt_7k2m9x', verdict: 'false_alarm', note: 'nothing here', at: NOW.toISOString(), lat: 15.09, lng: 76.55, accuracyM: 8 }), 'Phone A', NOW);
    expect(verifyFingerprint(env)).toBe(true);
    const tampered: Envelope = { ...env, payload: { ...(env.payload as any), verdict: 'confirmed' } };
    expect(verifyFingerprint(tampered)).toBe(false);
    expect(fingerprintOf(tampered.payload)).not.toBe(env.fingerprint);
  });

  it('keeps only what the receiving phone needs from an alert', () => {
    const p = alertPayload({ ...alert, deliveries: [{ channel: 'sms', ok: true }], verification: { targetId: 'x', kind: 'alert', verdict: 'confirmed', at: '' } } as any);
    expect(p.alert).not.toHaveProperty('deliveries');
    expect(p.alert).not.toHaveProperty('verification');
    expect(p.alert).not.toHaveProperty('dedupKey');
    expect(p.alert).toMatchObject({ id: alert.id, coords: alert.coords, severity: 'critical' });
  });
});

describe('QR frames', () => {
  const env = makeEnvelope('alert', alertPayload(alert), 'Phone of Ravi', NOW, 'tx_frames00001');
  const frames = encodeFrames(env, 120); // small frames → several of them

  it('splits into short frames "VR1:<id8>:<i>/<n>:<data>"', () => {
    expect(frames.length).toBeGreaterThan(3);
    for (const [k, f] of frames.entries()) {
      expect(f.length).toBeLessThanOrEqual(120);
      expect(f).toMatch(new RegExp(`^${FRAME_PREFIX}:[A-Za-z0-9_-]{8}:${k + 1}/${frames.length}:[A-Za-z0-9_-]+$`));
    }
    for (const f of encodeFrames(env)) expect(f.length).toBeLessThanOrEqual(MAX_FRAME_CHARS);
    expect(parseFrame('hello')).toBeNull();
    expect(parseFrame(frames[0])).toMatchObject({ i: 1, n: frames.length });
  });

  it('reassembles in any order, with duplicates and repeats of the loop', () => {
    const c = new FrameCollector();
    const order = [...frames.keys()].reverse();
    let last;
    for (const k of [...order, 0, 2, 1]) last = c.add(frames[k]);
    const done = c.add(frames[0]);
    expect(done.complete).toBe(true);
    expect(done.envelope).toEqual(env);
    expect(done.intact).toBe(true);
    expect(last).toBeDefined();
  });

  it('reports progress while frames are missing, and ignores other QR codes', () => {
    const c = new FrameCollector();
    expect(c.add('https://example.com').ignored).toBe(true);
    const r = c.add(frames[1]);
    expect(r.complete).toBe(false);
    expect(r.progress).toEqual({ have: 1, total: frames.length });
    expect(c.missing()).toContain(1);
    expect(c.missing()).not.toContain(2);
  });

  it('starts over when a different transfer appears', () => {
    const other = encodeFrames(makeEnvelope('alert', alertPayload({ ...alert, id: 'alt_other' }), 'B', NOW, 'tx_other000001'), 120);
    const c = new FrameCollector();
    c.add(frames[0]);
    const r = c.add(other[0]);
    expect(r.progress).toEqual({ have: 1, total: other.length });
  });

  it('flags a packet that arrives altered (one character changed in transit)', () => {
    const json = JSON.stringify({ ...env, payload: { ...(env.payload as any), alert: { ...(env.payload as any).alert, severity: 'low' } } });
    // Same fingerprint, different payload: an attacker edited the alert
    const forged = encodeFrames(JSON.parse(json) as Envelope, 120);
    const c = new FrameCollector();
    let r;
    for (const f of forged) r = c.add(f);
    expect(r!.complete).toBe(true);
    expect(r!.intact).toBe(false);
  });

  it('rejects frames whose data is not a valid packet', () => {
    const c = new FrameCollector();
    const r = c.add(`${FRAME_PREFIX}:abcdefgh:1/1:bm90IGpzb24`); // "not json"
    expect(r.complete).toBe(false);
    expect(r.error).toMatch(/not a VanRakshak packet/i);
  });
});
