import type { AreaRecord } from '../pipeline';
import { lostAreaSqKm, MIN_DRIVER_SQKM, RECENT_PRIORITY_SQKM } from '../analysis/drivers';
import { RADAR_MIN_SQKM } from '../analysis/radar_change';
import type { AlertEvent, AlertParams, AlertType, ScanSummary, Store, WatchEntry } from '../store';

// ---------------------------------------------------------------------------
// Decides which alert events a finished scan raises, given what Redis knew
// before it. Pure, so the thresholds are unit-tested directly.
// ---------------------------------------------------------------------------

/** Lost area must grow by more than this fraction over the stored value (CLAUDE.md: >5%). */
export const ALERT_GROWTH_PCT = Number(process.env.ALERT_GROWTH_PCT) || 5;
/** A loss seen by a single instrument with a score below this raises no trend/growth alert. */
export const MIN_ALERT_CONFIDENCE = Number(process.env.MIN_ALERT_CONFIDENCE) || 40;

/** Loss-trend alerts need either ≥ 2 independent signals or a decent single-signal score. */
export function trustworthyLoss(r: AreaRecord): boolean {
  const c = r.confidence;
  if (!c) return true; // scans from before the confidence score existed
  return c.confirmation === 'confirmed' || (c.confirmation === 'suspected' && c.score >= MIN_ALERT_CONFIDENCE);
}

export interface PreviousState {
  /** Lost area stored at user:<id>:area:<aoi>:sq_km before this scan. */
  latestArea: number | null;
  /** The previous scan's summary, if any. */
  lastSummary: ScanSummary | null;
}

const summaryOf = (r: AreaRecord, at: string): ScanSummary => ({
  at,
  sceneDate: r.frames?.[0]?.date ?? null,
  areas: r.areas ?? [],
  lostSqKm: r.lostSqKm ?? lostAreaSqKm(r.landChange ?? null, r.yoloGrowthSqKm ?? null),
  trend: r.trend,
  priority: r.priority,
  drivers: (r.drivers ?? []).map((d) => d.type),
  co2Tonnes: r.carbon?.co2Tonnes ?? 0,
  fireCount: r.fires?.hotspots.length ?? 0,
  recentLostSqKm: r.recent ? r.recent.lostSqKm : null,
  radarLossSqKm: r.radar ? r.radar.lossSqKm : null,
  legal: r.legal?.verdict ?? null,
  confidence: r.confidence?.score ?? null,
  confirmation: r.confidence?.confirmation ?? null,
});

export { summaryOf };

export function evaluateScan(
  record: AreaRecord,
  prev: PreviousState,
  opts: { growthPct?: number; now?: Date; newId?: () => string } = {}
): AlertEvent[] {
  if (record.status !== 'done' || !record.coords) return [];
  const growthPct = opts.growthPct ?? ALERT_GROWTH_PCT;
  const createdAt = (opts.now ?? new Date()).toISOString();
  const newId = opts.newId ?? (() => `alt_${Math.random().toString(36).slice(2, 11)}`);
  const sceneDate = record.frames?.[0]?.date ?? record.updatedAt.slice(0, 10);
  const name = record.name ?? record.aoi_id;
  const severity = record.priority ?? 'medium';
  const where = record.isro?.state ? `${name}, ${record.isro.state}` : name;
  const lost = record.lostSqKm ?? lostAreaSqKm(record.landChange ?? null, record.yoloGrowthSqKm ?? null);
  const corroborated = record.yoloCorroborated ?? true;
  const events: AlertEvent[] = [];

  const toHa = (sqKm: number) => Math.round(sqKm * 1000) / 10; // km² → ha, 1 decimal
  const conf = record.confidence;
  const confText = conf && conf.subject === 'loss'
    ? ` Confidence ${conf.score}/100 (${conf.confirmation}: ${conf.signals.join(', ')}).` : '';
  const push = (type: AlertType, title: string, message: string, evidenceDate = sceneDate, sev = severity, params: AlertParams = {}) =>
    events.push({
      id: newId(), aoi_id: record.aoi_id, type, severity: sev, title, message: `${message}${confText}`,
      coords: record.coords!, name, createdAt,
      dedupKey: `${record.aoi_id}:${type}:${evidenceDate}`,
      params: {
        where, ...params, ...(conf ? { confidence: conf.score, confirmation: conf.confirmation } : {}),
        ...(record.autopilot ? { autopilot: [record.autopilot.district, record.autopilot.state].filter(Boolean).join(', ') } : {}),
      },
      ...(record.simulation ? { simulation: true } : {}),
    });
  const trusted = trustworthyLoss(record);

  if (record.trend === 'active_deforestation' && corroborated && trusted) {
    const [t0, t30, t60] = (record.areas ?? []) as number[];
    push('active_deforestation', `Active deforestation — ${where}`,
      `Cleared area grew in every window: ${t60.toFixed(3)} → ${t30.toFixed(3)} → ${t0.toFixed(3)} km².`,
      sceneDate, severity, { haT60: toHa(t60), haT30: toHa(t30), haT0: toHa(t0) });
  }

  if (trusted && prev.latestArea != null && prev.latestArea > 0 && lost > prev.latestArea * (1 + growthPct / 100)) {
    const pct = ((lost - prev.latestArea) / prev.latestArea) * 100;
    push('growth', `Clearing grew ${pct.toFixed(0)}% — ${where}`,
      `Lost area rose from ${(prev.latestArea * 100).toFixed(1)} ha to ${(lost * 100).toFixed(1)} ha since the last scan (threshold ${growthPct}%).`,
      sceneDate, severity, { pct: Math.round(pct), fromHa: toHa(prev.latestArea), toHa: toHa(lost) });
  }

  // A one-off detection is often haze or model noise. Alert only when the
  // previous scan saw clearing here too.
  const prevSawClearing = !!prev.lastSummary && (prev.lastSummary.trend === 'new_clearing' || (prev.lastSummary.areas[0] ?? 0) >= MIN_DRIVER_SQKM);
  if (record.trend === 'new_clearing' && prevSawClearing && corroborated && trusted) {
    push('new_clearing_confirmed', `New clearing confirmed — ${where}`,
      `Clearing seen on two consecutive scans (${prev.lastSummary!.sceneDate ?? 'previous'} and ${sceneDate}).`,
      sceneDate, severity, { prevDate: prev.lastSummary!.sceneDate ?? null, date: sceneDate });
  }

  for (const d of record.drivers ?? []) {
    if ((d.type === 'mining' || d.type === 'industrial') && d.confidence === 'high') {
      push(d.type, `${d.label} — ${where}`, d.evidence.join('; '), sceneDate, severity, { ha: toHa(d.area_sqkm) });
    }
  }

  const fires = record.fires?.hotspots ?? [];
  if (fires.length) {
    const latest = fires.reduce((a, b) => (`${b.date}${b.time}` > `${a.date}${a.time}` ? b : a));
    push('fire', `Fire detected near ${where}`,
      `${fires.length} NASA FIRMS hotspot(s) within ${record.fires!.radiusKm} km; nearest ${fires[0].distanceKm.toFixed(1)} km away (latest ${latest.date} ${latest.time} UTC).`,
      latest.date, severity === 'low' ? 'high' : severity,
      { count: fires.length, radiusKm: record.fires!.radiusKm, nearestKm: Math.round(fires[0].distanceKm * 10) / 10 });
  }

  // Fresh clearing between the two newest clear passes: the earliest warning we have
  const recent = record.recent;
  if (recent?.reliable && recent.lostSqKm >= RECENT_PRIORITY_SQKM) {
    push('recent_clearing', `Fresh clearing in the last ${recent.gapDays} days — ${where}`,
      `${(recent.lostSqKm * 100).toFixed(1)} ha of canopy lost between the Sentinel-2 passes of ${recent.previous.date} and ${recent.latest.date}. Activity may be ongoing.`,
      recent.latest.date ?? sceneDate, severity === 'low' || severity === 'medium' ? 'high' : severity,
      { days: recent.gapDays, ha: toHa(recent.lostSqKm) });
  }

  // Radar alerts on its own only when clouds blind the optical check. When
  // optical sees the clearing, its own alert (mining, growth…) already covers
  // it and radar is corroboration in the reasons — one clearing, one alert.
  const radar = record.radar;
  const opticalSees = !!record.landChange || !!recent?.reliable;
  if (radar && radar.lossSqKm >= RADAR_MIN_SQKM && !opticalSees) {
    push('radar_loss', `Radar shows canopy loss — ${where}`,
      `Sentinel-1 radar (${radar.latestDate}) shows ${(radar.lossSqKm * 100).toFixed(1)} ha where backscatter fell ≥ 3 dB vs ${radar.referenceDates.join(', ')}; clouds blocked optical imagery.`,
      radar.latestDate, severity, { ha: toHa(radar.lossSqKm) });
  }

  if (record.legal?.verdict === 'likely_illegal') {
    push('likely_illegal', `Likely illegal clearing — ${where}`,
      [record.legal.headline, ...record.legal.reasons].join('. '), sceneDate,
      severity === 'critical' ? 'critical' : 'high', { ha: toHa(lost) });
  }

  const strict = (record.protectedAreas ?? []).filter((p) => p.strict);
  if (record.priority === 'critical' && strict.length) {
    const pa = strict.map((p) => p.name).join(', ');
    push('protected_area', `Forest loss inside protected area — ${pa}`,
      (record.priorityReasons ?? []).join('; '), sceneDate, 'critical', { pa });
  }

  return events;
}

export interface EventPublisher { publish(event: AlertEvent): Promise<void>; }

/**
 * Runs after every finished scan: compares against the stored baseline,
 * records the new baseline + history, updates the watch entry and publishes
 * alert events (to Kafka in production).
 */
/** Which alert of a scan carries the message: most severe first, then the most telling kind. */
const NOTIFY_ORDER: AlertType[] = ['likely_illegal', 'protected_area', 'mining', 'fire', 'industrial', 'active_deforestation',
  'new_clearing_confirmed', 'recent_clearing', 'growth', 'radar_loss', 'field_check'];
const SEVERITY_RANK: Record<string, number> = { critical: 3, high: 2, medium: 1, low: 0 };

/**
 * One clearing used to send 3 messages (and 3 calls): likely illegal, protected
 * area, fresh clearing. Now the scan's main alert goes out once, naming the
 * others ("Also flagged: …"); the others stay in the feed as their own records
 * (verdicts, accuracy) but are `quiet`. The main alert is first in the list.
 */
export function groupForNotification(events: AlertEvent[]): AlertEvent[] {
  if (events.length < 2) return events;
  const order = (t: AlertType) => { const i = NOTIFY_ORDER.indexOf(t); return i < 0 ? NOTIFY_ORDER.length : i; };
  const primary = [...events].sort((a, b) => (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) || order(a.type) - order(b.type))[0];
  const rest = events.filter((e) => e !== primary);
  return [
    { ...primary, also: rest.map(({ id, type, title, message, params }) => ({ id, type, title, message, ...(params ? { params } : {}) })) },
    ...rest.map((e) => ({ ...e, quiet: true, groupedWith: primary.id })),
  ];
}

export async function onScanComplete(
  record: AreaRecord,
  deps: { store: Store; publisher: EventPublisher; now?: () => Date; growthPct?: number }
): Promise<AlertEvent[]> {
  const now = deps.now?.() ?? new Date();
  if (record.status === 'failed') {
    const watch = await deps.store.getWatch(record.aoi_id);
    if (watch) {
      await deps.store.saveWatch({
        ...watch, lastStatus: 'failed', lastAttemptAt: now.toISOString(),
        failures: (watch.failures ?? 0) + 1, lastError: (record.error ?? 'failed').slice(0, 300),
      });
    }
    return [];
  }
  if (record.status !== 'done') return [];
  const userId = record.userId ?? 'user_default';
  const [latestArea, summaries, watch] = await Promise.all([
    deps.store.getLatestArea(userId, record.aoi_id),
    deps.store.getScanSummaries(record.aoi_id, 1),
    deps.store.getWatch(record.aoi_id),
  ]);

  const events = groupForNotification(evaluateScan(record, { latestArea, lastSummary: summaries[0] ?? null }, { now, growthPct: deps.growthPct }));
  const summary = summaryOf(record, now.toISOString());

  await deps.store.setLatestArea(userId, record.aoi_id, summary.lostSqKm);
  await deps.store.pushScanSummary(record.aoi_id, summary);
  if (watch) {
    const updated: WatchEntry = {
      ...watch,
      state: record.isro?.state ?? watch.state ?? null,
      lastScanAt: now.toISOString(),
      lastAttemptAt: now.toISOString(),
      lastStatus: record.status,
      failures: 0,
      lastError: undefined,
      lastPriority: record.priority,
      lastTrend: record.trend,
      lastLostSqKm: summary.lostSqKm,
      lastDrivers: summary.drivers,
      lastCo2Tonnes: summary.co2Tonnes,
      lastConfidence: record.confidence?.score,
      lastConfirmation: record.confidence?.confirmation,
      protected: (record.protectedAreas ?? []).some((p) => p.strict),
      lastLegal: record.legal?.verdict ?? null,
    };
    await deps.store.saveWatch(updated);
  }

  for (const e of events) {
    try { await deps.publisher.publish(e); } catch (err) { console.error(`[Alerts] Could not publish ${e.type}:`, err); }
  }
  return events;
}
