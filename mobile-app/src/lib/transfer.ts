import { canonicalJson } from '../../../backend/canonical';
import { sha256Hex } from '../../../backend/sha256';
import { base64ToBytes, bytesToBase64Url, utf8Decode, utf8Encode } from '../../../backend/b64';
import type { AlertEvent } from '../../../backend/store';
import { isFieldPhoto } from '../../../backend/field_photo';
export { MAX_PHOTO_CHARS } from '../../../backend/field_photo';
export { signingInput } from '../../../backend/transfer_signing';

// ---------------------------------------------------------------------------
// Airplane-mode transfer: alerts and field checks travel phone-to-phone with
// no network, as an animated QR code (dependency-free so the server shares it).
//
//   envelope  {v, kind, id, from, createdAt, payload, fingerprint, hops}
//             fingerprint = SHA-256 of the canonical JSON of the payload
//   frames    "VR1:<id8>:<i>/<n>:<base64url chunk>" ≤ 700 characters each;
//             the sender loops them, the receiver collects them in any order
//             (duplicates and missed frames are fine — the loop comes round).
// ---------------------------------------------------------------------------

export const FRAME_PREFIX = 'VR1';
export const MAX_FRAME_CHARS = 700;

export type PacketKind = 'alert' | 'check';

export interface Envelope<P = unknown> {
  v: 1;
  kind: PacketKind;
  /** Random transfer id; the server rejects a second upload of the same id (replay). */
  id: string;
  /** Who passed it on (device / ranger label). */
  from: string;
  createdAt: string;
  payload: P;
  /** SHA-256 (hex) of canonicalJson(payload). */
  fingerprint: string;
  /** Phones it went through before this one (not part of the fingerprint or the signature). */
  hops: number;
  /** The registered phone that sealed it (device_key.ts); set together with `sig`. */
  device?: string;
  /** ECDSA P-256 / SHA-256 signature (IEEE P1363, base64url) of signingInput(envelope). */
  sig?: string;
}


/** The alert facts a phone with no signal needs to find the spot and check it. */
export type TransferAlert = Pick<AlertEvent, 'id' | 'aoi_id' | 'type' | 'severity' | 'title' | 'message' | 'coords' | 'name' | 'createdAt'>
  & Partial<Pick<AlertEvent, 'params' | 'simulation' | 'dispatch'>>;
export interface AlertPayload {
  alert: TransferAlert;
  /** Small before/after satellite thumbnails (base64 JPEG), so the receiving phone has them offline. */
  images?: { before?: string; after?: string };
}

export interface CheckPayload {
  alertId: string;
  verdict: 'confirmed' | 'false_alarm' | 'unsure';
  note?: string;
  by?: string;
  lat?: number;
  lng?: number;
  accuracyM?: number;
  /** When the check was made on the ground. */
  at: string;
  /** One small photo from the spot (base64 JPEG, ≤ MAX_PHOTO_CHARS). */
  photo?: string;
}

export function alertPayload(a: AlertEvent, images?: { before?: string | null; after?: string | null }): AlertPayload {
  const { id, aoi_id, type, severity, title, message, coords, name, createdAt, params, simulation, dispatch } = a;
  const thumbs = Object.fromEntries((['before', 'after'] as const).filter((k) => isFieldPhoto(images?.[k])).map((k) => [k, images![k] as string]));
  return {
    alert: { id, aoi_id, type, severity, title, message, coords, name, createdAt, ...(params ? { params } : {}), ...(simulation ? { simulation } : {}), ...(dispatch ? { dispatch } : {}) },
    ...(Object.keys(thumbs).length ? { images: thumbs } : {}),
  };
}

export function checkPayload(c: CheckPayload): CheckPayload {
  const out: CheckPayload = { alertId: c.alertId, verdict: c.verdict, at: c.at };
  if (c.note) out.note = c.note.slice(0, 500);
  if (c.by) out.by = c.by.slice(0, 60);
  if (Number.isFinite(c.lat) && Number.isFinite(c.lng)) { out.lat = c.lat; out.lng = c.lng; }
  if (Number.isFinite(c.accuracyM)) out.accuracyM = Math.round(c.accuracyM!);
  if (isFieldPhoto(c.photo)) out.photo = c.photo; // too big or not a JPEG: sent without it
  return out;
}

/**
 * Demo only ("corrupt one byte before upload"): the same packet with one
 * character of the check's time changed, as a copy damaged or tampered with in
 * transit would arrive. The server must refuse it as altered.
 */
export function corruptOneByte(env: Envelope<CheckPayload>): Envelope<CheckPayload> {
  const at = env.payload.at;
  const m = /\d(?=\D*$)/.exec(at); // the last digit (milliseconds or seconds)
  const changed = m ? `${at.slice(0, m.index)}${(Number(m[0]) + 1) % 10}${at.slice(m.index + 1)}` : `${at.slice(0, -1)}${at.endsWith('Z') ? 'Y' : 'Z'}`;
  return { ...env, payload: { ...env.payload, at: changed } };
}

export const fingerprintOf = (payload: unknown) => sha256Hex(canonicalJson(payload));
export const verifyFingerprint = (env: Pick<Envelope, 'payload' | 'fingerprint'>) => fingerprintOf(env.payload) === env.fingerprint;

export function newTransferId(): string {
  const bytes = new Uint8Array(9);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  return `tx_${bytesToBase64Url(bytes)}`;
}

export function makeEnvelope<P>(kind: PacketKind, payload: P, from: string, now = new Date(), id = newTransferId()): Envelope<P> {
  return { v: 1, kind, id, from: from.slice(0, 60), createdAt: now.toISOString(), payload, fingerprint: fingerprintOf(payload), hops: 0 };
}

const id8Of = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, '').slice(-8).padStart(8, '0');

/** The envelope as QR frames of at most `maxChars` characters. */
export function encodeFrames(env: Envelope, maxChars = MAX_FRAME_CHARS): string[] {
  const data = bytesToBase64Url(utf8Encode(JSON.stringify(env)));
  const id8 = id8Of(env.id);
  // The header grows with the frame count ("12/34"), so settle n first
  let n = 1;
  for (;;) {
    const header = `${FRAME_PREFIX}:${id8}:${n}/${n}:`.length;
    const chunk = maxChars - header;
    if (chunk < 16) throw new Error('Frames too small');
    const need = Math.max(1, Math.ceil(data.length / chunk));
    if (need <= n) break;
    n = need;
  }
  const chunk = Math.ceil(data.length / n);
  return Array.from({ length: n }, (_, k) => `${FRAME_PREFIX}:${id8}:${k + 1}/${n}:${data.slice(k * chunk, (k + 1) * chunk)}`);
}

const FRAME_RE = new RegExp(`^${FRAME_PREFIX}:([A-Za-z0-9_-]{8}):(\\d{1,4})\\/(\\d{1,4}):([A-Za-z0-9_-]+)$`);

export function parseFrame(text: string): { id8: string; i: number; n: number; data: string } | null {
  const m = FRAME_RE.exec(text.trim());
  if (!m) return null;
  const i = Number(m[2]), n = Number(m[3]);
  return i >= 1 && i <= n ? { id8: m[1], i, n, data: m[4] } : null;
}

const isEnvelope = (v: any): v is Envelope =>
  v && v.v === 1 && (v.kind === 'alert' || v.kind === 'check') && typeof v.id === 'string' && typeof v.from === 'string'
  && typeof v.createdAt === 'string' && typeof v.fingerprint === 'string' && v.payload && typeof v.payload === 'object';

export interface CollectResult {
  /** Not one of our frames (another QR code in view). */
  ignored?: boolean;
  complete: boolean;
  progress?: { have: number; total: number };
  envelope?: Envelope;
  /** False when the payload no longer matches its fingerprint (altered or corrupted). */
  intact?: boolean;
  error?: string;
}

/** Collects frames of one transfer at a time; a frame from another transfer starts over. */
export class FrameCollector {
  private id8: string | null = null;
  private n = 0;
  private parts = new Map<number, string>();
  private done: CollectResult | null = null;

  add(text: string): CollectResult {
    const f = parseFrame(text);
    if (!f) return { ignored: true, complete: false, ...(this.id8 ? { progress: this.progress() } : {}) };
    if (f.id8 !== this.id8 || f.n !== this.n) {
      this.id8 = f.id8; this.n = f.n; this.parts = new Map(); this.done = null;
    }
    if (this.done) return this.done;
    this.parts.set(f.i, f.data);
    if (this.parts.size < this.n) return { complete: false, progress: this.progress() };

    const data = Array.from({ length: this.n }, (_, k) => this.parts.get(k + 1)!).join('');
    let env: unknown;
    try { env = JSON.parse(utf8Decode(base64ToBytes(data))); } catch { env = null; }
    if (!isEnvelope(env)) {
      this.parts = new Map(); // garbled: collect the loop again
      return { complete: false, progress: this.progress(), error: 'Not a VanRakshak packet (garbled) — keep the camera on the code' };
    }
    this.done = { complete: true, progress: this.progress(), envelope: env, intact: verifyFingerprint(env) };
    return this.done;
  }

  progress() { return { have: this.parts.size, total: this.n }; }

  /** Frame numbers (1-based) still missing. */
  missing(): number[] {
    return Array.from({ length: this.n }, (_, k) => k + 1).filter((i) => !this.parts.has(i));
  }

  reset() { this.id8 = null; this.n = 0; this.parts = new Map(); this.done = null; }
}
