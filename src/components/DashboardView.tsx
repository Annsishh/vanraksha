import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, Bell, BarChart3, Gauge, Map as MapIcon, Megaphone, Radio, ShieldCheck, Smartphone, Target, TreePine, TrendingUp, Wind,
} from 'lucide-react';
import { api, type AlertEvent, type CitizenReport, type DashboardSummary, type DashboardSeries, type AccuracySummary } from '../lib/api';
import { DRIVER_META, PRIORITY_META, fmtHa, fmtTonnes, timeAgo } from '../lib/format';
import type { DriverType } from '../../backend/analysis/drivers';
import { useLiveConnected, useLiveData, useLiveEvent, type LiveEvent } from '../lib/live';
import { MapView, type MapPoint } from './MapView';
import { AutopilotRuns } from '../autopilot/AutopilotRuns';
import { Card, CountUp, Empty, LiveBadge, PriorityBadge, Skeleton, Stat } from './ui';
import { BarList, PartsBar, StackedBars, TrendArea } from './charts';
import { TestAlert } from './TestAlert';
import { FieldDispatch } from './FieldDispatch';
import { AssistantChat } from './AssistantChat';
import { RejectionTag, VerifyActions } from './Verify';

const PRIORITIES = ['critical', 'high', 'medium', 'low', 'pending'] as const;
const SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
const RANGES = [30, 60, 90] as const;

interface Bundle { dash: DashboardSummary; alerts: AlertEvent[]; reports: CitizenReport[]; series: DashboardSeries; accuracy: AccuracySummary; }

export function DashboardView({ onOpen, onOpenAutopilot }: { onOpen: (aoiId: string) => void; onOpenAutopilot?: (runId: string) => void }) {
  const [days, setDays] = useState<(typeof RANGES)[number]>(60);
  const connected = useLiveConnected();
  const { data, error, updatedAt, reload } = useLiveData<Bundle>(
    async () => {
      const [dash, alerts, reports, series, accuracy] = await Promise.all([
        api.dashboard(), api.alerts(), api.reports(), api.series(days), api.accuracy(),
      ]);
      return { dash, alerts, reports, series, accuracy };
    },
    ['scan', 'alert', 'delivery', 'watch', 'report', 'verification', 'ack', 'escalation', 'transfer_rejected'],
  );

  const first = useRef(true);
  useEffect(() => { if (first.current) { first.current = false; return; } reload(); }, [days]);

  if (error && !data) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <DashboardSkeleton />;
  const { dash, alerts, reports, series, accuracy } = data;
  const s = series.days;
  const spark = (f: (d: DashboardSeries['days'][number]) => number) => s.slice(-21).map(f);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Command centre</h1>
          <p className="text-sm text-white/50">Every number below is computed from the live watchlist, scans and field checks.</p>
        </div>
        <div className="flex items-center gap-3">
          <LiveBadge connected={connected} updatedAt={updatedAt} />
          <div className="flex rounded-lg border border-white/10 p-0.5" role="group" aria-label="Time range">
            {RANGES.map((r) => (
              <button key={r} onClick={() => setDays(r)}
                className={`px-2.5 py-1 text-xs rounded-md ${days === r ? 'bg-white/10 text-white' : 'text-white/55 hover:text-white'}`}>{r} d</button>
            ))}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Stat label="Areas watched" icon={<Target size={14} />} value={<CountUp value={dash.totals.watched} />}
          hint={`${dash.byState.filter((x) => x.state !== 'Unknown').length} state(s)`} spark={spark((d) => d.scans)} accent="#338ced" />
        <Stat label="At risk" icon={<Activity size={14} />} value={<CountUp value={(dash.byPriority.high ?? 0) + (dash.byPriority.critical ?? 0)} />}
          hint="High + critical" spark={spark((d) => d.alerts.high + d.alerts.critical)} accent="#f18a59" />
        <Stat label="Likely illegal" icon={<ShieldCheck size={14} />} value={<CountUp value={dash.totals.likelyIllegal ?? 0} />} hint="Restricted zone or beyond a lease" />
        <Stat label="New forest loss" icon={<TreePine size={14} />} value={<CountUp value={dash.totals.lostHa} format={(v) => fmtHa(v / 100)} />}
          hint="Latest scan of each area" spark={spark((d) => d.trackedLossHa)} accent="#d28e05" />
        <Stat label="CO₂ released" icon={<Wind size={14} />} value={<CountUp value={dash.totals.co2Tonnes} format={fmtTonnes} />}
          hint="Tile biomass where measured" spark={spark((d) => d.co2Tonnes)} accent="#e24d8b" />
        <Stat label="Field precision" icon={<Gauge size={14} />}
          value={accuracy.precision != null ? `${Math.round(accuracy.precision * 100)}%` : '—'}
          hint={accuracy.alerts.verified ? `${accuracy.alerts.verified} alert(s) checked on ground` : 'No field checks yet'} />
      </div>

      {onOpenAutopilot && <AutopilotRuns onOpen={onOpenAutopilot} />}

      <Card title="Field phones" icon={<Smartphone size={16} />}
        subtitle="Rangers open the phone app; send them a spot and their phones buzz within a second">
        <FieldDispatch />
      </Card>

      <div className="grid lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2" title="Tracked forest loss" icon={<TrendingUp size={16} />}
          subtitle="Sum of the latest new loss known for each watched area, day by day">
          {s.some((d) => d.trackedLossHa > 0)
            ? <TrendArea data={s} x="date" y="trackedLossHa" name="Tracked loss" color="#d28e05" format={(v) => `${v.toFixed(1)} ha`} height={240} />
            : <Empty icon={<TrendingUp size={28} />} title="No loss tracked in this range">Scans that find new clearing will build this curve.</Empty>}
        </Card>
        <div className="space-y-6">
          <Card title="Priority mix" icon={<BarChart3 size={16} />}>
            <PartsBar label="Areas by priority" parts={PRIORITIES.map((p) => ({ label: PRIORITY_META[p].label, value: dash.byPriority[p] ?? 0, color: PRIORITY_META[p].color }))} />
          </Card>
          <Card title="Causes found" icon={<BarChart3 size={16} />}>
            <BarList
              items={(Object.entries(dash.byDriver) as [DriverType, number][]).sort((a, b) => b[1] - a[1])
                .map(([d, n]) => ({ label: DRIVER_META[d].label, value: n, color: DRIVER_META[d].color }))}
              format={(v) => `${v} area${v === 1 ? '' : 's'}`}
              empty={<p className="text-sm text-white/55">No causes detected yet.</p>} />
          </Card>
        </div>
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <Card title="Alerts per day" icon={<Bell size={16} />} subtitle="By severity, test alerts excluded">
          {s.some((d) => SEVERITIES.some((k) => d.alerts[k]))
            ? <StackedBars data={s.map((d) => ({ date: d.date, ...d.alerts }))} x="date"
                series={SEVERITIES.map((k) => ({ key: k, label: PRIORITY_META[k].label, color: PRIORITY_META[k].color }))} />
            : <Empty icon={<Bell size={28} />} title="No alerts in this range" />}
        </Card>
        <Card title="Scan confidence" icon={<Gauge size={16} />} subtitle="Mean evidence score of the day's scans (0–100)">
          {s.some((d) => d.confidence != null)
            ? <TrendArea data={s.map((d) => ({ date: d.date, confidence: d.confidence }))} x="date" y="confidence" name="Mean confidence"
                color="#338ced" yDomain={[0, 100]} />
            : <Empty icon={<Gauge size={28} />} title="No scored scans in this range" />}
        </Card>
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2" title="Alert map" icon={<MapIcon size={16} />}
          action={<span className="text-[11px] text-white/40">Circle size = new loss · white dots = citizen reports</span>}>
          <AlertMap dash={dash} reports={reports} onOpen={onOpen} />
        </Card>
        <ActivityFeed onOpen={onOpen} seed={alerts.slice(0, 6).map((a) => ({ type: 'alert' as const, alert: a, at: a.createdAt }))} />
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <Card title="By state" icon={<MapIcon size={16} />} subtitle="New forest loss by state (ISRO Bhuvan state lookup)">
          {dash.byState.length ? (
            <div className="space-y-4">
              <BarList items={dash.byState.slice(0, 8).map((x) => ({ label: x.state, value: x.lostHa, color: '#d28e05', hint: `${x.watched} watched · ${x.atRisk} at risk · ${fmtTonnes(x.co2Tonnes)} CO₂` }))}
                format={(v) => fmtHa(v / 100)} />
              <table className="w-full text-xs">
                <thead><tr className="text-[10px] uppercase tracking-wider text-white/40 text-left">
                  <th className="py-1 font-medium">State</th><th className="font-medium text-right">Watched</th><th className="font-medium text-right">At risk</th><th className="font-medium text-right">CO₂</th>
                </tr></thead>
                <tbody className="divide-y divide-white/5">
                  {dash.byState.map((x) => (
                    <tr key={x.state}>
                      <td className="py-1.5">{x.state}</td>
                      <td className="text-right font-mono">{x.watched}</td>
                      <td className="text-right font-mono" style={{ color: x.atRisk ? PRIORITY_META.high.color : undefined }}>{x.atRisk}</td>
                      <td className="text-right font-mono">{fmtTonnes(x.co2Tonnes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <Empty title="No scanned areas yet" />}
        </Card>
        <Card title="Latest alerts" icon={<Bell size={16} />} subtitle="Verify each in the field — it feeds the measured accuracy">
          {alerts.length ? (
            <ul className="space-y-3 max-h-[28rem] overflow-y-auto pr-1">
              {alerts.slice(0, 25).map((a) => (
                <li key={a.id} className="border-l-2 pl-3 space-y-1" style={{ borderColor: PRIORITY_META[a.severity].color }}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button onClick={() => a.aoi_id && onOpen(a.aoi_id)} className="text-sm font-medium text-left hover:text-emerald-300">{a.title}</button>
                    <PriorityBadge priority={a.severity} small />
                    {a.test && <span className="chip">TEST</span>}
                    {a.type === 'field_check' && <span className="chip"><Smartphone size={10} /> Sent to field{a.dispatch?.by ? ` by ${a.dispatch.by}` : ''}</span>}
                    {a.params?.confirmation && <span className="chip">{String(a.params.confirmation)} · {a.params.confidence}/100</span>}
                  </div>
                  <p className="text-xs text-white/60">{a.message}</p>
                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <p className="text-[10px] text-white/40">
                      {timeAgo(a.createdAt)} · {a.deliveries ? (a.deliveries.map((d) => `${d.channel}: ${d.ok ? 'sent' : d.detail}`).join(' · ') || 'not delivered') : 'sending…'}
                    </p>
                    <div className="flex items-center gap-2 flex-wrap">
                      {a.transferRejection && <RejectionTag r={a.transferRejection} />}
                      {!a.test && <VerifyActions id={a.id} kind="alert" verification={a.verification} onDone={reload} compact />}
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : <Empty icon={<Megaphone size={24} />} title="No alerts yet">They fire on confirmed clearing, mining, industrial expansion, fires or loss in protected areas.</Empty>}
          <TestAlert />
        </Card>
      </div>
      <AssistantChat onOpenWatch={onOpen} />
    </div>
  );
}

function AlertMap({ dash, reports, onOpen }: { dash: DashboardSummary; reports: CitizenReport[]; onOpen: (id: string) => void }) {
  const maxHa = Math.max(...dash.points.map((p) => p.lostHa), 1);
  const points: MapPoint[] = [
    ...dash.points.map((p) => ({
      id: p.aoi_id, lat: p.coords.lat, lng: p.coords.lng,
      radius: 7 + 18 * Math.sqrt(p.lostHa / maxHa),
      color: PRIORITY_META[p.priority as keyof typeof PRIORITY_META]?.color ?? '#9c9c9c',
      label: `${p.name} · ${PRIORITY_META[p.priority as keyof typeof PRIORITY_META]?.label ?? p.priority} · ${p.lostHa.toFixed(1)} ha`,
      onClick: () => onOpen(p.aoi_id),
    })),
    ...reports.map((r) => ({
      id: r.id, lat: r.coords.lat, lng: r.coords.lng, radius: 5, color: '#efefef',
      label: `Citizen report · ${r.category}`,
      detail: (
        <div className="text-xs space-y-1 max-w-48">
          <b className="capitalize">{r.category}</b> · {new Date(r.createdAt).toLocaleDateString()}
          {r.note && <p>{r.note}</p>}
          {r.photoMime && <img src={`/api/reports/${r.id}/photo`} alt="Report photo" className="w-44 rounded" />}
        </div>
      ),
    })),
  ];
  return <MapView height={420} points={points} satellite={false} initialZoom={5} />;
}

const EVENT_TEXT: Record<LiveEvent['type'], (e: any) => string> = {
  scan: (e) => (e.progress ? `${e.aoi_id}: ${e.progress.stage} (${e.progress.step}/${e.progress.total})` : `${e.aoi_id} → ${e.status}${e.priority ? ` · ${e.priority}` : ''}`),
  alert: (e) => `${e.alert.severity.toUpperCase()} · ${e.alert.title}`,
  delivery: (e) => `Sent · ${e.deliveries.map((d: { channel: string; ok: boolean; detail?: string }) => `${d.channel} ${d.ok ? '✓' : `✗ ${d.detail ?? ''}`}`).join(' · ') || 'no channels'} · ${e.alertId}`,
  watch: (e) => `Watchlist updated · ${e.aoi_id}`,
  region: (e) => `Region ${e.regionId} tile ${e.index} → ${e.status}`,
  report: (e) => `New citizen report ${e.id}`,
  verification: (e) => `Field check: ${e.targetId} → ${e.verdict.replace('_', ' ')}`,
  ack: (e) => `${e.by} is on the way · ${e.alertId}`,
  escalation: (e) => `Escalated — no response · ${e.alertId}`,
  transfer_rejected: (e) => `Relayed field check refused (${({ altered: 'altered in transit', time: 'impossible time', gps: 'GPS not at the spot', signature: 'unknown phone or bad signature' } as Record<string, string>)[e.reason] ?? e.reason})${e.alertId ? ` · ${e.alertId}` : ''}`,
};
const EVENT_COLOR: Partial<Record<LiveEvent['type'], string>> = { alert: '#f18a59', scan: '#338ced', verification: '#0aac23', report: '#efefef', region: '#9887ef', ack: '#fbb315', escalation: '#dc3c3d', transfer_rejected: '#dc3c3d' };

/** Rolling feed of everything happening across the system, straight off the event stream. */
function ActivityFeed({ onOpen, seed }: { onOpen: (id: string) => void; seed: LiveEvent[] }) {
  const [events, setEvents] = useState<LiveEvent[]>(seed);
  useLiveEvent(['scan', 'alert', 'delivery', 'watch', 'region', 'report', 'verification', 'ack', 'escalation', 'transfer_rejected'], (e) => {
    // Collapse consecutive progress events for the same scan into one line
    setEvents((prev) => {
      const head = prev[0];
      if (head && e.type === 'scan' && head.type === 'scan' && head.aoi_id === e.aoi_id) return [e, ...prev.slice(1)];
      return [e, ...prev].slice(0, 40);
    });
  });
  const shown = useMemo(() => events.filter((e) => e.type !== 'watch'), [events]);
  return (
    <Card title="Live activity" icon={<Radio size={16} />} subtitle="Kafka → workers → Redis pub/sub → your browser">
      {shown.length ? (
        <ul className="space-y-2 max-h-[420px] overflow-y-auto pr-1 text-xs">
          {shown.map((e, i) => (
            <li key={i} className="flex gap-2 items-start animate-[fadeIn_0.3s_ease-out]">
              <span className="mt-1.5 w-1.5 h-1.5 rounded-full shrink-0" style={{ background: EVENT_COLOR[e.type] ?? '#9c9c9c' }} />
              <button className="text-left text-white/75 hover:text-white" onClick={() => {
                const id = e.type === 'scan' ? e.aoi_id : e.type === 'alert' ? e.alert.aoi_id : null;
                if (id && !id.startsWith('reg_')) onOpen(id);
              }}>{EVENT_TEXT[e.type](e)}</button>
              <span className="ml-auto text-white/30 whitespace-nowrap">{e.at ? new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : ''}</span>
            </li>
          ))}
        </ul>
      ) : <Empty icon={<Radio size={24} />} title="Listening for events">Start a scan or a region scan — every stage appears here as it happens.</Empty>}
    </Card>
  );
}

function DashboardSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-10 w-64" />
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>
      <div className="grid lg:grid-cols-3 gap-6"><Skeleton className="h-72 lg:col-span-2" /><Skeleton className="h-72" /></div>
    </div>
  );
}
