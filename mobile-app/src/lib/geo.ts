// Navigation maths for the ranger: distance and direction from the phone's
// GPS fix to the alert spot. Pure functions — no browser APIs — so they are
// unit-tested and work offline.

export interface LatLng { lat: number; lng: number }

const R = 6371000; // Earth radius, metres
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** Great-circle (haversine) distance in metres. */
export function distanceM(a: LatLng, b: LatLng): number {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Initial bearing from `from` to `to`, degrees clockwise from true north (0–360). */
export function bearingDeg(from: LatLng, to: LatLng): number {
  const φ1 = rad(from.lat), φ2 = rad(to.lat), Δλ = rad(to.lng - from.lng);
  const y = Math.sin(Δλ) * Math.cos(φ2);
  const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(Δλ);
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

/** "45 m", "850 m", "2.4 km", "37 km". */
export function formatDistance(m: number): string {
  if (!Number.isFinite(m)) return '—';
  if (m < 100) return `${Math.round(m)} m`;
  if (m < 1000) return `${Math.round(m / 10) * 10} m`;
  if (m < 10000) return `${(m / 1000).toFixed(1)} km`;
  return `${Math.round(m / 1000)} km`;
}

const POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
/** 8-point compass name for a bearing. */
export const compassPoint = (bearing: number) => POINTS[Math.round((((bearing % 360) + 360) % 360) / 45) % 8];

/** Where to point the arrow on screen: target bearing relative to the way the phone faces. */
export const relativeBearing = (bearing: number, heading: number) => (((bearing - heading) % 360) + 360) % 360;

/**
 * Compass heading (degrees from north) from a deviceorientation event, or null
 * if the browser only gives a relative angle. iOS: webkitCompassHeading.
 * Android Chrome: deviceorientationabsolute → alpha counts anticlockwise.
 */
export function headingFromOrientation(e: { alpha: number | null; absolute?: boolean; webkitCompassHeading?: number }): number | null {
  if (typeof e.webkitCompassHeading === 'number' && Number.isFinite(e.webkitCompassHeading)) return e.webkitCompassHeading;
  if (e.absolute && e.alpha != null) return (360 - e.alpha) % 360;
  return null;
}

/** Links that open turn-by-turn directions. geo: opens Organic Maps / OsmAnd (offline) on Android. */
export function mapsLinks(to: LatLng, label = 'Alert spot') {
  const ll = `${to.lat.toFixed(6)},${to.lng.toFixed(6)}`;
  return {
    google: `https://www.google.com/maps/dir/?api=1&destination=${ll}`,
    geo: `geo:${ll}?q=${ll}(${encodeURIComponent(label)})`,
  };
}

/** "15.09420° N, 76.54640° E" */
export function formatCoords(c: LatLng): string {
  const ns = c.lat >= 0 ? 'N' : 'S', ew = c.lng >= 0 ? 'E' : 'W';
  return `${Math.abs(c.lat).toFixed(5)}° ${ns}, ${Math.abs(c.lng).toFixed(5)}° ${ew}`;
}
