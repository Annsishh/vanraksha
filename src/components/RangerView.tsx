import { useEffect, useMemo, useState } from 'react';
import {
  AlarmClock, CheckCircle2, ClipboardCheck, Footprints, Gauge, KeyRound, MapPin, Navigation, Radio, ShieldAlert, Siren, Timer, Users,
} from 'lucide-react';
import { api, type QueueItem, type RangerSummary } from '../lib/api';
import { useLiveConnected, useLiveData } from '../lib/live';
import { useSession } from '../lib/auth';
import { PRIORITY_META, timeAgo } from '../lib/format';
import { Card, Empty, LiveBadge, PriorityBadge, Skeleton, Stat } from './ui';
import { RejectionTag, VerdictTag, VerifyActions } from './Verify';
import { MapView } from './MapView';
import { pointsBounds } from '../lib/region';

// Ranger response desk: what needs a field visit now, who is already going,
// what is overdue, how fast the team responds. Officer-only. Updates live
// (alerts, "on my way" from Telegram/phone, verifications, escalations).

const NAME_KEY = 'canopywatch.officer.name';
const fmtMin = (m: number) => (m < 60 ? `${m} min` : m < 1440 ? `${Math.floor(m / 60)} h ${m % 60 ? `${m % 60} m` : ''}`.trim() : `${Math.round(m / 1440)} d`);
const directions = (c: { lat: number; lng: number }) => `https://www.google.com/maps/dir/?api=1&destination=${c.lat.toFixed(5)},${c.lng.toFixed(5)}`;

const STATE_UI: Record<QueueItem['state'], { label: string; color: string }> = {
  new: { label: 'No response yet', color: '#9c9c9c' },
  on_the_way: { label: 'On the way', color: '#fbb315' },
  escalated: { label: 'Escalated', color: '#dc3c3d' },
  verified: { label: 'Verified', color: '#0aac23' },
};

export function RangerView({ onOpen, authMode }: { onOpen: (aoiId: string) => void; authMode?: 'pin' | 'open' }) {
  const session = useSession();
  const allowed = authMode === 'open' || !!session;
  if (authMode === 'pin' && !session) {
    return (
      <Empty icon={<KeyRound size={28} />} title="Ranger desk is for forest staff">
        Sign in with the officer PIN (“Officer sign-in”, top right) to see the response queue, mark “on my way” and record field checks.
      </Empty>
    );
  }
  return allowed ? <RangerDesk onOpen={onOpen} /> : <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;
}

function RangerDesk({ onOpen }: { onOpen: (aoiId: string) => void }) {
  const connected = useLiveConnected();
  const { data, error, updatedAt, reload } = useLiveData<RangerSummary>(() => api.ranger(), ['alert', 'ack', 'verification', 'escalation', 'report', 'transfer_rejected'], 30000);
  const [name, setName] = useState(() => { try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; } });
  useEffect(() => { try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ } }, [name]);
  // Ages tick every 30 s without refetching
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 30000); return () => clearInterval(t); }, []);

  if (error && !data) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;
  const { stats } = data;
  const drift = Math.max(0, Math.round((Date.now() - Date.parse(data.at)) / 60000));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Ranger desk</h1>
          <p className="text-sm text-white/50 max-w-3xl">
            Every open alert, most urgent first. Tap <b>On my way</b> when you head out — it stops the escalation timer — and record what you found on site.
            Buttons pressed in the Telegram group land here instantly.
          </p>
        </div>
        <div className="flex items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-white/55">
            <Users size={13} /> You are
            <input className="input py-1.5 w-40 text-xs" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value.slice(0, 60))} />
          </label>
          <LiveBadge connected={connected} updatedAt={updatedAt} />
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Stat label="Open alerts" icon={<ShieldAlert size={14} />} value={stats.open} hint="Not yet field-checked" />
        <Stat label="Awaiting response" icon={<Siren size={14} />} value={stats.awaitingResponse} accent={stats.awaitingResponse ? '#f18a59' : undefined} hint="Nobody heading out yet" />
        <Stat label="On the way" icon={<Footprints size={14} />} value={stats.onTheWay} hint="Ranger en route" />
        <Stat label="Overdue" icon={<AlarmClock size={14} />} value={stats.overdue} accent={stats.overdue ? '#dc3c3d' : undefined} hint={`Urgent, no response > ${fmtMin(data.escalateAfterMin)}`} />
        <Stat label="Median response" icon={<Timer size={14} />} value={stats.medianResponseMin == null ? '—' : fmtMin(stats.medianResponseMin)} hint={`${stats.responded30d} answered · 30 days`} />
        <Stat label="Checked this week" icon={<ClipboardCheck size={14} />} value={stats.verified7d} hint={`${stats.escalated7d} escalated · 7 days`} />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-6">
        <Card className="xl:col-span-3" title="Response queue" icon={<Radio size={16} />}
          subtitle={`Overdue first, then severity, then oldest · urgent alerts escalate after ${fmtMin(data.escalateAfterMin)} without a response`}>
          {data.queue.length ? (
            <ul className="space-y-3 max-h-[46rem] overflow-y-auto pr-1">
              {data.queue.map((i) => <QueueRow key={i.alert.id} item={i} drift={drift} name={name} onOpen={onOpen} onChange={reload} />)}
            </ul>
          ) : <Empty icon={<CheckCircle2 size={26} />} title="All clear">Every alert has been checked in the field.</Empty>}
        </Card>
        <div className="xl:col-span-2 space-y-6">
          <QueueMap queue={data.queue} />
          <Card title="Team this month" icon={<Users size={16} />} subtitle="Field checks and call-outs, last 30 days">
            {data.team.length ? (
              <ul className="space-y-2 text-sm">
                {data.team.slice(0, 8).map((m, idx) => (
                  <li key={m.by} className="flex items-center gap-3">
                    <span className="w-5 text-right text-white/40 font-mono text-xs">{idx + 1}</span>
                    <span className="flex-1 truncate">{m.by}</span>
                    <span className="text-xs text-white/55 tabular-nums">{m.checks} check{m.checks === 1 ? '' : 's'} · {m.confirmed} confirmed · {m.onTheWay} call-out{m.onTheWay === 1 ? '' : 's'}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-white/50">No field activity yet. Responses from the web, the phone app and Telegram all count.</p>}
          </Card>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <Card title="Citizen reports to check" icon={<MapPin size={16} />} subtitle="Photos from the public, newest first">
          {data.reportsToCheck.length ? (
            <ul className="space-y-3 max-h-[30rem] overflow-y-auto pr-1">
              {data.reportsToCheck.map((r) => (
                <li key={r.id} className="flex gap-3 rounded-lg border border-white/10 bg-black/25 p-2.5">
                  {r.photoMime ? <img src={`/api/reports/${r.id}/photo`} alt="" className="w-20 h-20 object-cover rounded shrink-0" loading="lazy" />
                    : <div className="w-20 h-20 rounded bg-white/5 shrink-0 grid place-items-center text-white/30"><MapPin size={18} /></div>}
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-sm"><span className="capitalize font-medium">{r.category}</span>
                      <span className="text-white/45"> · {timeAgo(r.createdAt)}{r.reporter ? ` · ${r.reporter}` : ''}</span></div>
                    {r.note && <p className="text-xs text-white/60 line-clamp-2">{r.note}</p>}
                    <div className="flex flex-wrap items-center gap-2">
                      <a className="btn-ghost border border-white/10" href={directions(r.coords)} target="_blank" rel="noreferrer"><Navigation size={12} /> Directions</a>
                      <VerifyActions id={r.id} kind="report" onDone={reload} compact by={name || undefined} />
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          ) : <Empty icon={<CheckCircle2 size={24} />} title="No reports waiting" />}
        </Card>
        <Card title="Recent field activity" icon={<Gauge size={16} />} subtitle="Call-outs and verdicts from web, phone and Telegram">
          {data.activity.length ? (
            <ul className="space-y-2 text-sm max-h-[30rem] overflow-y-auto pr-1">
              {data.activity.map((a, idx) => (
                <li key={idx} className="flex gap-2 items-start">
                  <span className="mt-1.5 w-1.5 h-1.5 rounded-full shrink-0" style={{ background: a.kind === 'ack' ? '#fbb315' : a.kind === 'rejection' ? '#dc3c3d' : '#0aac23' }} />
                  <div className="flex-1 min-w-0">
                    <div className="truncate">{a.title}</div>
                    <div className="text-xs text-white/50">
                      {a.kind === 'ack'
                        ? <>🚶 {a.ack.by} on the way · via {a.ack.via}</>
                        : a.kind === 'rejection'
                          ? <RejectionTag r={a.rejection} />
                          : <><VerdictTag v={a.verification} />{a.verification.by ? ` · ${a.verification.by}` : ''}{a.verification.distanceM != null ? ` · ${a.verification.distanceM} m from spot` : ''}</>}
                    </div>
                  </div>
                  <span className="text-[11px] text-white/35 whitespace-nowrap">{timeAgo(a.kind === 'ack' ? a.ack.at : a.kind === 'rejection' ? a.rejection.at : a.verification.at)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-white/50">Nothing yet today.</p>}
        </Card>
      </div>
    </div>
  );
}

function QueueRow({ item, drift, name, onOpen, onChange }: { item: QueueItem; drift: number; name: string; onOpen: (id: string) => void; onChange: () => void }) {
  const { alert: a } = item;
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const age = item.ageMin + drift;
  const ui = item.overdue && item.state !== 'on_the_way' ? { label: `Overdue · ${fmtMin(age)}`, color: '#dc3c3d' } : STATE_UI[item.state];
  const ack = async () => {
    setBusy(true); setErr(null);
    try { await api.ackAlert(a.id, name || undefined); onChange(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <li className="rounded-xl border bg-black/25 p-3 space-y-2 transition-colors" style={{ borderColor: item.overdue ? 'rgba(220,60,61,0.45)' : 'rgba(255,255,255,0.1)' }}>
      <div className="flex items-start gap-3">
        <span className="w-1 self-stretch rounded-full shrink-0" style={{ background: PRIORITY_META[a.severity].color }} />
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-2 flex-wrap">
            <button className="text-sm font-medium text-left hover:text-emerald-300" onClick={() => a.aoi_id && onOpen(a.aoi_id)}>{a.title}</button>
            <PriorityBadge priority={a.severity} small />
          </div>
          <div className="text-xs text-white/50 mt-0.5">
            {fmtMin(age)} ago · {a.coords.lat.toFixed(4)}, {a.coords.lng.toFixed(4)}
            {a.dispatch?.by ? ` · sent by ${a.dispatch.by}` : ''}
          </div>
        </div>
        <span className="chip shrink-0" style={{ color: ui.color, borderColor: `${ui.color}55` }}>
          {item.state === 'on_the_way' ? <Footprints size={11} /> : item.overdue ? <AlarmClock size={11} /> : <Siren size={11} />}
          {item.state === 'on_the_way' ? `${item.ack!.by} on the way` : ui.label}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-4">
        {!item.ack && (
          <button className="btn-secondary py-1.5 text-xs" disabled={busy} onClick={ack}><Footprints size={13} /> {busy ? 'Saving…' : 'On my way'}</button>
        )}
        <a className="btn-ghost border border-white/10" href={directions(a.coords)} target="_blank" rel="noreferrer"><Navigation size={12} /> Directions</a>
        <VerifyActions id={a.id} kind="alert" onDone={onChange} compact by={name || undefined} />
        {item.escalation && <span className="text-[11px] text-red-300/80">Escalated {timeAgo(item.escalation.at)}{item.escalation.delivered.length ? ` via ${item.escalation.delivered.join(' + ')}` : ''}</span>}
      </div>
      {err && <p className="text-[11px] text-red-300 pl-4">{err}</p>}
    </li>
  );
}

function QueueMap({ queue }: { queue: QueueItem[] }) {
  const points = useMemo(() => queue.map((i) => ({
    id: i.alert.id, lat: i.alert.coords.lat, lng: i.alert.coords.lng,
    radius: i.overdue ? 10 : 7, color: PRIORITY_META[i.alert.severity].color,
    label: `${i.alert.title} · ${STATE_UI[i.state].label}`,
  })), [queue]);
  return (
    <Card title="Where to go" icon={<MapPin size={16} />} subtitle="Open alerts by severity · larger dots are overdue">
      <div className="-mx-1">
        <MapView height={300} points={points} initialZoom={5} fit={pointsBounds(points)} />
      </div>
    </Card>
  );
}
