// ---------------------------------------------------------------------------
// Canonical JSON (dependency-free): sorted keys, undefined dropped, so the
// same facts always produce the same text — and the same SHA-256 — on the
// server (evidence seals) and on the phones (airplane-mode transfer packets).
// ---------------------------------------------------------------------------

/** JSON with sorted keys, so the same facts always hash the same. */
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}
