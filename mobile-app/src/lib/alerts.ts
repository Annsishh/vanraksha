import type { AlertEvent, Verification } from '../../../backend/store';

// The phone keeps its own copy of the alert feed (IndexedDB) so it works with
// no signal. These pure helpers merge what arrives — the full list from
// /api/alerts, single alerts from the live stream, verifications — into it.

export type FieldAlert = AlertEvent;
export type { Verification };

/** How many alerts the phone keeps offline. */
export const ALERT_CACHE_LIMIT = 100;

const newestFirst = (a: FieldAlert, b: FieldAlert) => b.createdAt.localeCompare(a.createdAt);

/** Union by id (incoming wins, but a known verification is never lost), newest first, capped. */
export function mergeAlerts(existing: FieldAlert[], incoming: FieldAlert[], limit = ALERT_CACHE_LIMIT): FieldAlert[] {
  const byId = new Map(existing.map((a) => [a.id, a]));
  for (const a of incoming) {
    const old = byId.get(a.id);
    byId.set(a.id, old ? { ...old, ...a, verification: a.verification ?? old.verification } : a);
  }
  return [...byId.values()].sort(newestFirst).slice(0, limit);
}

/** Ids in `after` that were not in `before` — alerts that arrived while the phone was away. */
export function arrivedIds(before: FieldAlert[], after: FieldAlert[]): string[] {
  const known = new Set(before.map((a) => a.id));
  return after.filter((a) => !known.has(a.id)).map((a) => a.id);
}

/** Records a verification (from this phone or another officer) on its alert. */
export function applyVerification(alerts: FieldAlert[], v: Pick<Verification, 'targetId' | 'verdict' | 'at'> & Partial<Verification>): FieldAlert[] {
  return alerts.map((a) => (a.id === v.targetId
    ? { ...a, verification: { kind: 'alert', note: undefined, ...a.verification, ...v } as Verification }
    : a));
}

/** Split for the list screen: alerts still to check (most severe, then newest) and the rest. */
export function partitionAlerts(alerts: FieldAlert[], pendingIds: Set<string> = new Set()) {
  const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
  const todo = alerts.filter((a) => !a.verification && !pendingIds.has(a.id));
  const done = alerts.filter((a) => a.verification || pendingIds.has(a.id));
  todo.sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9) || newestFirst(a, b));
  return { todo, done };
}

export const SEVERITY_COLOR: Record<string, string> = {
  critical: '#dc3c3d', high: '#f18a59', medium: '#fbb315', low: '#0aac23',
};

export const TYPE_LABEL: Record<string, string> = {
  field_check: 'Field check request',
  active_deforestation: 'Active deforestation',
  growth: 'Clearing growing',
  new_clearing_confirmed: 'New clearing',
  mining: 'Mining expansion',
  industrial: 'Industrial expansion',
  fire: 'Fire',
  protected_area: 'Protected area loss',
  recent_clearing: 'Fresh clearing',
  radar_loss: 'Radar loss',
  likely_illegal: 'Likely illegal',
};

/** "just now", "5 min ago", "3 h ago", "2 d ago" */
export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, (now - Date.parse(iso)) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
