import { createHash } from 'crypto';
import type { AreaRecord } from './pipeline';
import type { CitizenReport, EvidenceRecord } from './store';

// ---------------------------------------------------------------------------
// Evidence integrity. When a PDF is issued, the facts it states and a SHA-256
// of every image in it are hashed into one fingerprint and registered in Redis
// under a short reference (CW-20261204-1A2B3C4D). The reference and a QR code
// are printed on the PDF; anyone can open /#/evidence/<ref> later and the
// server recomputes the hash from the stored data:
//   genuine    → the stored data still hashes to the printed fingerprint
//   superseded → the area has been rescanned since (newer evidence exists)
//   altered    → same scan, different data — the record was changed
// ---------------------------------------------------------------------------

export const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

/** JSON with sorted keys, so the same facts always hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}

const imgHash = (b64: string | null | undefined) => (b64 ? sha256(b64) : null);
const round = (v: number | null | undefined, d = 4) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);

/** The facts a forest-change PDF states, plus fingerprints of its images. */
export function areaFacts(r: AreaRecord): Record<string, unknown> {
  const before = r.baseline?.status === 'ok' ? r.baseline : r.frames?.find((f) => f.label === 'T-60');
  return {
    aoi_id: r.aoi_id,
    name: r.name ?? null,
    coords: r.coords ? { lat: round(r.coords.lat, 6), lng: round(r.coords.lng, 6) } : null,
    scannedAt: r.updatedAt,
    priority: r.priority ?? null,
    lostSqKm: round(r.lostSqKm),
    legalVerdict: r.legal?.verdict ?? null,
    confidence: r.confidence?.score ?? null,
    drivers: (r.drivers ?? []).map((d) => `${d.type}:${round(d.area_sqkm)}`),
    co2Tonnes: r.carbon ? Math.round(r.carbon.co2Tonnes) : null,
    beforeDate: r.landChange?.beforeDate ?? before?.date ?? null,
    afterDate: r.landChange?.afterDate ?? r.frames?.[0]?.date ?? null,
    images: {
      before: imgHash(before?.imageBase64),
      after: imgHash(r.frames?.[0]?.imageBase64),
      changeMap: imgHash(r.landChange?.changeMapBase64),
    },
  };
}

/** The facts on a citizen's acknowledgement receipt. */
export function reportFacts(r: CitizenReport, photo: Buffer | null): Record<string, unknown> {
  return {
    id: r.id,
    category: r.category,
    note: r.note,
    coords: { lat: round(r.coords.lat, 6), lng: round(r.coords.lng, 6) },
    createdAt: r.createdAt,
    locationSource: r.locationSource,
    userId: r.userId ?? null,
    photo: photo ? sha256(photo) : null,
  };
}

export const fingerprint = (facts: Record<string, unknown>) => sha256(canonicalJson(facts));

/** CW-YYYYMMDD-<first 8 hex of the hash>; same facts → same reference. */
export function evidenceRef(hash: string, issuedAt: Date): string {
  return `CW-${issuedAt.toISOString().slice(0, 10).replace(/-/g, '')}-${hash.slice(0, 8).toUpperCase()}`;
}

export const EVIDENCE_REF = /^CW-\d{8}-[0-9A-F]{8}$/;

export function buildEvidence(kind: EvidenceRecord['kind'], targetId: string, facts: Record<string, unknown>, issuedAt: Date): EvidenceRecord {
  const hash = fingerprint(facts);
  return { ref: evidenceRef(hash, issuedAt), kind, targetId, hash, issuedAt: issuedAt.toISOString(), facts };
}

export type EvidenceStatus = 'genuine' | 'superseded' | 'altered' | 'missing';

/** Compares a registered fingerprint with what the stored data hashes to now. */
export function checkEvidence(e: EvidenceRecord, currentFacts: Record<string, unknown> | null): { status: EvidenceStatus; currentHash: string | null } {
  if (!currentFacts) return { status: 'missing', currentHash: null };
  const currentHash = fingerprint(currentFacts);
  if (currentHash === e.hash) return { status: 'genuine', currentHash };
  // An area that was rescanned has a newer scan time: the PDF is old, not forged
  if (e.kind === 'area' && currentFacts.scannedAt !== e.facts.scannedAt) return { status: 'superseded', currentHash };
  return { status: 'altered', currentHash };
}
