// India for the dashboard maps: the box the maps can't leave, and "is this place in India?".
// Dependency-free (no Leaflet), so it runs in Node tests (tests/india.test.ts).
//
// The outline (src/lib/india_border.ts, built by scripts/build_india_border.ts) follows India's
// official claims and is simplified to ~1 km, so it frames the map; it is not a survey boundary.
import { INDIA_BORDER } from './india_border';

export { INDIA_BORDER };

export const INDIA_CENTER: [number, number] = [22.5, 79];

/** India's full extent, from the outline: [[south, west], [north, east]]. */
export const INDIA_EXTENT: [[number, number], [number, number]] = (() => {
  let s = 90, w = 180, n = -90, e = -180;
  for (const ring of INDIA_BORDER) for (const [x, y] of ring) {
    if (y < s) s = y;
    if (y > n) n = y;
    if (x < w) w = x;
    if (x > e) e = x;
  }
  return [[s, w], [n, e]];
})();

/** The maps can't be dragged outside this box: India's extent (6.7–37.1° N, 68.1–97.4° E) plus ~75 km. */
export const INDIA_BOX: [[number, number], [number, number]] = [[6.0, 67.4], [37.8, 98.1]];

/** Places this close to the outline still count as India. The outline is simplified and coarse at the
 *  coast, so a ranger at the border or on a small island must never be refused. */
export const BORDER_MARGIN_KM = 5;

/** Islands that Natural Earth's 1:10m outline leaves out (each more than 5 km from any ring), [lng, lat]. */
const SMALL_ISLANDS: ReadonlyArray<readonly [number, number]> = [
  [72.17, 11.6], // Bitra, Lakshadweep
  [72.28, 10.93], // Bangaram, Lakshadweep
  [93.03, 8.45], // Chowra, Nicobar
  [87.08, 20.75], // Dr A. P. J. Abdul Kalam Island, Odisha
];

const RINGS = INDIA_BORDER.map((ring) => {
  let s = 90, w = 180, n = -90, e = -180;
  for (const [x, y] of ring) {
    if (y < s) s = y;
    if (y > n) n = y;
    if (x < w) w = x;
    if (x > e) e = x;
  }
  return { ring, s, w, n, e };
});

const kmBetween = (lat1: number, lng1: number, lat2: number, lng2: number) =>
  Math.hypot((lng2 - lng1) * 111.32 * Math.cos((lat1 * Math.PI) / 180), (lat2 - lat1) * 110.57);

export function inIndiaBox(lat: number, lng: number): boolean {
  const [[s, w], [n, e]] = INDIA_BOX;
  return lat >= s && lat <= n && lng >= w && lng <= e;
}

/** Strictly inside India's outline (even–odd rule over all rings), no margin. */
export function insideIndiaBorder(lat: number, lng: number): boolean {
  let inside = false;
  for (const { ring, s, w, n, e } of RINGS) {
    // A ring whose box doesn't hold the point can't contain it, and crosses the ray an even number of times
    if (lat < s || lat > n || lng < w || lng > e) continue;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if ((yi > lat) !== (yj > lat) && lng < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** Kilometres from the point to the nearest edge of India's outline. */
export function kmToIndiaBorder(lat: number, lng: number): number {
  const kx = 111.32 * Math.cos((lat * Math.PI) / 180), ky = 110.57;
  let best = Infinity;
  for (const { ring } of RINGS) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const ax = (ring[j][0] - lng) * kx, ay = (ring[j][1] - lat) * ky;
      const bx = (ring[i][0] - lng) * kx, by = (ring[i][1] - lat) * ky;
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      const d = Math.hypot(ax + t * dx, ay + t * dy);
      if (d < best) best = d;
    }
  }
  return best;
}

/** Is this place in India? Inside the outline, or within 5 km of it or of a small island it leaves out. */
export function inIndia(lat: number, lng: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !inIndiaBox(lat, lng)) return false;
  if (insideIndiaBorder(lat, lng)) return true;
  if (kmToIndiaBorder(lat, lng) <= BORDER_MARGIN_KM) return true;
  return SMALL_ISLANDS.some(([x, y]) => kmBetween(lat, lng, y, x) <= BORDER_MARGIN_KM);
}

/** How the maps tell someone they picked or typed a place outside India. */
export const OUTSIDE_INDIA = 'That place is outside India. Pick a place in India.';
