import { useState } from 'react';
import {
  BadgeCheck, Camera, CheckCircle2, Circle, Download, FileText, LogIn, MapPin, Satellite, Send, ShieldCheck, UserPlus, UserRound,
} from 'lucide-react';
import { api, fieldUrls, type CitizenProfile, type MyReport } from '../lib/api';
import { setCitizen, useCitizen } from '../lib/citizen';
import { setSession } from '../lib/auth';
import { useLiveData } from '../lib/live';
import { PRIORITY_META, timeAgo } from '../lib/format';
import { downloadReceipt } from '../lib/pdf';
import { Card, Empty, Skeleton, Stat } from './ui';
import { MapView } from './MapView';
import { pointsBounds } from '../lib/region';

// Citizen dashboard: everything I reported, where it stands, and a receipt I
// can keep. Updates live when an officer checks one of my reports.

const STATUS_COLOR: Record<MyReport['status'], string> = {
  received: '#9c9c9c', under_review: '#338ced', confirmed: '#0aac23', not_confirmed: '#f18a59', inconclusive: '#d28e05',
};

export function MyReportsView({ onReport, onOpen }: { onReport: () => void; onOpen?: (aoiId: string) => void }) {
  const citizen = useCitizen();
  if (!citizen) return <CitizenAuthCard />;
  return <MyReports onReport={onReport} onOpen={onOpen} />;
}

function MyReports({ onReport, onOpen }: { onReport: () => void; onOpen?: (aoiId: string) => void }) {
  const { data, error } = useLiveData<CitizenProfile>(() => api.citizenMe(), ['verification', 'report', 'alert'], 60000);
  if (error && !data) {
    return (
      <div className="space-y-3">
        <p className="text-sm text-red-300">{error}</p>
        {/sign in/i.test(error) && <button className="btn-secondary" onClick={() => setCitizen(null)}><LogIn size={14} /> Sign in again</button>}
      </div>
    );
  }
  if (!data) return <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;
  const { stats, reports } = data;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">Namaste, {data.user.name.split(' ')[0]}</h1>
          <p className="text-sm text-white/50">Your reports, what forest officers did about them, and a receipt for each. Signed in as {data.user.login}.</p>
        </div>
        <div className="flex gap-2">
          <button className="btn-primary" onClick={onReport}><Camera size={14} /> Report a sighting</button>
        </div>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Stat label="Reports filed" icon={<FileText size={14} />} value={stats.total} hint={`${stats.linkedToWatch} near a watched forest`} />
        <Stat label="With officers" icon={<Send size={14} />} value={stats.underReview} hint="Awaiting a field visit" />
        <Stat label="Checked on the ground" icon={<ShieldCheck size={14} />} value={stats.checked} hint="By a forest officer" />
        <Stat label="Confirmed" icon={<BadgeCheck size={14} />} value={stats.confirmed} accent={stats.confirmed ? '#0aac23' : undefined} hint="Your report helped stop loss" />
      </div>

      {reports.length ? (
        <div className="grid xl:grid-cols-5 gap-6">
          <div className="xl:col-span-3 space-y-4">
            {reports.map((r) => <ReportCard key={r.id} r={r} name={data.user.name} onOpen={onOpen} />)}
          </div>
          <div className="xl:col-span-2">
            <Card title="Where you reported" icon={<MapPin size={16} />} subtitle="Colour shows each report's status" className="xl:sticky xl:top-20">
              <MapView height={420} initialZoom={5} fit={pointsBounds(reports.map((r) => r.coords))}
                points={reports.map((r) => ({ id: r.id, lat: r.coords.lat, lng: r.coords.lng, radius: 7, color: STATUS_COLOR[r.status], label: `${r.category} · ${r.statusLabel}` }))} />
              <ul className="mt-3 grid grid-cols-2 gap-1.5 text-xs">
                {(Object.keys(STATUS_COLOR) as MyReport['status'][]).map((k) => (
                  <li key={k} className="flex items-center gap-1.5 text-white/65"><span className="w-2 h-2 rounded-full" style={{ background: STATUS_COLOR[k] }} />{k.replace('_', ' ')}</li>
                ))}
              </ul>
            </Card>
          </div>
        </div>
      ) : (
        <Empty icon={<Camera size={28} />} title="No reports yet">
          Seen trees being cut, a new quarry or a fire? <button className="text-emerald-300 underline" onClick={onReport}>Send a photo</button> — it goes straight to the rangers and shows up here.
        </Empty>
      )}
    </div>
  );
}

function ReportCard({ r, name, onOpen }: { r: MyReport; name: string; onOpen?: (aoiId: string) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <article className="glass p-4 space-y-3">
      <div className="flex gap-4">
        {r.photoMime ? <img src={`/api/reports/${r.id}/photo`} alt="Your photo" className="w-28 h-28 object-cover rounded-lg shrink-0" loading="lazy" />
          : <div className="w-28 h-28 rounded-lg bg-white/5 shrink-0 grid place-items-center text-white/30"><MapPin size={22} /></div>}
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-center gap-2 flex-wrap">
            <h3 className="font-semibold capitalize">{r.category}</h3>
            <span className="chip" style={{ color: STATUS_COLOR[r.status], borderColor: `${STATUS_COLOR[r.status]}55` }}>{r.statusLabel}</span>
          </div>
          <p className="text-xs text-white/50">{new Date(r.createdAt).toLocaleString()} · {r.coords.lat.toFixed(4)}, {r.coords.lng.toFixed(4)} · ref <span className="font-mono">{r.id}</span></p>
          {r.note && <p className="text-sm text-white/70 line-clamp-2">“{r.note}”</p>}
          <button className="btn-ghost border border-white/10" disabled={busy}
            onClick={async () => { setBusy(true); try { await downloadReceipt(r, { issue: api.issueEvidence, reporterName: name, fieldUrls }); } finally { setBusy(false); } }}>
            <Download size={12} /> {busy ? 'Preparing…' : 'Download receipt (PDF)'}
          </button>
        </div>
      </div>

      <ol className="grid sm:grid-cols-4 gap-2">
        {r.timeline.map((s) => (
          <li key={s.key} className={`rounded-lg border px-2.5 py-2 text-xs ${s.done ? 'border-emerald-400/25 bg-emerald-400/[0.04]' : 'border-white/10'}`}>
            <div className={`flex items-center gap-1.5 font-medium ${s.done ? 'text-emerald-200' : 'text-white/45'}`}>
              {s.done ? <CheckCircle2 size={13} /> : <Circle size={13} />}{s.label}
            </div>
            <p className="text-white/50 mt-1 leading-snug">{s.detail}</p>
            {s.at && s.done && <p className="text-white/30 mt-0.5">{timeAgo(s.at)}</p>}
          </li>
        ))}
      </ol>

      {r.relatedAlerts.length > 0 && (
        <div className="rounded-lg border border-white/10 bg-black/25 p-2.5 text-xs space-y-1">
          <div className="flex items-center gap-1.5 text-white/60"><Satellite size={12} /> Satellite alerts near your spot</div>
          {r.relatedAlerts.map((a) => (
            <button key={a.id} className={`flex w-full items-center gap-2 text-left ${onOpen ? 'hover:text-emerald-300' : 'cursor-default'}`} disabled={!onOpen} onClick={() => a.aoi_id && onOpen?.(a.aoi_id)}>
              <span className="w-1.5 h-1.5 rounded-full" style={{ background: PRIORITY_META[a.severity as keyof typeof PRIORITY_META]?.color ?? '#9c9c9c' }} />
              <span className="truncate">{a.title}</span><span className="ml-auto text-white/35">{timeAgo(a.createdAt)}</span>
            </button>
          ))}
        </div>
      )}
    </article>
  );
}

/** Register / sign in. Phone number or email + password. */
export function CitizenAuthCard({ compact, onDone }: { compact?: boolean; onDone?: () => void }) {
  const [mode, setMode] = useState<'login' | 'register'>('register');
  const [name, setName] = useState('');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null);
    try {
      const s = mode === 'register' ? await api.citizenRegister(name, login, password) : await api.citizenLogin(login, password);
      setSession(null); // citizen and officer never share a device session
      setCitizen(s);
      onDone?.();
    } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  const form = (
    <form onSubmit={submit} className="space-y-3">
      <div className="flex rounded-lg bg-black/30 p-1 text-sm">
        {(['register', 'login'] as const).map((m) => (
          <button type="button" key={m} onClick={() => { setMode(m); setError(null); }}
            className={`flex-1 rounded-md py-1.5 transition-colors ${mode === m ? 'bg-emerald-500/20 text-emerald-200' : 'text-white/55 hover:text-white'}`}>
            {m === 'register' ? 'Create account' : 'Sign in'}
          </button>
        ))}
      </div>
      {mode === 'register' && (
        <input className="input" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" required minLength={2} />
      )}
      <input className="input" placeholder="Mobile number or email" value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" required />
      <input className="input" type="password" placeholder={mode === 'register' ? 'Choose a password (6+ characters)' : 'Password'} value={password}
        onChange={(e) => setPassword(e.target.value)} autoComplete={mode === 'register' ? 'new-password' : 'current-password'} required minLength={6} />
      <button className="btn-primary w-full justify-center" disabled={busy}>
        {mode === 'register' ? <UserPlus size={14} /> : <LogIn size={14} />} {busy ? 'Please wait…' : mode === 'register' ? 'Create account' : 'Sign in'}
      </button>
      {error && <p className="text-xs text-red-300">{error}</p>}
    </form>
  );
  if (compact) return form;
  return (
    <div className="grid lg:grid-cols-2 gap-6 items-start max-w-5xl">
      <Card title="Your reports, tracked" icon={<UserRound size={16} />}>
        <div className="space-y-3 text-sm text-white/70">
          <p>Create a free account to follow every report you send:</p>
          <ul className="space-y-2">
            {[
              ['Receipt with a proof-of-filing code', 'A PDF you can keep or show — registered with a tamper-proof fingerprint.'],
              ['Live status', 'Received → sent to forest officers → checked in the field → outcome.'],
              ['Satellite cross-check', 'See when the satellite also flagged the place you reported.'],
            ].map(([t, d]) => (
              <li key={t} className="flex gap-2"><CheckCircle2 size={15} className="text-emerald-400 shrink-0 mt-0.5" /><span><b className="text-white/90">{t}.</b> {d}</span></li>
            ))}
          </ul>
          <p className="text-xs text-white/45">You can still report anonymously from the Report tab. Your number/email is never shown to anyone.</p>
        </div>
      </Card>
      <Card title="Sign in or create an account" icon={<LogIn size={16} />}>{form}</Card>
    </div>
  );
}

/** Header chip: citizen name (→ My reports) or "Citizen sign-in". */
export function CitizenButton({ onOpen }: { onOpen: () => void }) {
  const citizen = useCitizen();
  return (
    <button className="chip hover:border-white/25" onClick={onOpen} title={citizen ? 'My reports' : 'Sign in to track your reports'}
      aria-label={citizen ? 'My reports' : 'Citizen sign-in'}>
      {/* Icon only on phones: the header has no room for three labelled chips at 390 px */}
      <UserRound size={11} className={citizen ? 'text-emerald-400' : ''} /> <span className="hidden sm:inline">{citizen ? citizen.user.name.split(' ')[0] : 'Citizen sign-in'}</span>
    </button>
  );
}
