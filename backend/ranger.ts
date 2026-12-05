import type { AlertAck, AlertEscalation, AlertEvent, CitizenReport, TransferRejection, Verification } from './store';

// ---------------------------------------------------------------------------
// The ranger's view of the alert feed: what is still open, who is on the way,
// what is overdue, and how fast the team responds. Pure functions so the
// dashboard, the Telegram bot and the escalation sweep agree on one answer.
// ---------------------------------------------------------------------------

/** Urgent alerts nobody has answered for this long are escalated. */
export const ESCALATE_AFTER_MINUTES = Math.max(1, Number(process.env.ESCALATE_AFTER_MINUTES) || 30);
/** Older alerts are not escalated (e.g. on first boot over an old feed). */
export const ESCALATE_WINDOW_HOURS = 24;
export const URGENT: AlertEvent['severity'][] = ['critical', 'high'];
const RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

export type ResponseState = 'new' | 'on_the_way' | 'escalated' | 'verified';

export interface QueueItem {
  alert: AlertEvent;
  state: ResponseState;
  ageMin: number;
  ack?: AlertAck;
  escalation?: AlertEscalation;
  verification?: Verification;
  /** Urgent, unanswered and past the escalation threshold. */
  overdue: boolean;
}

export interface RangerSummary {
  at: string;
  queue: QueueItem[];
  stats: {
    open: number;
    awaitingResponse: number;
    onTheWay: number;
    overdue: number;
    escalated7d: number;
    verified7d: number;
    /** Median minutes from alert to first response (ack or verdict), last 30 days. */
    medianResponseMin: number | null;
    responded30d: number;
  };
  /** Citizen reports not yet checked, newest first. */
  reportsToCheck: CitizenReport[];
  /** Verifications, acks and refused airplane-mode packets, newest first. */
  activity: ({ kind: 'ack'; ack: AlertAck; title: string }
    | { kind: 'verification'; verification: Verification; title: string }
    | { kind: 'rejection'; rejection: TransferRejection; title: string })[];
  /** Field checks per person, last 30 days. */
  team: { by: string; checks: number; confirmed: number; onTheWay: number }[];
  escalateAfterMin: number;
}

const minutes = (from: string, to: Date) => Math.max(0, Math.round((to.getTime() - Date.parse(from)) / 60000));

export function responseState(ack?: AlertAck, esc?: AlertEscalation, v?: Verification): ResponseState {
  if (v) return 'verified';
  if (ack) return 'on_the_way';
  if (esc) return 'escalated';
  return 'new';
}

/** Urgent alerts with no ack or verdict, older than the threshold but inside the window. */
export function dueForEscalation(
  alerts: AlertEvent[], acks: AlertAck[], verifications: Verification[], escalations: AlertEscalation[],
  now: Date, afterMin = ESCALATE_AFTER_MINUTES, windowHours = ESCALATE_WINDOW_HOURS,
): AlertEvent[] {
  const answered = new Set([...acks.map((a) => a.alertId), ...verifications.map((v) => v.targetId), ...escalations.map((e) => e.alertId)]);
  return alerts.filter((a) => {
    // Simulated alerts are shown to rangers but never escalated (no senior-group post, no phone call)
    if (a.test || a.simulation || a.quiet || !URGENT.includes(a.severity) || answered.has(a.id)) return false;
    const age = minutes(a.createdAt, now);
    return age >= afterMin && age <= windowHours * 60;
  });
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

export function rangerSummary(input: {
  alerts: AlertEvent[]; acks: AlertAck[]; escalations: AlertEscalation[]; verifications: Verification[]; reports: CitizenReport[]; now: Date;
  escalateAfterMin?: number;
  /** Relayed checks refused on upload (altered / implausible). */
  rejections?: TransferRejection[];
}): RangerSummary {
  const { now } = input;
  const afterMin = input.escalateAfterMin ?? ESCALATE_AFTER_MINUTES;
  const ackBy = new Map(input.acks.map((a) => [a.alertId, a]));
  const escBy = new Map(input.escalations.map((e) => [e.alertId, e]));
  const vBy = new Map(input.verifications.map((v) => [v.targetId, v]));
  const real = input.alerts.filter((a) => !a.test);
  const day = 24 * 60;

  const items: QueueItem[] = real.map((alert) => {
    const ack = ackBy.get(alert.id), escalation = escBy.get(alert.id), verification = vBy.get(alert.id);
    const ageMin = minutes(alert.createdAt, now);
    const state = responseState(ack, escalation, verification);
    return {
      alert, state, ageMin,
      ...(ack ? { ack } : {}), ...(escalation ? { escalation } : {}), ...(verification ? { verification } : {}),
      overdue: !alert.simulation && !ack && !verification && URGENT.includes(alert.severity) && ageMin >= afterMin,
    };
  });
  // Open = no verdict yet. Overdue first, then severity, then oldest.
  const queue = items.filter((i) => i.state !== 'verified').sort((a, b) =>
    Number(b.overdue) - Number(a.overdue) || (RANK[b.alert.severity] ?? 0) - (RANK[a.alert.severity] ?? 0) || b.ageMin - a.ageMin);

  const responseTimes = items.filter((i) => i.ageMin <= 30 * day).map((i) => {
    const first = [i.ack?.at, i.verification?.at].filter((x): x is string => !!x).sort()[0];
    return first ? Math.max(0, Math.round((Date.parse(first) - Date.parse(i.alert.createdAt)) / 60000)) : null;
  }).filter((x): x is number => x != null);

  const within = (at: string, days: number) => now.getTime() - Date.parse(at) <= days * day * 60000;
  const titleOf = new Map(input.alerts.map((a) => [a.id, a.title]));
  const reportTitle = new Map(input.reports.map((r) => [r.id, `Citizen report · ${r.category}`]));
  const atOf = (x: RangerSummary['activity'][number]) => (x.kind === 'ack' ? x.ack.at : x.kind === 'verification' ? x.verification.at : x.rejection.at);
  const activity: RangerSummary['activity'] = [
    ...input.acks.map((ack) => ({ kind: 'ack' as const, ack, title: titleOf.get(ack.alertId) ?? ack.alertId })),
    ...input.verifications.map((verification) => ({
      kind: 'verification' as const, verification,
      title: titleOf.get(verification.targetId) ?? reportTitle.get(verification.targetId) ?? verification.targetId,
    })),
    ...(input.rejections ?? []).map((rejection) => ({
      kind: 'rejection' as const, rejection,
      title: (rejection.alertId && titleOf.get(rejection.alertId)) || 'Relayed field check',
    })),
  ].sort((a, b) => atOf(b).localeCompare(atOf(a))).slice(0, 15);

  const team = new Map<string, { by: string; checks: number; confirmed: number; onTheWay: number }>();
  const member = (by: string) => team.get(by) ?? team.set(by, { by, checks: 0, confirmed: 0, onTheWay: 0 }).get(by)!;
  for (const v of input.verifications) if (v.by && within(v.at, 30)) { const m = member(v.by); m.checks++; if (v.verdict === 'confirmed') m.confirmed++; }
  for (const a of input.acks) if (within(a.at, 30)) member(a.by).onTheWay++;

  return {
    at: now.toISOString(),
    queue,
    stats: {
      open: queue.length,
      awaitingResponse: queue.filter((i) => i.state === 'new' || i.state === 'escalated').length,
      onTheWay: queue.filter((i) => i.state === 'on_the_way').length,
      overdue: queue.filter((i) => i.overdue).length,
      escalated7d: input.escalations.filter((e) => within(e.at, 7)).length,
      verified7d: input.verifications.filter((v) => v.kind === 'alert' && within(v.at, 7)).length,
      medianResponseMin: median(responseTimes),
      responded30d: responseTimes.length,
    },
    reportsToCheck: input.reports.filter((r) => !vBy.has(r.id)).slice(0, 20),
    activity,
    team: [...team.values()].sort((a, b) => b.checks + b.onTheWay - (a.checks + a.onTheWay)),
    escalateAfterMin: afterMin,
  };
}

/** "45 min", "3 h 10 min", "2 d" */
export function fmtMinutes(m: number): string {
  if (m < 60) return `${m} min`;
  if (m < 24 * 60) return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.round(m / (24 * 60))} d`;
}
