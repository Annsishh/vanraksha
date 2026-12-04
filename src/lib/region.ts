// Client-side twin of backend planRegion's size maths (the backend module pulls
// in Node-only imagery code, so it isn't imported into the browser bundle).

export const TILE_KM = 1.28;
export const MAX_TILES = 64;

/**
 * Satellite preview framing a scan tile: the picture's bounding box and where
 * the tile sits inside it, as fractions of the picture. Same degree maths as
 * the backend's bboxAround, so the drawn box is exactly the area scanned.
 */
export function tilePreview(c: { lat: number; lng: number }, tileKm = TILE_KM, opts: { pad?: number; aspect?: number } = {}) {
  const pad = opts.pad ?? 1.6;        // picture height = tile × pad
  const aspect = opts.aspect ?? 4 / 3; // picture width / height
  const kmPerDegLng = 111.32 * Math.cos((c.lat * Math.PI) / 180);
  const tileDLat = tileKm / 2 / 111.0, tileDLng = tileKm / 2 / kmPerDegLng;
  const imgHKm = tileKm * pad, imgWKm = imgHKm * aspect;
  const dLat = imgHKm / 2 / 111.0, dLng = imgWKm / 2 / kmPerDegLng;
  return {
    bbox: [c.lng - dLng, c.lat - dLat, c.lng + dLng, c.lat + dLat] as [number, number, number, number],
    box: { width: tileDLng / dLng, height: tileDLat / dLat },
    tileKm,
    hectares: tileKm * tileKm * 100,
    picture: { widthKm: imgWKm, heightKm: imgHKm },
  };
}

export interface Bounds { south: number; west: number; north: number; east: number; }

/** Bounds from two clicked corners, in any order. */
export function boundsFromCorners(a: [number, number], b: [number, number]): Bounds {
  return { south: Math.min(a[0], b[0]), north: Math.max(a[0], b[0]), west: Math.min(a[1], b[1]), east: Math.max(a[1], b[1]) };
}

export function regionSize(b: Bounds, tileKm = TILE_KM) {
  const midLat = (b.north + b.south) / 2;
  const heightKm = (b.north - b.south) * 111.0;
  const widthKm = (b.east - b.west) * 111.32 * Math.cos((midLat * Math.PI) / 180);
  const rows = Math.max(1, Math.ceil(heightKm / tileKm - 1e-6));
  const cols = Math.max(1, Math.ceil(widthKm / tileKm - 1e-6));
  return { widthKm, heightKm, rows, cols, tiles: rows * cols, areaSqKm: widthKm * heightKm };
}

export const toLeaflet = (b: { minLat: number; minLng: number; maxLat: number; maxLng: number }): [[number, number], [number, number]] =>
  [[b.minLat, b.minLng], [b.maxLat, b.maxLng]];

/** Bounds that frame every point, padded so a single point isn't zoomed to street level. */
export function pointsBounds(points: { lat: number; lng: number }[], padDeg = 0.25): [[number, number], [number, number]] | null {
  if (!points.length) return null;
  const lats = points.map((p) => p.lat), lngs = points.map((p) => p.lng);
  return [[Math.min(...lats) - padDeg, Math.min(...lngs) - padDeg], [Math.max(...lats) + padDeg, Math.max(...lngs) + padDeg]];
}
