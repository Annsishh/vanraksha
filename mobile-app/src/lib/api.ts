import type { FieldAlert } from './alerts';
import { classifyStatus, type PendingCheck, type SendResult } from './outbox';
import { classifyRelayStatus, type RelayItem, type RelayResult } from './relay';

// API client for the phone. Same server and endpoints as the website. The
// officer token (from the PIN) is kept on the phone until it expires.

const SESSION_KEY = 'canopywatch.field.session';
export interface Session { token: string; expiresAt: string }

export function getSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as Session | null;
    return s && Date.parse(s.expiresAt) > Date.now() ? s : null;
  } catch { return null; }
}

export function setSession(s: Session | null) {
  try { if (s) localStorage.setItem(SESSION_KEY, JSON.stringify(s)); else localStorage.removeItem(SESSION_KEY); } catch { /* storage blocked */ }
}

const authHeader = (): Record<string, string> => {
  const s = getSession();
  return s ? { Authorization: `Bearer ${s.token}` } : {};
};

/** Requests on a weak forest signal can hang for minutes; give up and let the outbox retry. */
const timeout = (ms: number) => (typeof AbortSignal !== 'undefined' && 'timeout' in AbortSignal ? AbortSignal.timeout(ms) : undefined);

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function request<T>(path: string, init: RequestInit = {}, ms = 15000): Promise<T> {
  const res = await fetch(path, { ...init, signal: timeout(ms), headers: { ...(init.headers ?? {}), ...authHeader() } });
  const text = await res.text();
  let data: any = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
  if (!res.ok) throw new ApiError(data?.error ?? `${res.status} ${res.statusText}`, res.status);
  return data as T;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export interface AlertImages { before?: string | null; after?: string | null; beforeLabel?: string; afterLabel?: string }

export const api = {
  alerts: () => request<FieldAlert[]>('/api/alerts'),
  /** One alert by id (fills in an alert opened from an SMS link). */
  alert: (id: string) => request<FieldAlert>(`/api/alerts/${encodeURIComponent(id)}`),
  images: (id: string) => request<AlertImages>(`/api/alerts/${encodeURIComponent(id)}/images`, {}, 30000),
  me: () => request<{ role: 'officer' | 'citizen'; open: boolean }>('/api/auth/me'),
  login: (pin: string) => request<Session & { open?: boolean }>('/api/auth/login', post({ pin })),
  /** Registers this phone's public signing key (officer sign-in needed). */
  registerDevice: (body: { id: string; publicKey: JsonWebKey; label: string }) => request<{ device: { id: string } }>('/api/field/devices', post(body)),
  /** Night watch: hot squares, tonight's list, recent signs and flights (officer sign-in needed). Unchecked: see isSummary. */
  /** Night watch: tonight's spots (officer sign-in needed). Unchecked: an older server answers with the web page (see isRiskSummary). */
  riskmap: () => request<unknown>('/api/riskmap?spots=100&outlines=0', {}, 20000),
};

/** Sends one queued field check; the outbox decides whether to retry from the result. */
export async function sendCheck(c: PendingCheck): Promise<SendResult> {
  const res = await fetch(`/api/alerts/${encodeURIComponent(c.alertId)}/verify`, {
    ...post({ verdict: c.verdict, note: c.note, by: c.by, location: c.location, accuracyM: c.accuracyM, photo: c.photo }),
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    signal: timeout(20000),
  });
  let error: string | undefined;
  try { error = (await res.json())?.error; } catch { /* empty body */ }
  return classifyStatus(res.status, error);
}

/** Uploads a field check that reached this phone by QR (airplane-mode transfer). */
export async function sendRelay(item: RelayItem, uploadedBy: string): Promise<RelayResult> {
  const res = await fetch('/api/field/transfer', {
    ...post({ envelope: item.envelope, uploadedBy }),
    headers: { 'Content-Type': 'application/json', ...authHeader() },
    signal: timeout(20000),
  });
  let error: string | undefined;
  let json = true;
  try { error = (await res.json())?.error; } catch { json = false; }
  // An HTML 404 means the server predates relayed checks (e.g. an older copy on another PC):
  // keep the check and retry later instead of dropping it as "alert not found"
  if (res.status === 404 && !json) return { ok: false, retry: true, error: 'This server does not accept relayed checks yet — it will be retried' };
  return classifyRelayStatus(res.status, error);
}

