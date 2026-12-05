import express from 'express';
import type { AppRoute } from './app';
import { canonicalJson } from './canonical';
import { sha256 } from './evidence';
import { distanceKm, type Store, type Verification } from './store';
import { isFieldPhoto } from './field_photo';

// ---------------------------------------------------------------------------
// Airplane-mode transfer, server side: POST /api/field/transfer {envelope}.
//
// A field check made on a phone with no network travels to a colleague's phone
// by animated QR (mobile-app/src/lib/transfer.ts); whichever phone gets signal
// first uploads it here. The server
//   1. recomputes the fingerprint with Node's crypto — independent of the
//      phone's JavaScript SHA-256 — and rejects a packet altered in transit,
//   2. rejects a replay of a transfer id it has already accepted,
//   3. records the check through the normal verification flow, marked as
//      relayed (who passed it on, how many hops), which pushes a live event.
// ---------------------------------------------------------------------------

/** How long a transfer id is remembered for replay protection. */
export const TRANSFER_CLAIM_TTL_SECONDS = 90 * 24 * 3600;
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

  // 1. Integrity: the payload must still hash to the fingerprint sealed on the first phone
  if (sha256(canonicalJson(env.payload)) !== env.fingerprint) {
    console.warn(`[Transfer] ${env.id} from ${text(env.from, 60)} rejected: altered in transit`);
    return { status: 422, body: { error: 'Altered in transit: the check no longer matches its fingerprint', integrity: 'altered', transferId: env.id } };
  }

  const p = env.payload;
  if (!VERDICTS.includes(p.verdict)) return { status: 400, body: { error: `verdict must be one of ${VERDICTS.join(', ')}` } };
  if (typeof p.alertId !== 'string' || !p.alertId) return { status: 400, body: { error: 'alertId is required' } };
  if (typeof p.at !== 'string' || !Number.isFinite(Date.parse(p.at))) return { status: 400, body: { error: 'at must be an ISO date' } };
  const alert = (await deps.store.listAlerts()).find((a) => a.id === p.alertId);
  if (!alert) return { status: 404, body: { error: 'Alert not found' } };

  // 2. Replay: one upload per transfer id (claimed only for a valid, intact packet)
  if (!(await deps.store.claimAlert(`transfer:${env.id}`, TRANSFER_CLAIM_TTL_SECONDS))) {
    return { status: 409, body: { error: `Already uploaded — transfer ${env.id} was recorded before (replay)` } };
  }

  // 3. Record it like a check made with signal, plus where it came from
  const lat = Number(p.lat), lng = Number(p.lng), acc = Number(p.accuracyM);
  const location = Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
  const uploadedBy = text(body?.uploadedBy, 60);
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
