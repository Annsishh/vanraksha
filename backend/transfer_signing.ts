import { canonicalJson } from './canonical';

// Shared by the phone (signs, mobile-app/src/lib/device_key.ts) and the server
// (verifies, backend/field_transfer.ts): exactly which bytes a device signs.

export interface SignedFields { v: number; kind: string; id: string; from: string; createdAt: string; fingerprint: string; device?: string }

/**
 * What a phone signs: everything that names the packet, and the payload through
 * its fingerprint. Not `hops` (each relaying phone adds one) and not `sig` itself.
 */
export function signingInput(env: SignedFields): string {
  return canonicalJson({ v: env.v, kind: env.kind, id: env.id, from: env.from, createdAt: env.createdAt, fingerprint: env.fingerprint, device: env.device ?? null });
}
