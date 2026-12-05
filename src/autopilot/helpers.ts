// Pure helpers for the Autopilot popup (no React here, so they are unit-tested).

export interface DistrictItem { id: string; name: string; state: string; bbox: { minLng: number; minLat: number; maxLng: number; maxLat: number } }

/** Official renames and common spellings, so either name finds the district. */
const ALIASES: Record<string, string[]> = {
  bellary: ['ballari'], bangalore: ['bengaluru'], 'bangalore rural': ['bengaluru rural'], belgaum: ['belagavi'],
  bijapur: ['vijayapura'], gulbarga: ['kalaburagi'], mysore: ['mysuru'], shimoga: ['shivamogga'], tumkur: ['tumakuru'],
  chikmagalur: ['chikkamagaluru'], 'dakshina kannada': ['mangalore', 'mangaluru'],
};

/** Districts whose name (or alias) contains the query; names starting with it come first. */
export function matchDistricts<T extends DistrictItem>(list: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  const sorted = [...list].sort((a, b) => a.name.localeCompare(b.name));
  if (!q) return sorted;
  const names = (d: T) => [d.name.toLowerCase(), ...(ALIASES[d.name.toLowerCase()] ?? [])];
  const starts = sorted.filter((d) => names(d).some((n) => n.startsWith(q)));
  const contains = sorted.filter((d) => !starts.includes(d) && names(d).some((n) => n.includes(q)));
  return [...starts, ...contains];
}

const n = (v: number) => Math.round(v).toLocaleString('en-US');

export function planLine(p: { totalTiles: number; forestTiles: number; areaSqKm: number; estMinutes: number }): string {
  return `${n(p.areaSqKm)} km² · ${n(p.totalTiles)} tiles of 1.28 km · ${n(p.forestTiles)} with forest · ~${p.estMinutes} min`;
}

/** Leaflet bounds [[south, west], [north, east]] around every ring ([lng, lat] points). */
export function outlineBounds(rings: [number, number][][]): [[number, number], [number, number]] | null {
  let minLng = Infinity, minLat = Infinity, maxLng = -Infinity, maxLat = -Infinity;
  for (const r of rings) for (const [lng, lat] of r) {
    minLng = Math.min(minLng, lng); maxLng = Math.max(maxLng, lng);
    minLat = Math.min(minLat, lat); maxLat = Math.max(maxLat, lat);
  }
  return Number.isFinite(minLng) ? [[minLat, minLng], [maxLat, maxLng]] : null;
}
