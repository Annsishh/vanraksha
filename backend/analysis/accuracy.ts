import type { AlertEvent, CitizenReport, Verification } from '../store';

/**
 * True for alerts the system raised from real imagery. Test alerts, officer
 * dispatches ("field_check") and forest-simulator alerts are not model
 * predictions about real forest, so they stay out of precision and the alert
 * statistics.
 */
export const isModelAlert = (a: Pick<AlertEvent, 'test' | 'type' | 'simulation'>) => !a.test && !a.simulation && a.type !== 'field_check';

// ---------------------------------------------------------------------------
// Measured accuracy from field ground truth — not a claim, a running tally.
//
// Precision: of the alerts an officer checked on the ground, how many were
//            real clearing? (confirmed vs false_alarm)
// Recall:    of clearings that people on the ground reported and an officer
//            confirmed, inside a watched area, how many had the system
//            already alerted on? (a confirmed report with no alert = a miss)
// F1 combines them. Every number updates live as officers verify.
// ---------------------------------------------------------------------------

/** An alert counts as having "caught" a report if raised this long before … */
export const MATCH_BEFORE_DAYS = 60;
/** … or this long after the report was filed. */
export const MATCH_AFTER_DAYS = 14;
const DAY = 86400e3;

export interface AccuracySummary {
  precision: number | null;
  recall: number | null;
  f1: number | null;
  alerts: { verified: number; confirmed: number; falseAlarms: number; unsure: number; pending: number };
  reports: { confirmed: number; detected: number; missed: number };
  byType: { type: string; confirmed: number; falseAlarms: number; precision: number | null }[];
  /** Weekly tally of verifications (ISO week start date). */
  timeline: { week: string; confirmed: number; falseAlarms: number; precision: number | null }[];
  /** Unverified real alerts, newest first (what officers should check next). */
  pendingAlerts: AlertEvent[];
  missedReports: CitizenReport[];
}

const ratio = (a: number, b: number) => (b > 0 ? a / b : null);

const weekStart = (iso: string) => {
  const d = new Date(iso);
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
};

export function computeAccuracy(alerts: AlertEvent[], verifications: Verification[], reports: CitizenReport[]): AccuracySummary {
  const real = alerts.filter(isModelAlert);
  const vByTarget = new Map(verifications.map((v) => [v.targetId, v]));

  let confirmed = 0, falseAlarms = 0, unsure = 0;
  const byType = new Map<string, { confirmed: number; falseAlarms: number }>();
  const weeks = new Map<string, { confirmed: number; falseAlarms: number }>();
  const pending: AlertEvent[] = [];

  for (const a of real) {
    const v = vByTarget.get(a.id);
    if (!v || v.kind !== 'alert') { pending.push(a); continue; }
    if (v.verdict === 'unsure') { unsure++; continue; }
    const t = byType.get(a.type) ?? { confirmed: 0, falseAlarms: 0 };
    const w = weeks.get(weekStart(v.at)) ?? { confirmed: 0, falseAlarms: 0 };
    if (v.verdict === 'confirmed') { confirmed++; t.confirmed++; w.confirmed++; }
    else { falseAlarms++; t.falseAlarms++; w.falseAlarms++; }
    byType.set(a.type, t);
    weeks.set(weekStart(v.at), w);
  }

  // Recall from confirmed ground reports inside watched areas
  let detected = 0;
  const missed: CitizenReport[] = [];
  let confirmedReports = 0;
  for (const r of reports) {
    const v = vByTarget.get(r.id);
    if (!v || v.kind !== 'report' || v.verdict !== 'confirmed' || !r.nearbyAois.length) continue;
    confirmedReports++;
    const t = Date.parse(r.createdAt);
    const caught = real.some((a) => r.nearbyAois.includes(a.aoi_id)
      && Date.parse(a.createdAt) >= t - MATCH_BEFORE_DAYS * DAY
      && Date.parse(a.createdAt) <= t + MATCH_AFTER_DAYS * DAY
      && vByTarget.get(a.id)?.verdict !== 'false_alarm');
    if (caught) detected++; else missed.push(r);
  }

  const precision = ratio(confirmed, confirmed + falseAlarms);
  const recall = ratio(detected, detected + missed.length);
  const f1 = precision != null && recall != null && precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : null;

  return {
    precision, recall, f1,
    alerts: { verified: confirmed + falseAlarms + unsure, confirmed, falseAlarms, unsure, pending: pending.length },
    reports: { confirmed: confirmedReports, detected, missed: missed.length },
    byType: [...byType.entries()].map(([type, c]) => ({ type, ...c, precision: ratio(c.confirmed, c.confirmed + c.falseAlarms) }))
      .sort((a, b) => b.confirmed + b.falseAlarms - (a.confirmed + a.falseAlarms)),
    timeline: [...weeks.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([week, c]) => ({ week, ...c, precision: ratio(c.confirmed, c.confirmed + c.falseAlarms) })),
    pendingAlerts: pending.slice(0, 50),
    missedReports: missed.slice(0, 50),
  };
}
