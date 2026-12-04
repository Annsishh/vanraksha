import { useEffect, useState } from 'react';
import { Bell, BarChart3, Map as MapIcon, Megaphone } from 'lucide-react';
import { api, type AlertEvent, type CitizenReport, type DashboardSummary } from '../lib/api';
import { DRIVER_META, PRIORITY_META, fmtHa, fmtTonnes, timeAgo } from '../lib/format';
import type { DriverType } from '../../backend/analysis/drivers';
import { MapView, type MapPoint } from './MapView';
import { Card, PriorityBadge, Stat } from './ui';
import { TestAlert } from './TestAlert';

const PRIORITIES = ['critical', 'high', 'medium', 'low', 'pending'] as const;

export function DashboardView({ onOpen }: { onOpen: (aoiId: string) => void }) {
  const [data, setData] = useState<DashboardSummary | null>(null);
  const [alerts, setAlerts] = useState<AlertEvent[]>([]);
  const [reports, setReports] = useState<CitizenReport[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () => Promise.all([api.dashboard(), api.alerts(), api.reports()])
      .then(([d, a, r]) => { setData(d); setAlerts(a); setReports(r); setError(null); })
      .catch((e) => setError(e.message));
    load();
    const t = setInterval(load, 15000);
    return () => clearInterval(t);
  }, []);

  if (error) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <p className="text-sm text-white/50">Loading…</p>;

  const maxHa = Math.max(...data.points.map((p) => p.lostHa), 1);
  const points: MapPoint[] = [
    ...data.points.map((p) => ({
      id: p.aoi_id, lat: p.coords.lat, lng: p.coords.lng,
      // Size encodes new loss; colour encodes priority (and the tooltip names it)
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
  const totalPriority = PRIORITIES.reduce((s, p) => s + (data.byPriority[p] ?? 0), 0) || 1;
  const drivers = Object.entries(data.byDriver).sort((a, b) => b[1] - a[1]) as [DriverType, number][];
  const maxDriver = Math.max(...drivers.map(([, n]) => n), 1);

  return (
    <div className="space-y-6">
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Stat label="Areas watched" value={data.totals.watched} />
        <Stat label="At risk (high + critical)" value={(data.byPriority.high ?? 0) + (data.byPriority.critical ?? 0)} />
        <Stat label="Likely illegal" value={data.totals.likelyIllegal ?? 0} hint="Restricted zone or beyond a lease" />
        <Stat label="New forest loss" value={fmtHa(data.totals.lostHa / 100)} hint="Latest scan of each area" />
        <Stat label="CO₂ released" value={fmtTonnes(data.totals.co2Tonnes)} hint="Upper-bound estimate" />
        <Stat label="Alerts sent" value={data.totals.alerts} hint={`${data.totals.reports} citizen report(s)`} />
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        <Card className="lg:col-span-2" title="Alert map" icon={<MapIcon size={16} />}
          action={<span className="text-[11px] text-white/40">Circle size = new loss · white dots = citizen reports</span>}>
          <MapView height={460} points={points} satellite={false} initialZoom={5} />
        </Card>
        <div className="space-y-6">
          <Card title="Priority mix" icon={<BarChart3 size={16} />}>
            <div className="flex h-3 rounded-full overflow-hidden gap-0.5" role="img" aria-label="Areas by priority">
              {PRIORITIES.filter((p) => data.byPriority[p]).map((p) => (
                <div key={p} title={`${PRIORITY_META[p].label}: ${data.byPriority[p]}`} style={{ width: `${(data.byPriority[p] / totalPriority) * 100}%`, background: PRIORITY_META[p].color }} />
              ))}
            </div>
            <ul className="mt-3 grid grid-cols-2 gap-1.5 text-xs">
              {PRIORITIES.map((p) => (
                <li key={p} className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-white/75"><span className="w-2 h-2 rounded-full" style={{ background: PRIORITY_META[p].color }} />{PRIORITY_META[p].label}</span>
                  <span className="font-mono text-white/60">{data.byPriority[p] ?? 0}</span>
                </li>
              ))}
            </ul>
          </Card>
          <Card title="Causes found" icon={<BarChart3 size={16} />}>
            {drivers.length ? (
              <div className="space-y-2">
                {drivers.map(([d, n]) => (
                  <div key={d} title={`${DRIVER_META[d].label}: ${n} area(s)`}>
                    <div className="flex justify-between text-xs mb-1"><span className="text-white/80">{DRIVER_META[d].label}</span><span className="font-mono text-white/60">{n}</span></div>
                    <div className="h-2 rounded-full bg-white/5"><div className="h-full rounded-full" style={{ width: `${(n / maxDriver) * 100}%`, background: DRIVER_META[d].color }} /></div>
                  </div>
                ))}
              </div>
            ) : <p className="text-sm text-white/55">No causes detected yet.</p>}
          </Card>
        </div>
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <Card title="By state" icon={<MapIcon size={16} />}>
          {data.byState.length ? (
            <table className="w-full text-sm">
              <thead><tr className="text-[11px] uppercase tracking-wider text-white/45 text-left">
                <th className="py-1.5 font-medium">State</th><th className="font-medium text-right">Watched</th><th className="font-medium text-right">At risk</th><th className="font-medium text-right">New loss</th><th className="font-medium text-right">CO₂</th>
              </tr></thead>
              <tbody className="divide-y divide-white/5">
                {data.byState.map((s) => (
                  <tr key={s.state}>
                    <td className="py-2">{s.state}</td>
                    <td className="text-right font-mono">{s.watched}</td>
                    <td className="text-right font-mono" style={{ color: s.atRisk ? PRIORITY_META.high.color : undefined }}>{s.atRisk}</td>
                    <td className="text-right font-mono">{fmtHa(s.lostHa / 100)}</td>
                    <td className="text-right font-mono">{fmtTonnes(s.co2Tonnes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : <p className="text-sm text-white/55">No scanned areas yet.</p>}
        </Card>
        <Card title="Latest alerts" icon={<Bell size={16} />}>
          {alerts.length ? (
            <ul className="space-y-3 max-h-80 overflow-y-auto pr-1">
              {alerts.slice(0, 20).map((a) => (
                <li key={a.id} className="border-l-2 pl-3" style={{ borderColor: PRIORITY_META[a.severity].color }}>
                  <div className="flex items-center gap-2 flex-wrap">
                    <button onClick={() => onOpen(a.aoi_id)} className="text-sm font-medium text-left hover:text-emerald-300">{a.title}</button>
                    <PriorityBadge priority={a.severity} small />
                  </div>
                  <p className="text-xs text-white/60 mt-0.5">{a.message}</p>
                  <p className="text-[10px] text-white/40 mt-0.5">
                    {timeAgo(a.createdAt)} · {(a.deliveries ?? []).map((d) => `${d.channel}: ${d.ok ? 'sent' : d.detail}`).join(' · ') || 'not delivered'}
                  </p>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-white/55 flex gap-2"><Megaphone size={14} className="mt-0.5" />No alerts yet. They fire on confirmed clearing, mining, industrial expansion, fires or loss in protected areas.</p>}
          <TestAlert />
        </Card>
      </div>
    </div>
  );
}
