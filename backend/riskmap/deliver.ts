import type { Store } from '../store';
import type { RiskSender } from './telegram';
import { localClock, localDay, zoneName, type RiskTrigger, type TriggerNotice } from './model';

// ---------------------------------------------------------------------------
// Delivers a trigger's message to the VanRakshak Telegram group and records on
// the trigger what really happened (sending → sent / failed), so the
// dashboard shows the real result, never a guess (CLAUDE.md Error Log).
//   · when found: three tries (now, +3 s, +10 s)
//   · after that, each 10-minute check tries once more, for 2 hours,
//     marked "Sent late"
// Never throws: the trigger is already saved.
// ---------------------------------------------------------------------------

export const NOTICE_RETRY_DELAYS_MS = [3_000, 10_000];
export const NOTICE_RETRY_HOURS = 2;
/** A notice still "sending" this long after its last try was cut off (server restart); the check takes it over. */
export const STALE_SENDING_MS = 5 * 60e3;
/** One retry per notice per check, even with several servers. */
export const NOTICE_CLAIM_TTL_SECONDS = 15 * 60;
/** Telegram's limit is 4096 characters; leave room. */
export const MAX_MESSAGE_CHARS = 3900;

type Send = Pick<RiskSender, 'message'>;
type Log = Pick<Console, 'warn' | 'log'>;

const errorText = (err: unknown) => ((err as Error)?.message ?? String(err)).slice(0, 300);

async function recordNotice(store: Store, id: string, notice: TriggerNotice): Promise<void> {
  const t = await store.getRiskTrigger(id);
  if (t) await store.saveRiskTrigger({ ...t, notice });
}

export async function deliverTriggerNotice(deps: {
  store: Store;
  send: Send;
  triggerId: string;
  text: string;
  now: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: Log;
}): Promise<TriggerNotice> {
  const log = deps.log ?? console;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const save = (n: TriggerNotice) => recordNotice(deps.store, deps.triggerId, n)
    .catch((err) => log.warn(`[RiskMap] Could not record the Telegram result for ${deps.triggerId}: ${errorText(err)}`));
  for (let attempts = 1; ; attempts++) {
    try {
      await deps.send.message(deps.text);
      const notice: TriggerNotice = { state: 'sent', at: deps.now().toISOString(), attempts, text: deps.text };
      await save(notice);
      return notice;
    } catch (err) {
      const last = attempts > NOTICE_RETRY_DELAYS_MS.length;
      const notice: TriggerNotice = { state: last ? 'failed' : 'sending', at: deps.now().toISOString(), attempts, error: errorText(err), text: deps.text };
      await save(notice);
      if (last) {
        log.warn(`[RiskMap] Trigger ${deps.triggerId}: message to the VanRakshak group not sent (${notice.error}); retrying every 10 min for ${NOTICE_RETRY_HOURS} h`);
        return notice;
      }
      await sleep(NOTICE_RETRY_DELAYS_MS[attempts - 1]);
    }
  }
}

export function needsRetry(t: RiskTrigger, now: Date): boolean {
  const n = t.notice;
  if (!n || !n.text || (n.state !== 'failed' && n.state !== 'sending')) return false;
  if (now.getTime() - Date.parse(t.foundAt) > NOTICE_RETRY_HOURS * 3600e3) return false;
  return n.state === 'failed' || now.getTime() - Date.parse(n.at) >= STALE_SENDING_MS;
}

/** The message as first written, marked late. */
export function lateNoticeText(text: string, foundAtIso: string, tzOffsetMin: number): string {
  const prefix = `(Sent late: Telegram could not be reached when this was found at ${localClock(foundAtIso, tzOffsetMin)} ${zoneName(tzOffsetMin)}, ${localDay(foundAtIso, tzOffsetMin)}.)\n\n`;
  const all = prefix + text;
  return all.length > MAX_MESSAGE_CHARS ? `${all.slice(0, MAX_MESSAGE_CHARS - 1)}…` : all;
}

/** The 10-minute check: one more try for each trigger message that didn't go out. */
export async function retryTriggerNotices(deps: {
  store: Store;
  send: Send | null;
  tzOffsetMin: number;
  now?: () => Date;
  log?: Log;
}): Promise<{ tried: number; sent: number }> {
  const result = { tried: 0, sent: 0 };
  if (!deps.send) return result;
  const log = deps.log ?? console;
  const now = deps.now ?? (() => new Date());
  const t0 = now();
  const since = new Date(t0.getTime() - 3 * 86400e3).toISOString();
  for (const t of (await deps.store.listRiskTriggers(since)).filter((x) => needsRetry(x, t0))) {
    const n = t.notice!;
    if (!(await deps.store.claimJob(`riskmap-notice:${t.id}:${n.attempts}`, NOTICE_CLAIM_TTL_SECONDS).catch(() => false))) continue;
    result.tried++;
    const text = lateNoticeText(n.text!, t.foundAt, deps.tzOffsetMin);
    let notice: TriggerNotice;
    try {
      await deps.send.message(text);
      notice = { state: 'sent', at: now().toISOString(), attempts: n.attempts + 1, text };
      result.sent++;
      log.log(`[RiskMap] Trigger ${t.id}: message sent late (try ${n.attempts + 1})`);
    } catch (err) {
      notice = { ...n, state: 'failed', at: now().toISOString(), attempts: n.attempts + 1, error: errorText(err) };
    }
    await recordNotice(deps.store, t.id, notice).catch((err) => log.warn(`[RiskMap] Could not record the Telegram result for ${t.id}: ${errorText(err)}`));
  }
  return result;
}
