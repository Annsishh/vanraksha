import { useMemo, useState } from 'react';
import { CloudOff, Crosshair, Flame, KeyRound, MapPin, Navigation, Radar } from 'lucide-react';
import { ago } from '../lib/alerts';
import { bearingDeg, compassPoint, distanceM, formatCoords, formatDistance, mapsLinks } from '../lib/geo';
import type { Fix } from '../lib/device';
import type { NightState } from '../lib/useNightWatch';
import { HONESTY_LINE } from '../../../backend/riskmap/rules';
import { TRIGGER_LABEL, type RiskSpot, type RiskTrigger } from '../../../backend/riskmap/model';

// ---------------------------------------------------------------------------
// Night watch on the ranger's phone (read-only): tonight's top-1 % spots of
// each forest with distance and direction from here, and the night-heat /
// radar alerts near them. The list is kept on the phone, so it still shows
// with no signal. Officer sign-in needed.
// ---------------------------------------------------------------------------

const SHOWN = 30;
const pointsColor = (p: number) => (p >= 100 ? '#f87171' : p >= 80 ? '#ef4444' : p >= 70 ? '#fb923c' : '#fbbf24');

export function NightWatch({ night, fix, gpsError, needSignIn, onSignIn }: {
  night: NightState; fix: Fix | null; gpsError: string | null; needSignIn: boolean; onSignIn: () => void;
}) {
  const s = night.summary;
  const [forestId, setForestId] = useState<string | null>(null);
  const [nearest, setNearest] = useState(true);
  const forests = s?.forests ?? [];
  const current = forests.find((f) => f.forest.id === forestId) ?? forests[0] ?? null;
  const spots = useMemo(() => {
    const list = [...(current?.ranking?.spots ?? [])];
    if (nearest && fix) list.sort((a, b) => distanceM(fix, a) - distanceM(fix, b));
    return list.slice(0, SHOWN);
  }, [current, nearest, fix]);

  if (!night.ready) return <p className="text-sm text-white/50">Loading Night watch…</p>;
  const pct = s ? `${Math.round(s.settings.topShare * 1000) / 10}%` : '1%';

  return (
    <div className="space-y-3">
      {(needSignIn || night.status === 'signin') && (
        <div className="card p-4 space-y-2">
          <p className="text-sm font-semibold flex items-center gap-2"><KeyRound size={16} className="text-emerald-400" />Officer sign-in needed</p>
          <p className="text-sm text-white/60">Tonight's spots are only for officers.</p>
          <button className="btn-primary w-full" onClick={onSignIn}>Sign in</button>
        </div>
      )}
      {night.status === 'off' && <div className="card p-4 text-sm text-white/60">Night watch is not turned on on this server.</div>}
      {night.status === 'error' && night.error && <div className="card p-3 text-sm text-red-200">Night watch: {night.error}</div>}
      {night.status === 'offline' && night.savedAt && (
        <p className="text-xs text-white/50 flex items-center gap-1.5"><CloudOff size={12} />No signal · list saved {ago(night.savedAt)}</p>
      )}

      <section className="card p-4 space-y-3">
        <div>
          <h2 className="text-sm font-semibold flex items-center gap-2"><Crosshair size={15} className="text-red-300" />{current?.forest.spotLevels ? 'Spots by risk level' : `Tonight's top ${pct}`}</h2>
          <p className="text-xs text-white/50 mt-0.5">
            Where poachers are most likely to camp: low ground near water, under thick canopy, within reach of a road or the forest edge.
            {s ? ` Sent to the VanRakshak group at ${s.settings.briefTime}.` : ''}
          </p>
        </div>
        {forests.length > 1 && (
          <div className="flex flex-wrap gap-2">
            {forests.map((f) => (
              <button key={f.forest.id} onClick={() => setForestId(f.forest.id)}
                className={`chip ${f.forest.id === current?.forest.id ? 'border-emerald-400/50 text-white' : 'text-white/55'}`}>{f.forest.name}</button>
            ))}
          </div>
        )}
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-white/55 min-w-0">
            {fix ? <>You: {formatCoords(fix)} (±{Math.round(fix.accuracy)} m)</> : (gpsError ?? 'Waiting for GPS…')}
          </span>
          <label className={`flex items-center gap-1.5 shrink-0 ${fix ? 'text-white/75' : 'text-white/35'}`}>
            <input type="checkbox" disabled={!fix} checked={nearest && !!fix} onChange={(e) => setNearest(e.target.checked)} />Nearest first
          </label>
        </div>
        {!s && night.status !== 'signin' && <p className="text-sm text-white/55">No list on this phone yet. Connect once to download it.</p>}
        {s && !forests.length && <p className="text-sm text-white/55">No forests are watched yet. An officer adds them on the dashboard (Night watch).</p>}
        {current && !current.ranking && <p className="text-sm text-white/55">{current.forest.name} is still being mapped.</p>}
        {spots.length > 0 && (
          <ol className="space-y-2.5">
            {spots.map((spot) => <SpotCard key={spot.id} spot={spot} fix={fix} />)}
          </ol>
        )}
        {current?.ranking && current.ranking.spots.length > spots.length && (
          <p className="text-xs text-white/45">{current.ranking.spots.length - spots.length} more on the dashboard and in the Telegram CSV.</p>
        )}
        <p className="text-[11px] text-white/40">{HONESTY_LINE}</p>
      </section>

      {s && s.triggers.length > 0 && (
        <section className="card p-4 space-y-2">
          <h2 className="text-sm font-semibold">Alerts near the top spots</h2>
          <ul className="space-y-2">
            {s.triggers.slice(0, 10).map((t) => <TriggerRow key={t.id} t={t} fix={fix} />)}
          </ul>
        </section>
      )}
    </div>
  );
}

function SpotCard({ spot, fix }: { spot: RiskSpot; fix: Fix | null }) {
  const links = mapsLinks(spot, `Night watch spot ${spot.rank}`);
  return (
    <li className="rounded-xl border border-white/10 bg-black/30 p-3 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]">
        <span className="font-bold text-white/80">#{spot.rank}</span>
        <span className="font-bold" style={{ color: pointsColor(spot.points) }}>{spot.points} points</span>
        {spot.target && <span className="font-semibold text-red-300">TARGET 80+</span>}
        {spot.triggerIds.length > 0 && <span className="font-semibold text-orange-300">ALERT NEARBY</span>}
        {fix && (
          <span className="ml-auto flex items-center gap-1 text-white/70">
            <Navigation size={11} />{formatDistance(distanceM(fix, spot))} {compassPoint(bearingDeg(fix, spot))}
          </span>
        )}
      </div>
      <p className="text-[13px] text-white/75">{spot.reasons.join(' · ')}</p>
      <p className="text-[11px] text-white/45 break-all">{formatCoords(spot)} · {spot.areaHa} ha</p>
      <a className="btn-outline py-2 text-xs w-full justify-center" href={links.google} target="_blank" rel="noreferrer"><MapPin size={14} />Directions</a>
    </li>
  );
}

function TriggerRow({ t, fix }: { t: RiskTrigger; fix: Fix | null }) {
  const Icon = t.kind === 'night_fire' ? Flame : Radar;
  return (
    <li className="rounded-xl border border-white/10 bg-black/30 p-3 text-sm space-y-1">
      <p className="flex flex-wrap items-center gap-2">
        <Icon size={14} className={t.kind === 'night_fire' ? 'text-orange-400' : 'text-purple-300'} />
        <span className="font-semibold">{TRIGGER_LABEL[t.kind]}</span>
        <span className="text-xs text-white/50">{t.forestName} · {ago(t.at)}</span>
      </p>
      <p className="text-xs text-white/60">
        {formatCoords(t.coords)}{fix ? ` · ${formatDistance(distanceM(fix, t.coords))} ${compassPoint(bearingDeg(fix, t.coords))}` : ''} · {Math.round(t.nearest.distanceM)} m from a top spot
      </p>
      <a className="text-xs text-emerald-300 underline" href={mapsLinks(t.coords, TRIGGER_LABEL[t.kind]).google} target="_blank" rel="noreferrer">Directions</a>
    </li>
  );
}
