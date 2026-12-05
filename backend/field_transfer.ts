import express from 'express';
import { createPublicKey, verify as verifySignature } from 'node:crypto';
import type { AppRoute } from './app';
import { canonicalJson } from './canonical';
import { sha256 } from './evidence';
import { distanceKm, type FieldDevice, type Store, type TransferRejection, type Verification } from './store';
import { signingInput } from './transfer_signing';
import { isFieldPhoto } from './field_photo';

// ---------------------------------------------------------------------------
// Airplane-mode transfer, server side: POST /api/field/transfer {envelope}.
//
// A field check made on a phone with no network travels to a colleague's phone
// by animated QR (mobile-app/src/lib/transfer.ts); whichever phone gets signal
// first uploads it here. The server
//   1. recomputes the fingerprint with Node's crypto — independent of the
//      phone's JavaScript SHA-256 — and rejects a packet altered in transit,
//   2. checks the device signature: a signed packet must come from a phone
//      registered here (POST /api/field/devices) and match its signature;
//      unsigned packets (phones on plain http have no WebCrypto) are accepted
//      unless TRANSFER_REQUIRE_SIGNATURE is on,
//   3. rejects a check that cannot be true: timed in the future, before its
//      alert existed or too long ago, or from a GPS position that is not a
//      real place or is far from the spot,
//   4. rejects a replay of a transfer id it has already accepted,
//   5. records the check through the normal verification flow, marked as
//      relayed (who passed it on, how many hops, which phone signed it),
//      which pushes a live event.
// Packets refused at 1–3 are logged for the ranger desk (a duplicate upload
// at 4 is normal — several phones may relay the same check — and is not).
// ---------------------------------------------------------------------------

/** How long a transfer id is remembered for replay protection. */
export const TRANSFER_CLAIM_TTL_SECONDS = 90 * 24 * 3600;
/** Phone clocks drift a little: allowance for a check timed after "now" or just before its alert. */
export const CLOCK_SKEW_MS = 10 * 60e3;
/** A check older than this when it is uploaded is refused (stale, or replayed from an old capture). */
export const TRANSFER_MAX_AGE_DAYS = 30;
/** A "ground check" from farther away than this was not made on the ground. */
export const MAX_CHECK_DISTANCE_KM = 50;
const ALERT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DEVICE_ID = /^dev_[A-Za-z0-9_-]{8,40}$/;
const JWK_COORD = /^[A-Za-z0-9_-]{43}$/; // 32 bytes, base64url

/** The EC P-256 public key in a JWK, or null (wrong curve, not on the curve, or a private key). */
export function publicJwkOf(jwk: any): FieldDevice['publicJwk'] | null {
  if (!jwk || typeof jwk !== 'object' || 'd' in jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256') return null;
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string' || !JWK_COORD.test(jwk.x) || !JWK_COORD.test(jwk.y)) return null;
  try { createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' }); } catch { return null; }
  return { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
}

/** True if `env.sig` is the device's ECDSA P-256 / SHA-256 signature (IEEE P1363) of the packet. */
export function deviceSignatureValid(env: any, jwk: FieldDevice['publicJwk']): boolean {
  if (typeof env?.sig !== 'string' || !/^[A-Za-z0-9_-]+$/.test(env.sig)) return false;
  try {
    const sig = Buffer.from(env.sig, 'base64url');
    if (sig.length !== 64) return false;
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' });
    return verifySignature('sha256', Buffer.from(signingInput(env), 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, sig);
  } catch { return false; }
}
const VERDICTS: Verification['verdict'][] = ['confirmed', 'false_alarm', 'unsure'];
const TRANSFER_ID = /^[A-Za-z0-9_-]{6,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export interface TransferResult { status: number; body: Record<string, unknown>; }

export async function acceptTransfer(body: any, deps: { store: Store; now: () => Date; requireSignature?: boolean }): Promise<TransferResult> {
  const env = body?.envelope;
  if (!env || env.v !== 1 || (env.kind !== 'alert' && env.kind !== 'check') || !TRANSFER_ID.test(String(env.id ?? ''))
      || typeof env.from !== 'string' || typeof env.fingerprint !== 'string' || !HEX64.test(env.fingerprint)
      || !env.payload || typeof env.payload !== 'object') {
    return { status: 400, body: { error: 'envelope is not a VanRakshak transfer packet' } };
  }
  if (env.kind !== 'check') {
    return { status: 400, body: { error: 'Only field checks are uploaded; alerts come from the server' } };
  }
  const p = env.payload;
  const uploadedBy = text(body?.uploadedBy, 60);
  /** Refuses the packet and logs it for the ranger desk. */
  const reject = async (reason: TransferRejection['reason'], detail: string): Promise<TransferResult> => {
    const r: TransferRejection = {
      transferId: env.id, from: text(env.from, 60) || 'unknown phone', ...(uploadedBy ? { uploadedBy } : {}),
      ...(typeof p.alertId === 'string' && ALERT_ID.test(p.alertId) ? { alertId: p.alertId } : {}),
      reason, detail, at: deps.now().toISOString(),
    };
    await deps.store.saveTransferRejection(r);
    console.warn(`[Transfer] ${env.id} from ${r.from}${uploadedBy ? ` (uploaded by ${uploadedBy})` : ''} rejected: ${detail}`);
    return { status: 422, body: { error: detail, integrity: reason === 'altered' ? 'altered' : 'implausible', reason, transferId: env.id } };
  };

  // 1. Integrity: the payload must still hash to the fingerprint sealed on the first phone
  if (sha256(canonicalJson(p)) !== env.fingerprint) {
    return reject('altered', 'Altered in transit: the check no longer matches its fingerprint');
  }

  // 2. Device signature: a signed packet must come from a phone this server knows
  let device: FieldDevice | null = null;
  if (env.sig != null || env.device != null) {
    device = typeof env.device === 'string' && DEVICE_ID.test(env.device) ? await deps.store.getDevice(env.device) : null;
    if (!device) return reject('signature', 'Signed by a phone this server does not know');
    if (!deviceSignatureValid(env, device.publicJwk)) return reject('signature', 'The phone signature does not match the packet');
  } else if (deps.requireSignature) {
    return reject('signature', 'Unsigned packet — this server only accepts checks signed by a registered phone');
  }

  if (!VERDICTS.includes(p.verdict)) return { status: 400, body: { error: `verdict must be one of ${VERDICTS.join(', ')}` } };
  if (typeof p.alertId !== 'string' || !p.alertId) return { status: 400, body: { error: 'alertId is required' } };
  if (typeof p.at !== 'string' || !Number.isFinite(Date.parse(p.at))) return { status: 400, body: { error: 'at must be an ISO date' } };
  const alert = (await deps.store.listAlerts()).find((a) => a.id === p.alertId);
  if (!alert) return { status: 404, body: { error: 'Alert not found' } };

  // 3. Plausibility: intact is not enough — the check must be one that could have happened
  const at = Date.parse(p.at), nowMs = deps.now().getTime();
  if (at > nowMs + CLOCK_SKEW_MS) return reject('time', `Check time ${p.at} is in the future`);
  if (at < Date.parse(alert.createdAt) - CLOCK_SKEW_MS) return reject('time', `Check time ${p.at} is before the alert existed (${alert.createdAt})`);
  if (nowMs - at > TRANSFER_MAX_AGE_DAYS * 86400e3) return reject('time', `Check is more than ${TRANSFER_MAX_AGE_DAYS} days old`);
  if (p.lat != null || p.lng != null) {
    const la = Number(p.lat), ln = Number(p.lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180 || (la === 0 && ln === 0)) {
      return reject('gps', 'GPS position is not a real place');
    }
    const km = distanceKm({ lat: la, lng: ln }, alert.coords);
    if (km > MAX_CHECK_DISTANCE_KM) return reject('gps', `GPS position is ${Math.round(km)} km from the spot — not a ground check`);
  }

  // 4. Replay: one upload per transfer id (claimed only for an intact, signed-if-signed, plausible packet)
  if (!(await deps.store.claimAlert(`transfer:${env.id}`, TRANSFER_CLAIM_TTL_SECONDS))) {
    return { status: 409, body: { error: `Already uploaded — transfer ${env.id} was recorded before (replay)` } };
  }

  // 5. Record it like a check made with signal, plus where it came from
  const lat = Number(p.lat), lng = Number(p.lng), acc = Number(p.accuracyM);
  const location = p.lat != null && p.lng != null ? { lat, lng } : null; // checked above
  const v: Verification = {
    targetId: alert.id, kind: 'alert', verdict: p.verdict,
    ...(text(p.note, 500) ? { note: text(p.note, 500) } : {}),
    ...(text(p.by, 60) ? { by: text(p.by, 60) } : {}),
    at: new Date(Date.parse(p.at)).toISOString(),
    ...(location ? {
      location,
      distanceM: Math.round(distanceKm(location, alert.coords) * 1000),
      ...(Number.isFinite(acc) && acc >= 0 ? { accuracyM: Math.round(acc) } : {}),
    } : {}),
    relay: {
      from: text(env.from, 60) || 'unknown phone',
      ...(uploadedBy ? { uploadedBy } : {}),
      hops: Math.max(0, Math.floor(Number(env.hops) || 0)) + 1,
      transferId: env.id,
      integrity: 'intact',
      uploadedAt: deps.now().toISOString(),
      ...(device ? { device: device.id, deviceLabel: device.label } : {}),
    },
    ...(isFieldPhoto(p.photo) ? { photo: p.photo } : {}),
  };
  await deps.store.saveVerification(v);
  console.log(`[Transfer] ${env.id}: ${v.verdict} on ${alert.id} relayed from ${v.relay!.from} (${v.relay!.hops} hop(s))`);
  return { status: 200, body: { verification: v } };
}

export function transferRoutes(deps: { store: Store; requireSignature?: boolean }): AppRoute {
  return ({ officer, now }) => {
    const r = express.Router();
    r.post('/api/field/transfer', officer, async (req, res) => {
      try {
        const out = await acceptTransfer(req.body, { store: deps.store, now, requireSignature: deps.requireSignature });
        res.status(out.status).json(out.body);
      } catch (err) {
        res.status(503).json({ error: (err as Error).message });
      }
    });

    // A phone registers its public key while an officer is signed in on it.
    r.post('/api/field/devices', officer, async (req, res) => {
      const id = req.body?.id;
      if (typeof id !== 'string' || !DEVICE_ID.test(id)) { res.status(400).json({ error: 'id must look like dev_… (8–40 characters)' }); return; }
      const publicJwk = publicJwkOf(req.body?.publicKey);
      if (!publicJwk) { res.status(400).json({ error: 'publicKey must be an EC P-256 public key (JWK). Never send the private key.' }); return; }
      const label = text(req.body?.label, 60) || 'Ranger phone';
      try {
        const have = await deps.store.getDevice(id);
        if (have && (have.publicJwk.x !== publicJwk.x || have.publicJwk.y !== publicJwk.y)) {
          res.status(409).json({ error: 'This phone id is already registered with another key' });
          return;
        }
        const device: FieldDevice = have ? { ...have, label } : { id, publicJwk, label, registeredAt: now().toISOString() };
        await deps.store.saveDevice(device);
        if (!have) console.log(`[Transfer] phone ${id} registered (${label})`);
        res.json({ device });
      } catch (err) {
        res.status(503).json({ error: (err as Error).message });
      }
    });

    r.get('/api/field/devices', officer, async (_req, res) => {
      try { res.json(await deps.store.listDevices()); } catch (err) { res.status(503).json({ error: (err as Error).message }); }
    });
    return r;
  };
}
