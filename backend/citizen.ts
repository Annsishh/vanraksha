import { randomBytes } from 'crypto';
import type { AlertEvent, CitizenReport, CitizenUser, Verification } from './store';
import { distanceKm } from './store';
import { hashPassword, normalizeLogin } from './auth';

// ---------------------------------------------------------------------------
// Citizen accounts and "My reports". A citizen registers with a name and a
// phone number or email + password, files reports while signed in, and later
// sees each report's progress — received → forwarded to officers → field
// checked → outcome — plus a downloadable acknowledgement receipt.
// ---------------------------------------------------------------------------

export const PASSWORD_MIN = 6;
export const NAME_MAX = 60;
/** Alerts this close to a report, raised up to 30 days after it, count as "acted on". */
export const RELATED_ALERT_KM = 2;
export const RELATED_ALERT_DAYS = 30;

export const newUserId = () => `usr_${randomBytes(6).toString('hex')}`;

export function validateRegistration(body: any): { ok: true; name: string; login: string; password: string } | { ok: false; error: string } {
  const name = typeof body?.name === 'string' ? body.name.trim().slice(0, NAME_MAX) : '';
  if (name.length < 2) return { ok: false, error: 'Please enter your name' };
  const login = normalizeLogin(body?.login);
  if (!login) return { ok: false, error: 'Enter a 10-digit mobile number or an email address' };
  const password = typeof body?.password === 'string' ? body.password : '';
  if (password.length < PASSWORD_MIN) return { ok: false, error: `Password must be at least ${PASSWORD_MIN} characters` };
  if (password.length > 200) return { ok: false, error: 'Password is too long' };
  return { ok: true, name, login, password };
}

export function makeUser(v: { name: string; login: string; password: string }, now: Date, id = newUserId()): CitizenUser {
  return { id, name: v.name, login: v.login, passwordHash: hashPassword(v.password), createdAt: now.toISOString() };
}

export type ReportStage = 'submitted' | 'forwarded' | 'field_check' | 'closed';
export interface TimelineStep { key: ReportStage; label: string; detail: string; at?: string; done: boolean }

export interface MyReport extends CitizenReport {
  status: 'received' | 'under_review' | 'confirmed' | 'not_confirmed' | 'inconclusive';
  statusLabel: string;
  timeline: TimelineStep[];
  /** Satellite alerts raised near this spot after the report. */
  relatedAlerts: { id: string; title: string; severity: string; createdAt: string; aoi_id: string }[];
}

const STATUS_LABEL: Record<MyReport['status'], string> = {
  received: 'Received', under_review: 'With forest officers', confirmed: 'Confirmed by forest officers',
  not_confirmed: 'Checked — nothing found', inconclusive: 'Checked — inconclusive',
};

/** Where a citizen's report stands, as a 4-step timeline. */
export function reportProgress(r: CitizenReport, verification: Verification | undefined, alerts: AlertEvent[], watchNames: Map<string, string>): MyReport {
  const t0 = Date.parse(r.createdAt);
  const relatedAlerts = alerts
    .filter((a) => !a.test && !a.simulation && distanceKm(a.coords, r.coords) <= RELATED_ALERT_KM
      && Date.parse(a.createdAt) >= t0 - 24 * 3600e3 && Date.parse(a.createdAt) <= t0 + RELATED_ALERT_DAYS * 24 * 3600e3)
    .slice(0, 5)
    .map((a) => ({ id: a.id, title: a.title, severity: a.severity, createdAt: a.createdAt, aoi_id: a.aoi_id }));

  const linked = r.nearbyAois.length > 0;
  const status: MyReport['status'] = verification
    ? verification.verdict === 'confirmed' ? 'confirmed' : verification.verdict === 'false_alarm' ? 'not_confirmed' : 'inconclusive'
    : linked || relatedAlerts.length ? 'under_review' : 'received';

  const areaNames = r.nearbyAois.map((id) => watchNames.get(id) ?? id);
  const timeline: TimelineStep[] = [
    { key: 'submitted', label: 'Report received', detail: `${r.photoMime ? 'Photo and location' : 'Location'} saved securely`, at: r.createdAt, done: true },
    {
      key: 'forwarded', label: 'Sent to forest officers',
      detail: linked ? `Attached to watched area${areaNames.length > 1 ? 's' : ''}: ${areaNames.join(', ')}` : 'Posted to the rangers’ channel for review',
      at: r.createdAt, done: true,
    },
    {
      key: 'field_check', label: 'Checked in the field',
      detail: verification ? `${verification.by ? `By ${verification.by}` : 'By a forest officer'}${verification.distanceM != null ? ` · ${verification.distanceM} m from your spot` : ''}`
        : relatedAlerts.length ? `Satellite also flagged this area (${relatedAlerts.length} alert${relatedAlerts.length > 1 ? 's' : ''}) — awaiting a visit` : 'Awaiting a field visit',
      ...(verification ? { at: verification.at } : {}), done: !!verification,
    },
    {
      key: 'closed', label: 'Outcome',
      detail: verification ? `${STATUS_LABEL[status]}${verification.note ? ` — "${verification.note}"` : ''}` : 'Pending',
      ...(verification ? { at: verification.at } : {}), done: !!verification,
    },
  ];
  return { ...r, ...(verification ? { verification } : {}), status, statusLabel: STATUS_LABEL[status], timeline, relatedAlerts };
}

export function citizenStats(reports: MyReport[]) {
  return {
    total: reports.length,
    confirmed: reports.filter((r) => r.status === 'confirmed').length,
    underReview: reports.filter((r) => r.status === 'under_review' || r.status === 'received').length,
    checked: reports.filter((r) => !!r.verification).length,
    linkedToWatch: reports.filter((r) => r.nearbyAois.length > 0).length,
  };
}
