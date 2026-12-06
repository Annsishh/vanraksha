import type { Store } from '../store';
import { briefKey, storedRanking } from './rank';
import { MAX_MESSAGE_CHARS } from './deliver';
import type { RiskSender } from './telegram';
import { HONESTY_LINE } from './rules';
import {
  TRIGGER_LABEL, coordText, localClock, localDate, mapLink, zoneName,
  type BriefResult, type RiskForest, type RiskRanking, type RiskSettings, type RiskSpot, type RiskTrigger,
} from './model';

// ---------------------------------------------------------------------------
// The evening list: once a day after RISKMAP_BRIEF_TIME (18:00 IST), each
// forest's top-1 % spots go to the VanRakshak Telegram group: the top 10 as
// text with map links, every spot as a CSV file. Once per forest per local
// day, even with several servers (Redis claim); a forest whose message fails
// three times gives its claim back, so the next 10-minute check tries again.
// ---------------------------------------------------------------------------

export const BRIEF_CLAIM_TTL_SECONDS = 36 * 3600;
export const BRIEF_RESULT_TTL_SECONDS = 3 * 86400;
export const SPOTS_IN_MESSAGE = 10;
const RETRY_DELAYS_MS = [5_000, 30_000];

const minutesOf = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

/** Minutes since local midnight in the forest's time zone. */
export function localMinutes(now: Date, tzOffsetMin: number): number {
  const d = new Date(now.getTime() + tzOffsetMin * 60e3);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-IN')} ${n === 1 ? one : many}`;

function spotLines(s: RiskSpot): string[] {
  const flags = s.triggerIds.length ? ' · 🔥/📡 trigger nearby' : '';
  return [
    `${s.rank}. ${s.points} pts${s.target ? ' · TARGET (80+)' : ''} · ${coordText(s)} · ${s.areaHa} ha${flags}`,
    `   ${s.reasons.join(' · ')}`,
    `   ${mapLink(s)}`,
  ];
}

export function briefText(forest: Pick<RiskForest, 'name'>, r: RiskRanking, triggers: RiskTrigger[], settings: Pick<RiskSettings, 'tzOffsetMin' | 'topShare'>, date: string): string {
  const pct = `${Math.round(settings.topShare * 1000) / 10}%`;
  const head = [
    `🗺️ Night watch · ${forest.name} · tonight's top ${pct} (${date})`,
    `${count(r.spots.length, 'spot')} from the top ${pct} of ${count(r.scored, 'cell')} of 30 m (lowest ${r.cutoff} points; ${count(r.target, 'cell')} reach 80+).`,
    ...(r.partsReady < r.partsTotal ? [`Based on ${r.partsReady} of ${r.partsTotal} parts: the rest are still being mapped.`] : []),
    HONESTY_LINE,
    '',
  ];
  const tail: string[] = [];
  if (triggers.length) {
    tail.push('', 'Last 24 h near the top spots:');
    for (const t of triggers.slice(0, 5)) {
      tail.push(`• ${TRIGGER_LABEL[t.kind]} at ${localClock(t.at, settings.tzOffsetMin)} ${zoneName(settings.tzOffsetMin)}, ${coordText(t.coords)} (${t.nearest.distanceM} m from a top spot)`);
    }
  }
  const shown = r.spots.slice(0, SPOTS_IN_MESSAGE);
  for (let k = shown.length; k >= 0; k--) {
    const more = r.spots.length - k;
    const body = shown.slice(0, k).flatMap(spotLines);
    const lines = [...head, ...body, ...(more > 0 ? ['', `…and ${count(more, 'more spot')}: every coordinate is in the CSV below, on the dashboard and on the phones.`] : []), ...tail];
    const text = lines.join('\n');
    if (text.length <= MAX_MESSAGE_CHARS || k === 0) return text.length > MAX_MESSAGE_CHARS ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…` : text;
  }
  return head.join('\n');
}

const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** Every spot, for a spreadsheet or a GPS app. */
export function spotsCsv(spots: RiskSpot[]): string {
  const header = ['rank', 'lat', 'lng', 'points', 'target_80_plus', 'area_ha', 'low_ground', 'water_m', 'water_source', 'canopy_pct', 'access_m', 'access_kind', 'triggers_nearby', 'reasons', 'map'];
  const rows = spots.map((s) => [
    s.rank, s.lat.toFixed(6), s.lng.toFixed(6), s.points, s.target ? 'yes' : 'no', s.areaHa, s.lowGround ?? '', s.waterM ?? '', s.waterSource ?? '',
    s.canopyPct ?? '', s.accessM ?? '', s.accessKind ?? '', s.triggerIds.length, s.reasons.join('; '), mapLink(s),
  ].map(csvCell).join(','));
  return [header.join(','), ...rows].join('\n') + '\n';
}

export const csvName = (forest: Pick<RiskForest, 'name'>, date: string) =>
  `night-watch-${forest.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'forest'}-${date}.csv`;

export async function storedBrief(store: Store, date: string, forestId: string): Promise<BriefResult | null> {
  const raw = await store.getRiskBlob(briefKey(date, forestId)).catch(() => null);
  if (!raw) return null;
  try { return JSON.parse(raw) as BriefResult; } catch { return null; }
}

export type BriefOutcome = { outcome: 'no_channel' | 'not_yet' | 'done'; sent: string[]; failed: string[] };

export async function riskBriefSweep(deps: {
  store: Store;
  settings: Pick<RiskSettings, 'briefTime' | 'tzOffsetMin' | 'topShare'>;
  send: Pick<RiskSender, 'brief'> | null;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  log?: Pick<Console, 'warn' | 'log'>;
}): Promise<BriefOutcome> {
  const out: BriefOutcome = { outcome: 'done', sent: [], failed: [] };
  if (!deps.send) return { ...out, outcome: 'no_channel' };
  const now = deps.now?.() ?? new Date();
  const log = deps.log ?? console;
  if (localMinutes(now, deps.settings.tzOffsetMin) < minutesOf(deps.settings.briefTime)) return { ...out, outcome: 'not_yet' };
  const date = localDate(now, deps.settings.tzOffsetMin);
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const since = new Date(now.getTime() - 24 * 3600e3).toISOString();
  const triggers = await deps.store.listRiskTriggers(since);
  for (const forest of (await deps.store.listRiskForests()).filter((f) => !f.removedAt && !f.demo)) {
    const ranking = await storedRanking(deps.store, forest.id);
    if (!ranking?.spots.length) continue; // nothing mapped yet: no claim, so a list still goes out once it is
    const claim = `riskmap-brief:${date}:${forest.id}`;
    if (!(await deps.store.claimJob(claim, BRIEF_CLAIM_TTL_SECONDS))) continue;
    const text = briefText(forest, ranking, triggers.filter((t) => t.forestId === forest.id), deps.settings, date);
    let error = '';
    for (let attempt = 0; ; attempt++) {
      try {
        await deps.send.brief(text, spotsCsv(ranking.spots), csvName(forest, date));
        error = '';
        break;
      } catch (err) {
        error = (err as Error).message.slice(0, 200);
        if (attempt >= RETRY_DELAYS_MS.length) break;
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    const result: BriefResult = { date, forestId: forest.id, state: error ? 'failed' : 'sent', at: (deps.now?.() ?? new Date()).toISOString(), spots: ranking.spots.length, ...(error ? { error } : {}) };
    await deps.store.setRiskBlob(briefKey(date, forest.id), JSON.stringify(result), BRIEF_RESULT_TTL_SECONDS).catch(() => {});
    if (error) {
      await deps.store.releaseJob(claim).catch(() => {});
      out.failed.push(forest.id);
      log.warn(`[RiskMap] Tonight's list for ${forest.name} not sent (${error}); trying again at the next check. It is on the dashboard and phones`);
    } else {
      out.sent.push(forest.id);
      log.log(`[RiskMap] Tonight's list for ${forest.name} sent to the VanRakshak group (${ranking.spots.length} spots)`);
    }
  }
  return out;
}
