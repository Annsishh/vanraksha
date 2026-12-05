import { authHeader } from '../lib/auth';
import type { SimPassSummary, SimSessionInfo, SimTool } from '../../backend/sim/model';

// Client for /api/sim/* (the officer token from the app's sign-in is sent along).

export interface SimConfig {
  defaultCoords: { lat: number; lng: number };
  defaultName: string;
  passDays: number;
  tools: SimTool[];
  grid: number;
  cellM: number;
}

export class SimApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function req<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(path, { ...init, headers: { ...(init.headers ?? {}), ...authHeader() } });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new SimApiError(data?.error ?? `${res.status} ${res.statusText}`, res.status);
  return data as T;
}

const post = (body: unknown = {}): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const simApi = {
  config: () => req<SimConfig>('/api/sim/config'),
  create: (body: { name?: string; lat?: number; lng?: number; seedFromReal?: boolean } = {}) => req<SimSessionInfo>('/api/sim/sessions', post(body)),
  get: (id: string) => req<SimSessionInfo>(`/api/sim/sessions/${encodeURIComponent(id)}`),
  cut: (id: string, tool: SimTool, cells: string) =>
    req<{ session: SimSessionInfo; canopyLostHa: number }>(`/api/sim/sessions/${encodeURIComponent(id)}/events`, post({ tool, cells })),
  pass: (id: string, cloudy = false) =>
    req<{ summary: SimPassSummary; session: SimSessionInfo }>(`/api/sim/sessions/${encodeURIComponent(id)}/pass`, post({ cloudy })),
  reset: (id: string) => req<SimSessionInfo>(`/api/sim/sessions/${encodeURIComponent(id)}/reset`, post()),
  sceneUrl: (id: string, day: number) => `/api/sim/sessions/${encodeURIComponent(id)}/scene/${day}.jpg`,
  groundUrl: (id: string) => `/api/sim/sessions/${encodeURIComponent(id)}/ground.jpg`,
};

const SESSION_KEY = 'vanrakshak.sim.session';
export const savedSessionId = () => { try { return localStorage.getItem(SESSION_KEY); } catch { return null; } };
export const saveSessionId = (id: string | null) => {
  try { if (id) localStorage.setItem(SESSION_KEY, id); else localStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ }
};
