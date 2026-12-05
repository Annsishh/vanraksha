import express from 'express';
import type { AppRoute } from './app';
import { canonicalJson } from './canonical';
import { sha256 } from './evidence';
import { distanceKm, type Store, type TransferRejection, type Verification } from './store';
import { isFieldPhoto } from './field_photo';

// ---------------------------------------------------------------------------
// Airplane-mode transfer, server side: POST /api/field/transfer {envelope}.
//
// A field check made on a phone with no network travels to a colleague's phone
// by animated QR (mobile-app/src/lib/transfer.ts); whichever phone gets signal
// first uploads it here. The server
//   1. recomputes the fingerprint with Node's crypto — independent of the
//      phone's JavaScript SHA-256 — and rejects a packet altered in transit,
//   2. rejects a check that cannot be true: timed in the future, before its
//      alert existed or too long ago, or from a GPS position that is not a
//      real place or is far from the spot,
//   3. rejects a replay of a transfer id it has already accepted,
//   4. records the check through the normal verification flow, marked as
//      relayed (who passed it on, how many hops), which pushes a live event.
// Packets refused at 1 or 2 are logged for the ranger desk (a duplicate upload
// at 3 is normal — several phones may relay the same check — and is not).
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
const VERDICTS: Verification['verdict'][] = ['confirmed', 'false_alarm', 'unsure'];
const TRANSFER_ID = /^[A-Za-z0-9_-]{6,64}$/;
const HEX64 = /^[0-9a-f]{64}$/;

const text = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export interface TransferResult { status: number; body: Record<string, unknown>; }

export async function acceptTransfer(body: any, deps: { store: Store; now: () => Date }): Promise<TransferResult> {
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

  if (!VERDICTS.includes(p.verdict)) return { status: 400, body: { error: `verdict must be one of ${VERDICTS.join(', ')}` } };
  if (typeof p.alertId !== 'string' || !p.alertId) return { status: 400, body: { error: 'alertId is required' } };
  if (typeof p.at !== 'string' || !Number.isFinite(Date.parse(p.at))) return { status: 400, body: { error: 'at must be an ISO date' } };
  const alert = (await deps.store.listAlerts()).find((a) => a.id === p.alertId);
  if (!alert) return { status: 404, body: { error: 'Alert not found' } };

  // 2. Plausibility: intact is not enough — the check must be one that could have happened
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

  // 3. Replay: one upload per transfer id (claimed only for an intact, plausible packet)
  if (!(await deps.store.claimAlert(`transfer:${env.id}`, TRANSFER_CLAIM_TTL_SECONDS))) {
    return { status: 409, body: { error: `Already uploaded — transfer ${env.id} was recorded before (replay)` } };
  }

  // 4. Record it like a check made with signal, plus where it came from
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
    },
    ...(isFieldPhoto(p.photo) ? { photo: p.photo } : {}),
  };
  await deps.store.saveVerification(v);
  console.log(`[Transfer] ${env.id}: ${v.verdict} on ${alert.id} relayed from ${v.relay!.from} (${v.relay!.hops} hop(s))`);
  return { status: 200, body: { verification: v } };
}

export function transferRoutes(deps: { store: Store }): AppRoute {
  return ({ officer, now }) => {
    const r = express.Router();
    r.post('/api/field/transfer', officer, async (req, res) => {
      try {
        const out = await acceptTransfer(req.body, { store: deps.store, now });
        res.status(out.status).json(out.body);
      } catch (err) {
        res.status(503).json({ error: (err as Error).message });
      }
    });
    return r;
  };
}
