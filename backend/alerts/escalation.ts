import type { AlertEvent, Store } from '../store';
import type { Channel } from './channels';
import { dueForEscalation, ESCALATE_AFTER_MINUTES } from '../ranger';

// ---------------------------------------------------------------------------
// Escalation: an urgent (high/critical) alert that nobody has acknowledged
// ("On my way") or verified within ESCALATE_AFTER_MINUTES is escalated once:
// a message to the senior group (TELEGRAM_ESCALATION_CHAT_ID, else the
// rangers' group) and a voice call to ALERT_VOICE_TO if configured.
// A Redis claim makes it once-only even with several servers sweeping.
// ---------------------------------------------------------------------------

export const ESCALATION_CLAIM_TTL_SECONDS = 7 * 24 * 3600;

export async function escalationSweep(deps: {
  store: Store;
  /** Telegram escalation post; false/undefined when Telegram is off. */
  notify?: (a: AlertEvent, afterMin: number) => Promise<boolean>;
  /** Voice channel (rings ALERT_VOICE_TO). */
  voice?: Channel | null;
  now?: () => Date;
  afterMin?: number;
}): Promise<string[]> {
  const now = deps.now?.() ?? new Date();
  const afterMin = deps.afterMin ?? ESCALATE_AFTER_MINUTES;
  const { store } = deps;
  const [alerts, acks, verifications, escalations] = await Promise.all([
    store.listAlerts(), store.listAcks(), store.listVerifications(), store.listEscalations(),
  ]);
  const escalated: string[] = [];
  for (const a of dueForEscalation(alerts, acks, verifications, escalations, now, afterMin)) {
    if (!(await store.claimAlert(`escalate:${a.id}`, ESCALATION_CLAIM_TTL_SECONDS))) continue;
    const delivered: string[] = [];
    if (deps.notify && (await deps.notify(a, afterMin).catch(() => false))) delivered.push('telegram');
    if (deps.voice?.enabled) {
      const r = await deps.voice.send({ ...a, title: `Escalation: ${a.title}` }, {}).catch(() => null);
      if (r?.ok) delivered.push('voice');
    }
    await store.saveEscalation({ alertId: a.id, at: now.toISOString(), delivered });
    await store.incrCounter('escalations').catch(() => {});
    console.log(`[Escalation] ${a.id} (${a.severity}) unanswered for ${afterMin}+ min → ${delivered.join(', ') || 'recorded only'}`);
    escalated.push(a.id);
  }
  return escalated;
}
