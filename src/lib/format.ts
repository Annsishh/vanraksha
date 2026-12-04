import type { ChangeClass } from '../../backend/analysis/land_change';
import type { DriverType, Priority } from '../../backend/analysis/drivers';
import type { Trend } from '../../backend/pipeline';
import type { LegalVerdict } from '../../backend/legal/assess';
import type { BoundaryKind } from '../../backend/legal/boundaries';

// Shared display metadata. Colours: status palette for priority (always shown
// with a text label), and a CVD-validated categorical order for change classes.

export const PRIORITY_META: Record<Priority | 'pending', { label: string; color: string; blurb: string }> = {
  critical: { label: 'Critical', color: '#dc3c3d', blurb: 'Forest loss inside a legally protected area' },
  high: { label: 'High', color: '#f18a59', blurb: 'Confirmed active clearing, mining or industrial expansion' },
  medium: { label: 'Medium', color: '#fbb315', blurb: 'Change detected — worth a closer look' },
  low: { label: 'Low', color: '#0aac23', blurb: 'No significant change' },
  pending: { label: 'Pending', color: '#9c9c9c', blurb: 'Not scanned yet' },
};

export const CLASS_META: Record<ChangeClass, { label: string; color: string; hint: string }> = {
  vegetation_loss: { label: 'Canopy loss', color: '#d28e05', hint: 'Trees removed or thinned — logging, clearing to crops' },
  built_up: { label: 'Built-up', color: '#9887ef', hint: 'Roofs, concrete, roads, industrial sites' },
  bare_soil: { label: 'Bare soil / rock', color: '#e76624', hint: 'Excavation, mining, freshly cleared land' },
  water: { label: 'New water', color: '#338ced', hint: 'Flooding, new reservoir, mine pit lake' },
  burned: { label: 'Burn scar', color: '#e24d8b', hint: 'Fire — dark char with a large NBR drop' },
  regrowth: { label: 'Regrowth', color: '#0aac23', hint: 'Bare land turning green' },
};

export const CLASS_ORDER: ChangeClass[] = ['vegetation_loss', 'built_up', 'bare_soil', 'water', 'burned', 'regrowth'];

export const DRIVER_META: Record<DriverType, { label: string; color: string }> = {
  mining: { label: 'Mining', color: '#e76624' },
  industrial: { label: 'Industrial / construction', color: '#9887ef' },
  fire: { label: 'Fire', color: '#e24d8b' },
  logging: { label: 'Logging / clearing', color: '#d28e05' },
  flooding: { label: 'Flooding', color: '#338ced' },
  regrowth: { label: 'Regrowth', color: '#0aac23' },
};

export const TREND_META: Record<Trend, string> = {
  active_deforestation: 'Clearing grew in every 30-day window',
  new_clearing: 'New clearing in the latest image',
  stable: 'No growth across the 90-day series',
  insufficient_data: 'Not enough cloud-free imagery',
};

/** km² → "6.5 ha" (hectares read better at forest-patch scale). */
export function fmtHa(sqkm: number | null | undefined, digits = 1): string {
  if (sqkm == null || !Number.isFinite(sqkm)) return '—';
  const ha = sqkm * 100;
  if (ha >= 1000) return `${(ha / 100).toFixed(1)} km²`;
  return `${ha.toFixed(ha < 10 ? digits : 0)} ha`;
}

export function fmtTonnes(t: number | null | undefined): string {
  if (t == null || !Number.isFinite(t)) return '—';
  if (t >= 1e6) return `${(t / 1e6).toFixed(1)} Mt`;
  if (t >= 1e3) return `${(t / 1e3).toFixed(1)} kt`;
  return `${Math.round(t)} t`;
}

export function fmtPct(share: number | null | undefined, digits = 1): string {
  if (share == null || !Number.isFinite(share)) return '—';
  return `${(share * 100).toFixed(digits)}%`;
}

export function fmtCoords(c: { lat: number; lng: number } | undefined | null): string {
  return c ? `${c.lat.toFixed(5)}, ${c.lng.toFixed(5)}` : '—';
}

export function timeAgo(iso: string | undefined | null, now = Date.now()): string {
  if (!iso) return 'never';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export const mapsLink = (c: { lat: number; lng: number }) =>
  `https://www.google.com/maps?q=${c.lat.toFixed(5)},${c.lng.toFixed(5)}&t=k`;

/** Demo locations — each was run through the live pipeline before being listed. */
export interface Preset { name: string; region: string; lat: number; lng: number; shows: string; }
export const PRESETS: Preset[] = [
  { name: 'Sandur iron-ore belt', region: 'Ballari, Karnataka', lat: 15.0583, lng: 76.6271, shows: 'Mining expansion into scrub forest' },
  { name: 'Kudremukh', region: 'Western Ghats, Karnataka', lat: 13.2, lng: 75.3, shows: 'Reserve forest + World Heritage Site' },
  { name: 'Kodagu coffee hills', region: 'Western Ghats, Karnataka', lat: 12.5, lng: 75.8, shows: 'Filters out a false YOLO detection' },
];


/** Legal verdict — status colours, always shown with a text label and icon. */
export const VERDICT_META: Record<LegalVerdict, { label: string; color: string; blurb: string }> = {
  likely_illegal: { label: 'Likely illegal', color: '#dc3c3d', blurb: 'Clearing in a restricted zone or beyond a lease boundary, with no permit on file' },
  unverified: { label: 'Permit unknown', color: '#fbb315', blurb: 'Clearing outside every boundary on file — needs a permit check' },
  permitted: { label: 'Likely permitted', color: '#0aac23', blurb: 'Clearing inside a mining lease or approved diversion on file' },
  no_loss: { label: 'No clearing', color: '#9c9c9c', blurb: 'Nothing significant to check' },
};

/** Boundary outline colours — same as the server-drawn overlay (blue = permitted, magenta = restricted). */
export const BOUNDARY_GROUP: Record<BoundaryKind, { group: 'permitted' | 'restricted' | 'context'; color: string; label: string }> = {
  mining_lease: { group: 'permitted', color: '#338ced', label: 'Mining lease' },
  approved_diversion: { group: 'permitted', color: '#338ced', label: 'Approved forest diversion' },
  reserved_forest: { group: 'restricted', color: '#e24d8b', label: 'Reserved forest' },
  protected_area: { group: 'restricted', color: '#e24d8b', label: 'Protected area' },
  no_go: { group: 'restricted', color: '#e24d8b', label: 'No-go zone' },
  context: { group: 'context', color: '#d0d0d0', label: 'Context boundary' },
};

/**
 * Region tile loss bins — one hue (the canopy-loss amber), dark → light as loss
 * grows, so more loss stands out against the dark map. Below the first bin a
 * tile is outline-only.
 */
export const LOSS_BINS: { min: number; color: string; label: string }[] = [
  { min: 0.1, color: '#f6c35b', label: '≥ 10 ha' },
  { min: 0.03, color: '#d99a1a', label: '3–10 ha' },
  { min: 0.01, color: '#a8720a', label: '1–3 ha' },
  { min: 0.005, color: '#6e4a07', label: '0.5–1 ha' },
];
export const lossColor = (sqkm: number | undefined) => LOSS_BINS.find((b) => (sqkm ?? 0) >= b.min)?.color ?? null;
