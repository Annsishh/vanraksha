// Pure helpers for the Autopilot view: what colour a tile is, and how long is left.

export type TileState = 'queued' | 'clear' | 'suspected' | 'flagged' | 'scanned' | 'no_data' | 'failed';

export const TILE_STYLE: Record<TileState, { label: string; color: string; fill: string | null; dashed?: boolean }> = {
  queued: { label: 'queued', color: '#6b7280', fill: null, dashed: true },
  clear: { label: 'clear', color: '#0aac23', fill: '#0aac23' },
  suspected: { label: 'some loss (< 1 ha)', color: '#fbb315', fill: '#fbb315' },
  flagged: { label: 'flagged (≥ 1 ha)', color: '#f87171', fill: '#dc3c3d' },
  scanned: { label: 'flagged → full scan', color: '#ffffff', fill: '#dc3c3d' },
  no_data: { label: 'no clear image', color: '#9c9c9c', fill: null, dashed: true },
  failed: { label: 'failed', color: '#b91c1c', fill: null, dashed: true },
};

export function tileState(t: { s: string; lossHa?: number; flagged?: boolean; watchId?: string }): TileState {
  if (t.s === 'queued') return 'queued';
  if (t.s === 'no_data') return 'no_data';
  if (t.s === 'failed') return 'failed';
  if (t.watchId) return 'scanned';
  if (t.flagged) return 'flagged';
  return (t.lossHa ?? 0) >= 0.5 ? 'suspected' : 'clear';
}

/** Minutes left at the run's own pace so far; null before any tile is done or when finished. */
export function etaMinutes(createdAt: string, total: number, queued: number, now = Date.now()): number | null {
  const done = total - queued;
  const elapsed = (now - Date.parse(createdAt)) / 60000;
  if (!queued || done <= 0 || elapsed <= 0) return null;
  return Math.max(1, Math.round((queued * elapsed) / done));
}
