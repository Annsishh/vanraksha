import { CheckCircle2, ClipboardCheck, Crosshair, FlaskConical, SearchX, Target, XCircle } from 'lucide-react';
import { api, type AccuracySummary, type CitizenReport } from '../lib/api';
import { useLiveConnected, useLiveData } from '../lib/live';
import { PRIORITY_META, timeAgo } from '../lib/format';
import { Card, Empty, LiveBadge, PriorityBadge, Skeleton, Stat } from './ui';
import { BarList, TrendArea } from './charts';
import { VerifyActions } from './Verify';

const pct = (v: number | null) => (v == null ? '—' : `${Math.round(v * 100)}%`);

export function AccuracyView({ onOpen }: { onOpen: (aoiId: string) => void }) {
  const connected = useLiveConnected();
  const { data, error, updatedAt, reload } = useLiveData<{ acc: AccuracySummary; reports: CitizenReport[] }>(
    async () => {
      const [acc, reports] = await Promise.all([api.accuracy(), api.reports()]);
      return { acc, reports };
    },
    ['alert', 'verification', 'report'],
  );
  if (error && !data) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;
  const { acc, reports } = data;
  const unverifiedReports = reports.filter((r) => !r.verification && r.nearbyAois.length);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Measured accuracy</h1>
          <p className="text-sm text-white/50 max-w-3xl">
            Ground truth from the field, not a claim. Officers mark each alert <b>confirmed</b> or <b>false alarm</b> after a site visit (precision);
            confirmed citizen reports inside watched areas show what the system missed (recall). Every number updates the moment a check is recorded.
          </p>
        </div>
        <LiveBadge connected={connected} updatedAt={updatedAt} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="Precision" icon={<Crosshair size={14} />} value={pct(acc.precision)} hint={`${acc.alerts.confirmed} confirmed · ${acc.alerts.falseAlarms} false alarm(s)`} />
        <Stat label="Recall" icon={<Target size={14} />} value={pct(acc.recall)} hint={`${acc.reports.detected} caught · ${acc.reports.missed} missed (ground reports)`} />
        <Stat label="F1 score" icon={<FlaskConical size={14} />} value={acc.f1 == null ? '—' : acc.f1.toFixed(2)} hint="Harmonic mean of the two" />
        <Stat label="Awaiting field check" icon={<ClipboardCheck size={14} />} value={acc.alerts.pending} hint={`${acc.alerts.unsure} marked “could not tell”`} />
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2" title="Precision over time" icon={<Crosshair size={16} />} subtitle="Share of field-checked alerts that were real clearing, per week">
          {acc.timeline.length > 1
            ? <TrendArea data={acc.timeline.map((w) => ({ week: w.week, precision: w.precision == null ? null : Math.round(w.precision * 100) }))}
                x="week" y="precision" name="Precision" color="#0aac23" format={(v) => `${v}%`} yDomain={[0, 100]} />
            : <Empty icon={<Crosshair size={28} />} title={acc.timeline.length ? 'One week of checks so far' : 'No field checks yet'}>
                Verify alerts below; the weekly trend appears after two weeks of checks.</Empty>}
        </Card>
        <Card title="Precision by alert type" icon={<CheckCircle2 size={16} />}>
          <BarList items={acc.byType.map((t) => ({ label: t.type.replace(/_/g, ' '), value: t.precision ?? 0, color: '#0aac23', hint: `${t.confirmed} confirmed / ${t.confirmed + t.falseAlarms} checked` }))}
            format={(v) => `${Math.round(v * 100)}%`} empty={<Empty title="Nothing verified yet" />} />
        </Card>
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <Card title="Alerts to verify" icon={<ClipboardCheck size={16} />} subtitle="Newest first — each answer updates precision live">
          {acc.pendingAlerts.length ? (
            <ul className="space-y-3 max-h-[32rem] overflow-y-auto pr-1">
              {acc.pendingAlerts.map((a) => (
                <li key={a.id} className="border-l-2 pl-3 space-y-1" style={{ borderColor: PRIORITY_META[a.severity].color }}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button className="text-sm font-medium hover:text-emerald-300 text-left" onClick={() => onOpen(a.aoi_id)}>{a.title}</button>
                    <PriorityBadge priority={a.severity} small />
                  </div>
                  <p className="text-xs text-white/55">{timeAgo(a.createdAt)} · {a.coords.lat.toFixed(4)}, {a.coords.lng.toFixed(4)}</p>
                  <VerifyActions id={a.id} kind="alert" onDone={reload} />
                </li>
              ))}
            </ul>
          ) : <Empty icon={<CheckCircle2 size={24} />} title="Every alert has been checked" />}
        </Card>
        <Card title="Ground reports to verify" icon={<SearchX size={16} />} subtitle="Citizen reports near watched areas — confirmed ones count toward recall">
          {unverifiedReports.length ? (
            <ul className="space-y-3 max-h-[32rem] overflow-y-auto pr-1">
              {unverifiedReports.map((r) => (
                <li key={r.id} className="border-l-2 border-white/20 pl-3 space-y-1">
                  <div className="text-sm"><span className="capitalize font-medium">{r.category}</span> <span className="text-white/45">· {timeAgo(r.createdAt)} · near {r.nearbyAois.join(', ')}</span></div>
                  {r.note && <p className="text-xs text-white/60">{r.note}</p>}
                  <VerifyActions id={r.id} kind="report" onDone={reload} />
                </li>
              ))}
            </ul>
          ) : <Empty icon={<SearchX size={24} />} title="No ground reports waiting" />}
          {acc.missedReports.length > 0 && (
            <div className="mt-4 rounded-lg border border-amber-400/30 bg-amber-400/5 p-3">
              <div className="text-xs font-semibold text-amber-200 flex items-center gap-1.5"><XCircle size={13} /> Missed by the system ({acc.missedReports.length})</div>
              <ul className="mt-1 text-xs text-white/65 space-y-0.5">
                {acc.missedReports.slice(0, 6).map((r) => <li key={r.id}>{r.category} · {new Date(r.createdAt).toLocaleDateString()} · {r.nearbyAois.join(', ')}</li>)}
              </ul>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
