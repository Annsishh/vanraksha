import type { AreaRecord } from '../../backend/pipeline';
import type { AlertEvent, CitizenReport, ScanSummary, WatchEntry } from '../../backend/store';
import type { DashboardSummary } from '../../backend/app';
import type { Region, RegionTile, RegionTileImages, RegionProgress, RegionBounds } from '../../backend/regions';
import type { Boundary, BoundaryKind } from '../../backend/legal/boundaries';

export type { AreaRecord, AlertEvent, CitizenReport, ScanSummary, WatchEntry, DashboardSummary };
export type { Region, RegionTile, RegionTileImages, RegionProgress, RegionBounds, Boundary, BoundaryKind };

export interface Health {
  redis: boolean;
  kafka?: { producer: boolean; scanWorker: boolean; notifier: boolean; regionWorker?: boolean };
  features?: Record<string, boolean>;
}

export interface Delivery { channel: string; ok: boolean; detail?: string; }
export interface AlertLanguages {
  available: { code: string; name: string }[];
  /** Enabled channel → its language code. */
  channels: Record<string, string>;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(data?.error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

const json = (body: unknown): RequestInit => ({
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

export const api = {
  monitor: (coords: string | { lat: number; lng: number }, name?: string) =>
    request<{ status: string; aoi_id: string }>('/api/monitor', json({ coords, name, userId: 'demo_user' })),
  /** Raw response (status + body) so the poller can interpret 404s and network errors itself. */
  historyRaw: async (aoiId: string): Promise<{ status: number; data: any } | { networkError: string }> => {
    try {
      const res = await fetch(`/api/history/${aoiId}`);
      return { status: res.status, data: await res.json().catch(() => null) };
    } catch (err) {
      return { networkError: (err as Error).message };
    }
  },
  history: (aoiId: string) => request<AreaRecord>(`/api/history/${aoiId}`),
  watches: () => request<WatchEntry[]>('/api/watches'),
  removeWatch: (aoiId: string) => request<{ removed: boolean }>(`/api/watches/${aoiId}`, { method: 'DELETE' }),
  rescan: (aoiId: string) => request<{ status: string; aoi_id: string }>(`/api/watches/${aoiId}/rescan`, { method: 'POST' }),
  scanHistory: (aoiId: string) => request<ScanSummary[]>(`/api/watches/${aoiId}/history`),
  alerts: () => request<AlertEvent[]>('/api/alerts'),
  alertLanguages: () => request<AlertLanguages>('/api/alerts/languages'),
  testAlert: (lang?: string) => request<{ lang: string; deliveries: Delivery[] }>('/api/alerts/test', json({ lang })),
  dashboard: () => request<DashboardSummary>('/api/dashboard'),
  health: () => request<Health>('/api/health'),
  reports: () => request<CitizenReport[]>('/api/reports'),
  submitReport: (form: FormData) => request<CitizenReport>('/api/reports', { method: 'POST', body: form }),

  createRegion: (name: string, bounds: RegionBounds) =>
    request<{ region: Region; progress: RegionProgress }>('/api/regions', json({ name, bounds, userId: 'demo_user' })),
  regions: () => request<{ region: Region; progress: RegionProgress }[]>('/api/regions'),
  region: (id: string) => request<{ region: Region; tiles: RegionTile[]; progress: RegionProgress }>(`/api/regions/${id}`),
  regionTileImages: (id: string, index: number) => request<RegionTileImages>(`/api/regions/${id}/tiles/${index}/images`),
  deleteRegion: (id: string) => request<{ removed: boolean }>(`/api/regions/${id}`, { method: 'DELETE' }),

  boundaries: () => request<Boundary[]>('/api/boundaries'),
  uploadBoundary: (body: { kind: BoundaryKind; name?: string; note?: string; text?: string; geojson?: unknown }) =>
    request<Boundary[]>('/api/boundaries', json(body)),
  deleteBoundary: (id: string) => request<{ removed: boolean }>(`/api/boundaries/${id}`, { method: 'DELETE' }),
};
