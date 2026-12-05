import type { KV } from './kv';
import type { Envelope } from './transfer';
import { signingInput } from '../../../backend/transfer_signing';
import { bytesToBase64Url, utf8Encode } from '../../../backend/b64';

// ---------------------------------------------------------------------------
// This phone's signing key for airplane-mode packets.
//
// An ECDSA P-256 key pair made with WebCrypto. The private key is created
// non-extractable: the browser can sign with it but never hands its bytes to
// any script, and IndexedDB keeps the key object itself, so it cannot be read
// out of storage either. The public key is registered with the server
// (POST /api/field/devices) while an officer is signed in; after that, every
// check this phone seals carries its device id and a signature, and the server
// refuses a packet whose signature does not match.
//
// WebCrypto only exists in a secure context (https:// or localhost). A phone
// on a plain-http Wi-Fi address cannot sign and sends unsigned packets.
// ---------------------------------------------------------------------------

export interface DeviceKey {
  id: string;
  keys: CryptoKeyPair;
  publicJwk: { kty: 'EC'; crv: 'P-256'; x: string; y: string };
  /** Server origins this public key is registered with. */
  registeredWith?: string[];
}

const KEY = 'device:key';
const ALGO = { name: 'ECDSA', namedCurve: 'P-256' } as const;

/** WebCrypto signing needs a secure context (https:// or localhost). */
export function canSign(): boolean {
  if (typeof crypto === 'undefined' || !crypto.subtle) return false;
  return typeof isSecureContext === 'undefined' || isSecureContext;
}

/** This phone's key, made on first use; null where WebCrypto is unavailable. */
export async function deviceKey(kv: KV): Promise<DeviceKey | null> {
  if (!canSign()) return null;
  const have = await kv.get<DeviceKey>(KEY);
  if (have?.keys?.privateKey && have.publicJwk) return have;
  const keys = await crypto.subtle.generateKey(ALGO, false, ['sign', 'verify']) as CryptoKeyPair; // private half: non-extractable
  const jwk = await crypto.subtle.exportKey('jwk', keys.publicKey);
  const dk: DeviceKey = {
    id: `dev_${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(12)))}`,
    keys,
    publicJwk: { kty: 'EC', crv: 'P-256', x: String(jwk.x), y: String(jwk.y) },
  };
  await kv.set(KEY, dk);
  return dk;
}

/** Records that the server at `origin` knows this key. */
export async function markRegistered(kv: KV, dk: DeviceKey, origin: string): Promise<DeviceKey> {
  const next = { ...dk, registeredWith: [...new Set([...(dk.registeredWith ?? []), origin])] };
  await kv.set(KEY, next);
  return next;
}

/** The packet with this phone's device id and signature. */
export async function signEnvelope<P>(env: Envelope<P>, dk: DeviceKey): Promise<Envelope<P>> {
  const withDevice = { ...env, device: dk.id };
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, dk.keys.privateKey, utf8Encode(signingInput(withDevice)));
  return { ...withDevice, sig: bytesToBase64Url(new Uint8Array(sig)) };
}
