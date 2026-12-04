import type { AlertEvent, ScanMetric, ScanSummary } from '../store';
import { isModelAlert } from './accuracy';

// ---------------------------------------------------------------------------
// Aggregations behind the dashboard charts and the System page. Pure
// functions over what Redis already holds — nothing here is hard-coded.
// ---------------------------------------------------------------------------

const HOUR = 3600e3, DAY = 24 * HOUR;

const quantile = (sorted: number[], q: number) => {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo));
};

export interface MetricsSummary {
  scans24h: number;
  failures24h: number;
  failureRate: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  /** Mean ms per pipeline stage over recent successful scans. */
  stageMs: { stage: string; ms: number }[];
  /** Scans per hour, last 24 h (oldest first). */
  throughput: { hour: string; done: number; failed: number }[];
  /** Duration of the most recent scans (oldest first) — sparkline. */
  recentDurations: { at: string; ms: number; status: string }[];
}

export function summarizeMetrics(metrics: ScanMetric[], now: Date): MetricsSummary {
  const t = now.getTime();
  const day = metrics.filter((m) => t - Date.parse(m.at) <= DAY);
  const done = metrics.filter((m) => m.status === 'done');
  const durations = done.slice(0, 200).map((m) => m.ms).sort((a, b) => a - b);

  const stageTotals = new Map<string, { sum: number; n: number }>();
  for (const m of done.slice(0, 100)) {
    for (const [k, v] of Object.entries(m.timings ?? {})) {
      if (k === 'total') continue;
      const s = stageTotals.get(k) ?? { sum: 0, n: 0 };
      s.sum += v; s.n++;
      stageTotals.set(k, s);
    }
  }

  const hours: MetricsSummary['throughput'] = [];
  const startHour = Math.floor(t / HOUR) * HOUR - 23 * HOUR;
  for (let h = 0; h < 24; h++) hours.push({ hour: new Date(startHour + h * HOUR).toISOString(), done: 0, failed: 0 });
  for (const m of day) {
    const idx = Math.floor((Date.parse(m.at) - startHour) / HOUR);
    if (idx >= 0 && idx < 24) hours[idx][m.status === 'done' ? 'done' : 'failed']++;
  }

  const failures = day.filter((m) => m.status === 'failed').length;
  return {
    scans24h: day.length,
    failures24h: failures,
    failureRate: day.length ? failures / day.length : null,
    p50Ms: quantile(durations, 0.5),
    p95Ms: quantile(durations, 0.95),
    stageMs: [...stageTotals.entries()].map(([stage, s]) => ({ stage, ms: Math.round(s.sum / s.n) })),
    throughput: hours,
    recentDurations: metrics.slice(0, 40).reverse().map((m) => ({ at: m.at, ms: m.ms, status: m.status })),
  };
}

export interface DashboardSeries {
  days: {
    date: string;
    /** Sum over watched areas of the latest known new loss as of that day (ha). */
    trackedLossHa: number;
    co2Tonnes: number;
    scans: number;
    alerts: Record<'critical' | 'high' | 'medium' | 'low', number>;
    /** Mean confidence of that day's scans. */
    confidence: number | null;
  }[];
}

const dayKey = (iso: string) => iso.slice(0, 10);

/** Day-by-day series over the last `days` days, built from scan summaries and alerts. */
export function dashboardSeries(summaries: Map<string, ScanSummary[]>, alerts: AlertEvent[], now: Date, days = 60): DashboardSeries {
  const end = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const keys: string[] = [];
  for (let d = days - 1; d >= 0; d--) keys.push(new Date(end - d * DAY).toISOString().slice(0, 10));

  // Per AOI: summaries oldest first, walked forward to know "latest as of day"
  const perAoi = [...summaries.values()].map((list) => [...list].sort((a, b) => a.at.localeCompare(b.at)));
  const cursor = perAoi.map(() => -1);
  const out: DashboardSeries['days'] = [];

  for (const key of keys) {
    const endOfDay = `${key}T23:59:59.999Z`;
    let loss = 0, co2 = 0, scans = 0;
    const conf: number[] = [];
    perAoi.forEach((list, i) => {
      while (cursor[i] + 1 < list.length && list[cursor[i] + 1].at <= endOfDay) {
        cursor[i]++;
        const s = list[cursor[i]];
        if (dayKey(s.at) === key) {
          scans++;
          if (s.confidence != null) conf.push(s.confidence);
        }
      }
      const latest = cursor[i] >= 0 ? list[cursor[i]] : null;
      if (latest) { loss += latest.lostSqKm * 100; co2 += latest.co2Tonnes; }
    });
    out.push({
      date: key, trackedLossHa: Math.round(loss * 100) / 100, co2Tonnes: Math.round(co2), scans,
      alerts: { critical: 0, high: 0, medium: 0, low: 0 },
      confidence: conf.length ? Math.round(conf.reduce((a, b) => a + b, 0) / conf.length) : null,
    });
  }

  const index = new Map(out.map((d, i) => [d.date, i]));
  for (const a of alerts) {
    if (!isModelAlert(a)) continue;
    const i = index.get(dayKey(a.createdAt));
    if (i != null) out[i].alerts[a.severity]++;
  }
  return { days: out };
}
