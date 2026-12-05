import { base64ToBytes, bytesToBase64Url, utf8Decode, utf8Encode } from './b64';

// ---------------------------------------------------------------------------
// "SMS opens the alert offline": the SMS carries a link to the phone app with
// the alert packed into the URL hash —
//   https://<PUBLIC_URL>/mobile-app/#a=<base64url {i,t,s,la,lo,n}>
// The hash never reaches a server, and the app's service worker serves the
// page from the phone's cache, so tapping the link with mobile data off still
// opens the alert: compass, distance and map links work from the GPS alone.
// Dependency-free: shared by the server (packs) and the phone app (unpacks).
// ---------------------------------------------------------------------------

export interface PackedAlert {
  /** Alert id (to fetch the full alert when back online). */
  i: string;
  /** Alert type and severity. */
  t: string;
  s: string;
  /** Spot, 5 decimals (~1 m). */
  la: number;
  lo: number;
  /** Area name, at most 24 characters. */
  n: string;
}

const round5 = (v: number) => Math.round(v * 1e5) / 1e5;

export function packAlert(e: { id: string; type: string; severity: string; coords: { lat: number; lng: number }; name?: string }): string {
  const p: PackedAlert = { i: e.id, t: e.type, s: e.severity, la: round5(e.coords.lat), lo: round5(e.coords.lng), n: (e.name ?? '').slice(0, 24) };
  return bytesToBase64Url(utf8Encode(JSON.stringify(p)));
}

/** The packed alert, or null if the text is not one. */
export function unpackAlert(packed: string): PackedAlert | null {
  try {
    const p = JSON.parse(utf8Decode(base64ToBytes(packed)));
    const ok = p && typeof p.i === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.i) && typeof p.t === 'string' && typeof p.s === 'string'
      && Number.isFinite(p.la) && Number.isFinite(p.lo) && Math.abs(p.la) <= 90 && Math.abs(p.lo) <= 180;
    return ok ? { i: p.i, t: p.t.slice(0, 40), s: p.s.slice(0, 16), la: p.la, lo: p.lo, n: typeof p.n === 'string' ? p.n.slice(0, 24) : '' } : null;
  } catch { return null; }
}

/** The SMS link that opens this alert in the phone app (also offline), or null without a PUBLIC_URL. */
export function offlineAppLink(e: Parameters<typeof packAlert>[0], base: string | null | undefined): string | null {
  const b = base?.trim().replace(/\/+$/, '');
  if (!b || /^your_|_here$/.test(b) || !/^https?:\/\//.test(b)) return null;
  return `${b}/mobile-app/#a=${packAlert(e)}`;
}
