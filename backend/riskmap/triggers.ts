import { createHash } from 'crypto';
import axios from 'axios';
import type { Store } from '../store';
import type { FireHotspot } from '../sources/firms';
import { RADAR_THRESHOLDS, boxcar } from '../analysis/radar_change';
import { fetchBackscatter, searchS1Scenes, type Backscatter, type S1Scene } from '../data_fetcher/sentinel1_fetcher';
import type { HttpClient } from '../data_fetcher/sentinel_fetcher';
import { components8 } from './grid';
import { NOT_SCORED, RISK_RULES } from './rules';
import { cellCentre } from './plan';
import { CELL_HA, nearestTopCell, rankAndStore, type LoadedPart } from './rank';
import { deliverTriggerNotice } from './deliver';
import type { RiskSender } from './telegram';
import {
  coordText, localClock, localDay, mapLink, metresBetween, zoneName,
  type Box, type LatLng, type RiskForest, type RiskPartPlan, type RiskPartState, type RiskTrigger, type TriggerKind,
} from './model';

// ---------------------------------------------------------------------------
// Real-time triggers (blueprint step 2), only near a forest's top-1 % cells:
//   · night heat: a NASA FIRMS VIIRS detection at night, on its own (no other
//     fire pixels around it), within 500 m of a top cell: possibly a campfire
//   · radar change: Sentinel-1 VH backscatter dropped ≥ 3 dB since the
//     previous pass of the same orbit, within 100 m of a top cell: possibly
//     brush cleared for a camp
// Candidates travel on Kafka (risk-triggers); the consumer claims each one in
// Redis (dedup), saves it (officers only) and posts it to the VanRakshak
// group. Triggers never become public alerts.
// ---------------------------------------------------------------------------

export const FIRE_NEAR_TOP_M = 500;
export const FIRE_ISOLATION_M = 2000;
/** Detections this close are the same fire (two satellites, or two pixels of one fire). */
export const SAME_SPOT_M = 750;
export const FIRE_ISOLATION_HOURS = 6;
export const SAME_FIRE_HOURS = 3;
export const FIRE_RECENT_HOURS = 36;
export const RADAR_NEAR_TOP_M = 100;
export const RADAR_MIN_CELLS = 2;
export const RADAR_MIN_GAP_DAYS = 5;
export const RADAR_LOOKBACK_DAYS = 30;
/** A change is only news when the newest pass is at most this old (an old pass once raised "new" alerts). */
export const RADAR_FRESH_DAYS = 12;
export const TRIGGER_CLAIM_SECONDS = 30 * 24 * 3600;

export type TriggerCandidate = Omit<RiskTrigger, 'id' | 'foundAt' | 'notice'>;

export const triggerId = (key: string) => `trg_${createHash('sha1').update(key).digest('hex').slice(0, 16)}`;

/** FIRMS date + HHMM (UTC) → ISO; null when malformed. */
export function firmsTime(h: Pick<FireHotspot, 'date' | 'time'>): string | null {
  const t = String(h.time ?? '').padStart(4, '0');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h.date ?? '') || !/^\d{4}$/.test(t)) return null;
  const ms = Date.parse(`${h.date}T${t.slice(0, 2)}:${t.slice(2)}:00Z`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

const SATELLITES: Record<string, string> = { N: 'Suomi NPP', N20: 'NOAA-20', '1': 'NOAA-20', N21: 'NOAA-21', '2': 'NOAA-21' };
export const satelliteName = (s?: string) => (s ? SATELLITES[s] ?? s : 'VIIRS');
const CONFIDENCE_RANK: Record<string, number> = { l: 1, low: 1, n: 2, nominal: 2, h: 3, high: 3 };

/** Night detections on their own, near a top-1 % cell, one candidate per fire (several satellites can see the same one). */
export function nightFireCandidates(
  forest: Pick<RiskForest, 'id' | 'name'>, parts: LoadedPart[], masks: Map<string, Uint8Array>, detections: FireHotspot[], now: Date,
): TriggerCandidate[] {
  const dets = detections
    .map((h) => ({ h, t: Date.parse(firmsTime(h) ?? '') }))
    .filter((d) => Number.isFinite(d.t) && now.getTime() - d.t <= FIRE_RECENT_HOURS * 3600e3 && d.t <= now.getTime() + 3600e3);
  const at = (d: { h: FireHotspot }) => ({ lat: d.h.lat, lng: d.h.lng });
  const hits: { d: (typeof dets)[number]; near: NonNullable<ReturnType<typeof nearestTopCell>> }[] = [];
  for (const d of dets) {
    if ((d.h.daynight ?? '').toUpperCase() !== 'N') continue;
    // Other fire pixels around it at about the same time = a spreading fire, not a camp
    const crowded = dets.some((e) => e !== d && Math.abs(e.t - d.t) <= FIRE_ISOLATION_HOURS * 3600e3
      && metresBetween(at(d), at(e)) > SAME_SPOT_M && metresBetween(at(d), at(e)) <= FIRE_ISOLATION_M);
    if (crowded) continue;
    const near = nearestTopCell(parts, masks, at(d), FIRE_NEAR_TOP_M);
    if (near) hits.push({ d, near });
  }
  hits.sort((a, b) => a.d.t - b.d.t);
  const events: (typeof hits)[] = [];
  for (const h of hits) {
    const ev = events.find((e) => metresBetween(at(e[0].d), at(h.d)) <= SAME_SPOT_M && h.d.t - e[e.length - 1].d.t <= SAME_FIRE_HOURS * 3600e3);
    if (ev) ev.push(h); else events.push([h]);
  }
  return events.map((ev) => {
    const first = ev[0].d;
    const nearest = ev.map((x) => x.near).reduce((a, b) => (b.distanceM < a.distanceM ? b : a));
    const conf = ev.map((x) => x.d.h.confidence).reduce((a, b) => ((CONFIDENCE_RANK[b?.toLowerCase()] ?? 0) > (CONFIDENCE_RANK[a?.toLowerCase()] ?? 0) ? b : a), '');
    const frps = ev.map((x) => x.d.h.frp).filter((v): v is number => v !== null && Number.isFinite(v));
    const atIso = new Date(first.t).toISOString();
    return {
      key: `fire:${forest.id}:${first.h.lat.toFixed(3)},${first.h.lng.toFixed(3)}:${atIso}`,
      kind: 'night_fire' as TriggerKind,
      forestId: forest.id, forestName: forest.name,
      coords: { lat: first.h.lat, lng: first.h.lng },
      at: atIso,
      nearest,
      fire: {
        satellites: [...new Set(ev.map((x) => satelliteName(x.d.h.satellite)))],
        detections: ev.length, confidence: conf, frpMw: frps.length ? Math.max(...frps) : null,
      },
    };
  });
}

export interface RadarSource {
  scenes(centre: LatLng, start: Date, end: Date): Promise<S1Scene[]>;
  backscatter(sceneId: string, bbox: Box, size: { width: number; height: number }): Promise<Backscatter>;
}

export function liveRadar(http: HttpClient = axios): RadarSource {
  return {
    scenes: (c, start, end) => searchS1Scenes(c, start, end, http),
    backscatter: (id, bbox, size) => fetchBackscatter(id, bbox, size, http),
  };
}

const day = (iso: string) => iso.slice(0, 10);

/** The newest pass and the one before it from the SAME orbit (same look angle), at least 5 days apart. */
export function pickPassPair(scenes: S1Scene[], minGapDays = RADAR_MIN_GAP_DAYS): { latest: S1Scene; previous: S1Scene } | null {
  const sorted = [...scenes].filter((s) => Number.isFinite(Date.parse(s.datetime))).sort((a, b) => Date.parse(b.datetime) - Date.parse(a.datetime));
  const latest = sorted[0];
  if (!latest) return null;
  const previous = sorted.find((s) => s.relativeOrbit === latest.relativeOrbit && s.orbitState === latest.orbitState
    && day(s.datetime) !== day(latest.datetime) && Date.parse(latest.datetime) - Date.parse(s.datetime) >= minGapDays * 86400e3);
  return previous ? { latest, previous } : null;
}

/** Groups of cells where VH fell ≥ 3 dB on canopy-like ground (scored cells only), after 3×3 smoothing. */
export function radarDropClusters(latest: Backscatter, previous: Backscatter, score: Uint8Array, w: number, h: number):
  { cells: number; centre: number; dropDb: number }[] {
  const n = w * h;
  if (latest.vh.length !== n || previous.vh.length !== n) throw new Error('Radar crops have the wrong size');
  const ls = boxcar(latest.vh, latest.valid, w, h), ps = boxcar(previous.vh, previous.valid, w, h);
  const changed = new Uint8Array(n), drop = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (!latest.valid[i] || !previous.valid[i] || score[i] === NOT_SCORED || ls[i] <= 0 || ps[i] <= 0) continue;
    const before = 10 * Math.log10(ps[i]), after = 10 * Math.log10(ls[i]);
    if (before >= RADAR_THRESHOLDS.canopyVhDb && before - after >= RADAR_THRESHOLDS.dropDb) { changed[i] = 1; drop[i] = before - after; }
  }
  const { labels, count } = components8(changed, w, h);
  const out = Array.from({ length: count + 1 }, () => ({ cells: 0, centre: -1, best: -Infinity, sum: 0 }));
  for (let i = 0; i < n; i++) {
    const l = labels[i];
    if (!l) continue;
    const c = out[l];
    c.cells++; c.sum += drop[i];
    if (drop[i] > c.best) { c.best = drop[i]; c.centre = i; }
  }
  return out.slice(1).filter((c) => c.cells >= RADAR_MIN_CELLS).map((c) => ({ cells: c.cells, centre: c.centre, dropDb: Number((c.sum / c.cells).toFixed(1)) }));
}

/** Compares the part's newest radar pass with the previous one; publishes candidates near top cells. Returns the part's radar note. */
export async function radarCheck(forest: RiskForest, plan: RiskPartPlan, state: RiskPartState, deps: {
  store: Store; radar: RadarSource; publishTrigger: (c: TriggerCandidate) => Promise<void>; topShare: number; now?: () => Date; log?: Pick<Console, 'log' | 'warn'>;
}): Promise<NonNullable<RiskPartState['radar']>> {
  const now = deps.now?.() ?? new Date();
  const checkedAt = now.toISOString();
  try {
    const centre = { lat: (plan.bbox.minLat + plan.bbox.maxLat) / 2, lng: (plan.bbox.minLng + plan.bbox.maxLng) / 2 };
    const pair = pickPassPair(await deps.radar.scenes(centre, new Date(now.getTime() - RADAR_LOOKBACK_DAYS * 86400e3), now));
    if (!pair) return { checkedAt, error: 'No two Sentinel-1 passes from the same orbit in the last 30 days' };
    if (state.radar?.latestScene === pair.latest.id) return { ...state.radar, checkedAt };
    const ageDays = (now.getTime() - Date.parse(pair.latest.datetime)) / 86400e3;
    if (ageDays > RADAR_FRESH_DAYS) {
      return {
        checkedAt, latestScene: pair.latest.id, latestDate: day(pair.latest.datetime), referenceDate: day(pair.previous.datetime), changes: 0,
        error: `Newest Sentinel-1 pass is ${Math.round(ageDays)} days old: too old to call a change new`,
      };
    }
    const size = { width: plan.width, height: plan.height };
    const [latest, previous] = await Promise.all([deps.radar.backscatter(pair.latest.id, plan.bbox, size), deps.radar.backscatter(pair.previous.id, plan.bbox, size)]);
    const ranked = await rankAndStore(deps.store, forest.id, { topShare: deps.topShare, now });
    const part = ranked?.parts.find((p) => p.plan.id === plan.id);
    if (!ranked || !part) return { checkedAt, error: 'This part has no map yet' };
    const clusters = radarDropClusters(latest, previous, part.grid.score, plan.width, plan.height);
    let changes = 0;
    for (const c of clusters) {
      const where = cellCentre(plan, c.centre);
      const nearest = nearestTopCell(ranked.parts, ranked.masks, where, RADAR_NEAR_TOP_M);
      if (!nearest) continue;
      changes++;
      await deps.publishTrigger({
        key: `radar:${plan.id}:${pair.latest.id}:${c.centre}`,
        kind: 'radar_drop', forestId: forest.id, forestName: forest.name, partId: plan.id,
        coords: { lat: Number(where.lat.toFixed(6)), lng: Number(where.lng.toFixed(6)) },
        at: new Date(Date.parse(pair.latest.datetime)).toISOString(),
        nearest,
        radar: {
          dropDb: c.dropDb, cells: c.cells, areaHa: Number((c.cells * CELL_HA).toFixed(2)),
          latestDate: day(pair.latest.datetime), referenceDate: day(pair.previous.datetime),
          orbit: `${pair.latest.relativeOrbit ?? '?'} ${pair.latest.orbitState ?? ''}`.trim(),
        },
      });
    }
    return { checkedAt, latestScene: pair.latest.id, latestDate: day(pair.latest.datetime), referenceDate: day(pair.previous.datetime), changes };
  } catch (err) {
    (deps.log ?? console).warn(`[RiskMap] Radar check of ${plan.id} failed: ${(err as Error).message}`);
    return { ...(state.radar ?? {}), checkedAt, error: (err as Error).message.slice(0, 200) };
  }
}

const distance = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

/** The Telegram message for a trigger (plain text). */
export function triggerText(t: TriggerCandidate, tzOffsetMin: number): string {
  const when = `${localClock(t.at, tzOffsetMin)} ${zoneName(tzOffsetMin)}, ${localDay(t.at, tzOffsetMin)}`;
  const near = `Nearest top-1% spot: ${distance(t.nearest.distanceM)} away (${t.nearest.points} points).`;
  if (t.kind === 'night_fire' && t.fire) {
    return [
      `🔥 NIGHT HEAT near a high-risk spot · ${t.forestName}`,
      `Seen at ${when} by ${t.fire.satellites.join(' + ')} (NASA FIRMS posts it about 3 h after the pass).`,
      `Where: ${coordText(t.coords)} (a VIIRS pixel is about 375 m across)`,
      `Map: ${mapLink(t.coords)}`,
      near,
      'A lone heat signature at night inside a predicted high-risk zone can be a campfire. Small campfires are often too small for the satellite to see at all.',
    ].join('\n');
  }
  const r = t.radar!;
  return [
    `📡 RADAR CHANGE near a high-risk spot · ${t.forestName}`,
    `Sentinel-1 radar fell ${r.dropDb} dB over ${r.areaHa} ha between ${r.referenceDate} and ${r.latestDate} (same orbit).`,
    `Where: ${coordText(t.coords)}`,
    `Map: ${mapLink(t.coords)}`,
    near,
    'A sudden drop can mean brush cleared for a camp. It is only a possible sign: rain and wet soil change radar too.',
  ].join('\n');
}

const isCandidate = (c: any): c is TriggerCandidate =>
  !!c && typeof c.key === 'string' && (c.kind === 'night_fire' || c.kind === 'radar_drop') && typeof c.forestId === 'string'
  && Number.isFinite(c?.coords?.lat) && Number.isFinite(c?.coords?.lng) && typeof c.at === 'string' && !!c.nearest;

/**
 * The trigger consumer (Kafka risk-triggers): Redis dedup, save, re-rank the
 * forest (a trigger breaks ties), then the VanRakshak group. Never throws.
 */
export async function handleRiskTrigger(c: unknown, deps: {
  store: Store; send: Pick<RiskSender, 'message'> | null; tzOffsetMin: number; topShare: number;
  now?: () => Date; sleep?: (ms: number) => Promise<void>; log?: Pick<Console, 'log' | 'warn'>;
}): Promise<'saved' | 'duplicate' | 'invalid' | 'failed'> {
  const log = deps.log ?? console;
  const now = deps.now ?? (() => new Date());
  try {
    if (!isCandidate(c)) return 'invalid';
    if (!(await deps.store.claimJob(`riskmap-trigger:${c.key}`, TRIGGER_CLAIM_SECONDS))) return 'duplicate';
    const id = triggerId(c.key);
    if (await deps.store.getRiskTrigger(id)) return 'duplicate';
    const t0 = now().toISOString();
    const text = triggerText(c, deps.tzOffsetMin);
    const trigger: RiskTrigger = {
      ...c, id, foundAt: t0,
      notice: deps.send ? { state: 'sending', at: t0, attempts: 0, text } : { state: 'off', at: t0, attempts: 0 },
    };
    await deps.store.saveRiskTrigger(trigger);
    log.log(`[RiskMap] ${c.kind === 'night_fire' ? 'Night heat' : 'Radar change'} near a top spot in ${c.forestName} (${coordText(c.coords)})`);
    await rankAndStore(deps.store, c.forestId, { topShare: deps.topShare, now: now() }).catch(() => null);
    if (deps.send) await deliverTriggerNotice({ store: deps.store, send: deps.send, triggerId: id, text, now, sleep: deps.sleep, log });
    return 'saved';
  } catch (err) {
    log.warn(`[RiskMap] Trigger not handled: ${(err as Error).message}`);
    return 'failed';
  }
}

export { RISK_RULES };
