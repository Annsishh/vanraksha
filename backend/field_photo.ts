// ---------------------------------------------------------------------------
// Small photos from the field (dependency-free: shared by the server and the
// phone app). A field check can carry one photo and a passed-on alert its
// before/after thumbnails; both travel inside QR packets, so they are capped
// at ~12 KB of JPEG (16 000 base64 characters ≈ 45 QR frames).
// ---------------------------------------------------------------------------

export const MAX_PHOTO_CHARS = 16_000;

/** A base64 JPEG (no data: prefix) small enough to travel by QR. */
export const isFieldPhoto = (v: unknown): v is string =>
  typeof v === 'string' && v.startsWith('/9j/') && v.length <= MAX_PHOTO_CHARS && /^[A-Za-z0-9+/=]+$/.test(v);
