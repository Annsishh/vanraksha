import { useEffect, useMemo, useRef, useState } from 'react';
import { Crosshair, Download, Flame, KeyRound, Layers, MapPin, Moon, Navigation, Plus, Radar, RefreshCw, Send, Sparkles, Trash2, Trees, Users } from 'lucide-react';
import { api, type ProtectedAreaChoice, type RiskSpot, type RiskSummary } from '../lib/api';
import { useLiveData } from '../lib/live';
import { useSession } from '../lib/auth';
import { timeAgo } from '../lib/format';
import { boundsFromCorners, regionSize, type Bounds } from '../lib/region';
import { boundsAround, type Fix } from '../lib/geolocate';
import { Card, Empty, Skeleton, Stat } from './ui';
import { LocateButton } from './LocateButton';
import { MapView, type MapOverlay, type MapPoint, type MapPoly, type MapRect } from './MapView';
import { HONESTY_LINE, RISK_RULES, RULES_LEGEND, pointsBreakdown } from '../../backend/riskmap/rules';
import { SETUP_TEXT, TRIGGER_LABEL, coordText, mapLink, metresBetween, type RiskForestView, type RiskTrigger } from '../../backend/riskmap/model';

// ---------------------------------------------------------------------------
// Night watch: the poaching risk map. Officers add a forest once (a national
// park or sanctuary, a box they draw, or 10 × 10 km around where they stand);
// every 30 m cell is scored with the blueprint's four rules; every evening the
// top 1 % of each forest goes to the VanRakshak Telegram group. Night heat and
// radar changes near those spots raise a trigger. Officers only.
// ---------------------------------------------------------------------------

const NAME_KEY = 'canopywatch.officer.name';
const AROUND_ME_KM = 10;
const SPOTS_SHOWN = 50;
const TRIGGER_COLOR: Record<RiskTrigger['kind'], string> = { night_fire: '#f97316', radar_drop: '#a855f7' };
const pointsColor = (p: number) => (p >= 100 ? '#991b1b' : p >= 80 ? '#dc2626' : p >= 70 ? '#ef4444' : p >= 50 ? '#f97316' : '#eab308');
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

function bearing(from: { lat: number; lng: number }, to: { lat: number; lng: number }): string {
  const rad = Math.PI / 180;
  const y = Math.sin((to.lng - from.lng) * rad) * Math.cos(to.lat * rad);
  const x = Math.cos(from.lat * rad) * Math.sin(to.lat * rad) - Math.sin(from.lat * rad) * Math.cos(to.lat * rad) * Math.cos((to.lng - from.lng) * rad);
  return COMPASS[Math.round((((Math.atan2(y, x) / rad) + 360) % 360) / 45) % 8];
}
const km = (m: number) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(1)} km`);

export function NightWatchView({ authMode, enabled }: { authMode?: 'pin' | 'open'; enabled?: boolean }) {
  const session = useSession();
  if (enabled === false) {
    return <Empty icon={<Moon size={28} />} title="Night watch is turned off on this server">Remove <code>RISKMAP_ENABLED=false</code> from the server settings to use it.</Empty>;
  }
  if (authMode === 'pin' && !session) {
    return (
      <Empty icon={<KeyRound size={28} />} title="Night watch is for forest staff">
        Sign in with the officer PIN (“Officer sign-in”, top right). The poaching risk map and tonight's spots are never shown publicly.
      </Empty>
    );
  }
  if (authMode !== 'open' && !session) return <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;
  return <NightWatchDesk />;
}

type AddMode = 'none' | 'box' | 'park';

function NightWatchDesk() {
  const { data, error, reload } = useLiveData<RiskSummary>(() => api.riskmap(), [], 30000);
  const [name, setName] = useState(() => { try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; } });
  useEffect(() => { try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ } }, [name]);
  const [me, setMe] = useState<Fix | null>(null);
  const [mode, setMode] = useState<AddMode>('none');
  const [corners, setCorners] = useState<[number, number][]>([]);
  const [parkAt, setParkAt] = useState<{ lat: number; lng: number } | null>(null);
  const [forestId, setForestId] = useState<string | null>(null);
  const heat = useHeatmaps(data);

  const forests = data?.forests ?? [];
  const current = forests.find((f) => f.forest.id === forestId) ?? forests[0] ?? null;

  const overlays = useMemo<MapOverlay[]>(() => forests.filter((f) => !f.forest.demo).flatMap((f) => f.parts.filter((p) => heat[p.id]).map((p) => ({
    id: p.id, url: heat[p.id].url, bounds: [[p.bbox.minLat, p.bbox.minLng], [p.bbox.maxLat, p.bbox.maxLng]] as [[number, number], [number, number]], opacity: 0.8,
  }))), [forests, heat]);
  const outlines = useMemo<MapPoly[]>(() => forests.filter((f) => f.forest.rings?.length).map((f) => ({
    id: `o_${f.forest.id}`, rings: f.forest.rings!, color: '#60a5fa', dashed: true, label: f.forest.name,
  })), [forests]);
  const rects = useMemo<MapRect[]>(() => forests.flatMap((f) => [
    ...(f.forest.rings?.length ? [] : [{ id: `b_${f.forest.id}`, bounds: [[f.forest.bbox.minLat, f.forest.bbox.minLng], [f.forest.bbox.maxLat, f.forest.bbox.maxLng]] as [[number, number], [number, number]], color: '#60a5fa', fillColor: null, weight: 1.5, label: f.forest.name }]),
    ...f.parts.filter((p) => p.state?.status !== 'ready' || (!heat[p.id] && !f.forest.demo)).map((p) => ({
      id: `p_${p.id}`, bounds: [[p.bbox.minLat, p.bbox.minLng], [p.bbox.maxLat, p.bbox.maxLng]] as [[number, number], [number, number]],
      color: p.state?.status === 'failed' ? '#ef4444' : '#fbbf24', fillColor: null, weight: 1, dashed: true,
      label: p.state?.status === 'failed' ? `Not mapped: ${p.state.error ?? 'failed'}` : 'Being mapped…',
    })),
  ]), [forests, heat]);
  const points = useMemo<MapPoint[]>(() => [
    ...forests.flatMap((f) => (f.ranking?.spots ?? []).slice(0, SPOTS_SHOWN).map((s) => ({
      id: s.id, lat: s.lat, lng: s.lng, radius: 6, color: pointsColor(s.points),
      label: `#${s.rank} · ${s.points} points · ${f.forest.name}`,
      detail: <SpotPopup spot={s} me={me} />,
    }))),
    ...(data?.triggers ?? []).map((t) => ({
      id: t.id, lat: t.coords.lat, lng: t.coords.lng, radius: 8, color: TRIGGER_COLOR[t.kind],
      label: `${TRIGGER_LABEL[t.kind]} · ${timeAgo(t.at)} · ${t.forestName}`,
    })),
  ], [forests, data?.triggers, me]);
  const draftBox = mode === 'box' && corners.length ? corners : null;
  // The map frames the forest chosen in "Tonight's top 1 %" (or your location before any forest exists)
  const fit = useMemo<[[number, number], [number, number]] | null>(() => {
    if (!current) return me ? boundsAround(me.lat, me.lng, AROUND_ME_KM * 2) : null;
    const b = current.forest.bbox;
    return [[b.minLat, b.minLng], [b.maxLat, b.maxLng]];
  }, [current?.forest.id, me ? 1 : 0]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (lat: number, lng: number) => {
    if (mode === 'box') setCorners((c) => (c.length >= 2 ? [[lat, lng]] : [...c, [lat, lng]]));
    if (mode === 'park') setParkAt({ lat, lng });
  };

  if (error && !data) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;

  const scored = forests.reduce((n, f) => n + (f.ranking?.scored ?? 0), 0);
  const target = forests.reduce((n, f) => n + (f.ranking?.target ?? 0), 0);
  const spots = forests.reduce((n, f) => n + (f.ranking?.spots.length ?? 0), 0);
  const mapping = forests.reduce((n, f) => n + f.parts.filter((p) => p.state?.status === 'queued' || p.state?.status === 'mapping').length, 0);
  const pct = `${Math.round(data.settings.topShare * 1000) / 10}%`;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold tracking-tight">Night watch</h1>
          <p className="text-sm text-white/50 max-w-3xl">
            Poaching risk map. Every 30 m cell of each forest gets points from terrain, water, canopy and access.
            At {data.settings.briefTime} every evening the top {pct} of each forest goes to the VanRakshak Telegram group, with map links.
            A heat signature at night or a radar change near those spots raises an alert at once.
          </p>
        </div>
        <label className="flex items-center gap-2 text-xs text-white/55">
          <Users size={13} /> You are
          <input className="input py-1.5 w-40 text-xs" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value.slice(0, 60))} />
        </label>
      </div>

      {data.settings.telegramSetup !== 'ok' && (
        <div role="status" className="rounded-xl border border-amber-400/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">{SETUP_TEXT[data.settings.telegramSetup]}</div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-3">
        <Stat label="Forests watched" icon={<Trees size={14} />} value={forests.length} hint={mapping ? `${mapping} part(s) being mapped` : `Up to ${data.settings.maxForests}`} />
        <Stat label="Cells scored" icon={<Layers size={14} />} value={scored.toLocaleString('en-IN')} hint="30 × 30 m, natural land only" />
        <Stat label={`Tonight's top ${pct}`} icon={<Crosshair size={14} />} value={spots} accent={spots ? '#dc2626' : undefined} hint="Spots (groups of touching cells)" />
        <Stat label="Cells at 80+" icon={<MapPin size={14} />} value={target.toLocaleString('en-IN')} hint="The blueprint's target line" />
        <Stat label="Alerts · 14 days" icon={<Flame size={14} />} value={data.triggers.length} accent={data.triggers.length ? '#f97316' : undefined} hint="Night heat or radar change near a top spot" />
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-5 gap-6">
        <Card className="xl:col-span-3" title="Map" icon={<MapPin size={16} />}
          subtitle={mode === 'box' ? 'Click two opposite corners of the forest' : mode === 'park' ? 'Click inside a national park or sanctuary' : 'Heat map of the points · dots are tonight\'s spots · orange/purple = alerts'}
          action={<LocateButton onFix={setMe} className="btn-secondary text-xs py-1.5" label={me ? 'Update my location' : 'Use my location'} />}>
          <div className="-mx-1">
            <MapView height={460} overlays={overlays} polygons={outlines} rectangles={rects} points={points} initialZoom={5} fit={fit}
              onPick={pick} crosshair={mode !== 'none'} draft={draftBox ? { mode: 'rect', points: draftBox } : null}
              you={me ? { lat: me.lat, lng: me.lng, accuracyM: me.accuracyM } : null} />
          </div>
          <Legend />
        </Card>
        <AddForestCard className="xl:col-span-2" mode={mode} setMode={(m) => { setMode(m); setCorners([]); setParkAt(null); }} corners={corners} parkAt={parkAt}
          me={me} name={name} maxParts={data.settings.maxParts} onDone={(id) => { setMode('none'); setCorners([]); setParkAt(null); setForestId(id); void reload(); }} />
      </div>

      {forests.length > 0 && (
        <div className="grid grid-cols-1 xl:grid-cols-5 gap-6">
          <TonightCard className="xl:col-span-3" forests={forests} current={current} onForest={setForestId} me={me} pct={pct} briefTime={data.settings.briefTime} />
          <ForestsCard className="xl:col-span-2" forests={forests} name={name} onChange={() => void reload()} />
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <TriggersCard triggers={data.triggers} me={me} />
        <RulesCard />
      </div>
    </div>
  );
}

/** Blob URLs of each mapped part's heat map (officer-only images), refreshed when a part is re-mapped. */
function useHeatmaps(data: RiskSummary | null): Record<string, { key: string; url: string }> {
  const [heat, setHeat] = useState<Record<string, { key: string; url: string }>>({});
  const loading = useRef(new Set<string>());
  useEffect(() => {
    const want = (data?.forests ?? []).flatMap((f) => f.parts.filter((p) => p.state?.mappedAt).map((p) => ({ id: p.id, key: `${p.id}:${p.state!.mappedAt}` })));
    for (const w of want) {
      if (heat[w.id]?.key === w.key || loading.current.has(w.key)) continue;
      loading.current.add(w.key);
      api.riskHeatmap(w.id).then((url) => setHeat((h) => {
        if (h[w.id]) URL.revokeObjectURL(h[w.id].url);
        return { ...h, [w.id]: { key: w.key, url } };
      })).catch(() => { /* the part stays outlined until the next refresh */ }).finally(() => loading.current.delete(w.key));
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { Object.values(heat).forEach((h) => URL.revokeObjectURL(h.url)); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return heat;
}

function Legend() {
  const steps: [string, number][] = [['100', 100], ['80+', 80], ['70', 70], ['50–60', 50], ['20–40', 30], ['0', 0]];
  return (
    <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-white/55">
      <span>Points:</span>
      {steps.map(([label, p]) => (
        <span key={label} className="inline-flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: p === 0 ? 'rgba(34,197,94,0.35)' : pointsColor(p) }} />{label}</span>
      ))}
      <span className="inline-flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: TRIGGER_COLOR.night_fire }} />Night heat</span>
      <span className="inline-flex items-center gap-1"><span className="inline-block h-2.5 w-2.5 rounded-full" style={{ background: TRIGGER_COLOR.radar_drop }} />Radar change</span>
    </div>
  );
}

function SpotPopup({ spot, me }: { spot: RiskSpot; me: Fix | null }) {
  return (
    <div className="text-xs space-y-1 min-w-[180px]">
      <p className="font-semibold">#{spot.rank} · {spot.points} points{spot.target ? ' · target (80+)' : ''}</p>
      <p>{coordText(spot)}{me ? ` · ${km(metresBetween(me, spot))} ${bearing(me, spot)} of you` : ''}</p>
      <p>{spot.reasons.join(' · ')}</p>
      <a href={mapLink(spot)} target="_blank" rel="noreferrer" className="underline">Open in Google Maps</a>
    </div>
  );
}

function AddForestCard({ className, mode, setMode, corners, parkAt, me, name, maxParts, onDone }: {
  className?: string; mode: AddMode; setMode: (m: AddMode) => void; corners: [number, number][]; parkAt: { lat: number; lng: number } | null;
  me: Fix | null; name: string; maxParts: number; onDone: (forestId: string) => void;
}) {
  const [forestName, setForestName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [parks, setParks] = useState<ProtectedAreaChoice[] | null>(null);
  const box: Bounds | null = corners.length === 2 ? boundsFromCorners(corners[0], corners[1]) : null;
  const size = box ? regionSize(box, 10.35) : null;

  useEffect(() => {
    if (mode !== 'park' || !parkAt) { setParks(null); return; }
    let cancelled = false;
    setParks(null); setErr(null);
    api.protectedAt(parkAt.lat, parkAt.lng).then((r) => { if (!cancelled) setParks(r.areas); }).catch((e) => { if (!cancelled) setErr((e as Error).message); });
    return () => { cancelled = true; };
  }, [mode, parkAt?.lat, parkAt?.lng]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<{ forest: { id: string } }>) => {
    setBusy(true); setErr(null);
    try { const r = await fn(); setForestName(''); onDone(r.forest.id); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  const aroundMe = () => {
    if (!me) return;
    const [[south, west], [north, east]] = boundsAround(me.lat, me.lng, AROUND_ME_KM);
    void run(() => api.addForestBox({ south, west, north, east }, forestName.trim() || `Around me (${me.lat.toFixed(3)}, ${me.lng.toFixed(3)})`, name || undefined));
  };

  return (
    <Card className={className} title="Add a forest" icon={<Plus size={16} />} subtitle="Mapped once, again every month; ranked every evening by itself">
      <div className="space-y-3 text-sm">
        <button className="btn-primary w-full justify-center" disabled={busy} onClick={() => void run(() => api.demoPark())}>
          <Sparkles size={14} />{busy ? 'Opening…' : 'Open Bandipur National Park'}
        </button>
        <p className="text-xs text-white/45">A ready-made map of 10 × 10 km around Bandipur, with 5 spots from high to lower risk. The first time takes about 30 seconds.</p>
        <input className="input w-full" placeholder="Name (optional), e.g. Bandipur east range" value={forestName} onChange={(e) => setForestName(e.target.value.slice(0, 80))} />
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <button className="btn-secondary justify-center" disabled={!me || busy} onClick={aroundMe} title={me ? '' : 'Press “Use my location” on the map first'}>
            <Navigation size={14} />Around me
          </button>
          <button className={`${mode === 'box' ? 'btn-primary' : 'btn-secondary'} justify-center`} onClick={() => setMode(mode === 'box' ? 'none' : 'box')}>Draw a box</button>
          <button className={`${mode === 'park' ? 'btn-primary' : 'btn-secondary'} justify-center`} onClick={() => setMode(mode === 'park' ? 'none' : 'park')}>Click a park</button>
        </div>
        <p className="text-xs text-white/45">
          {me ? `“Around me” maps ${AROUND_ME_KM} × ${AROUND_ME_KM} km centred on your location (±${Math.round(me.accuracyM)} m).` : '“Around me” needs your location: press “Use my location” above the map.'}
        </p>
        {mode === 'box' && (
          <div className="rounded-lg border border-white/10 bg-black/20 p-3 space-y-2">
            <p className="text-xs text-white/60">{corners.length === 0 ? 'Click the first corner on the map.' : corners.length === 1 ? 'Now click the opposite corner.' : `${size!.widthKm.toFixed(1)} × ${size!.heightKm.toFixed(1)} km · ${size!.tiles} part(s) of 10 km${size!.tiles > maxParts ? ` — the limit is ${maxParts}` : ''}`}</p>
            {box && size && size.tiles <= maxParts && (
              <button className="btn-primary w-full justify-center" disabled={busy} onClick={() => void run(() => api.addForestBox(box, forestName.trim() || undefined, name || undefined))}>
                {busy ? 'Adding…' : 'Map this box'}
              </button>
            )}
          </div>
        )}
        {mode === 'park' && (
          <div className="rounded-lg border border-white/10 bg-black/20 p-3 space-y-2">
            {!parkAt && <p className="text-xs text-white/60">Click inside the park or sanctuary on the map.</p>}
            {parkAt && !parks && !err && <p className="text-xs text-white/60">Looking up protected areas at {parkAt.lat.toFixed(4)}, {parkAt.lng.toFixed(4)}…</p>}
            {parks && parks.length === 0 && <p className="text-xs text-white/60">No national park or sanctuary here (World Database on Protected Areas). Draw a box instead.</p>}
            {parks?.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{p.name}</p>
                  <p className="text-xs text-white/50">{p.detail ?? 'Protected area'} · {p.widthKm} × {p.heightKm} km{p.parts ? ` · ${p.parts} part(s)` : ''}</p>
                  {p.tooBig && <p className="text-xs text-amber-300">{p.error}</p>}
                </div>
                {!p.tooBig && (
                  <button className="btn-primary text-xs" disabled={busy} onClick={() => void run(() => api.addForestPark({ id: p.id, lat: parkAt!.lat, lng: parkAt!.lng }, forestName.trim() || undefined, name || undefined))}>
                    {busy ? 'Adding…' : 'Map this'}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
        {err && <p className="text-xs text-red-300">{err}</p>}
        <p className="text-xs text-white/40">A 10 × 10 km part takes about 15–30 seconds. Parts are mapped one at a time.</p>
      </div>
    </Card>
  );
}

function TonightCard({ className, forests, current, onForest, me, pct, briefTime }: {
  className?: string; forests: RiskForestView[]; current: RiskForestView | null; onForest: (id: string) => void; me: Fix | null; pct: string; briefTime: string;
}) {
  const [nearest, setNearest] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const r = current?.ranking ?? null;
  const list = useMemo(() => {
    const spots = [...(r?.spots ?? [])];
    if (nearest && me) spots.sort((a, b) => metresBetween(me, a) - metresBetween(me, b));
    return spots.slice(0, SPOTS_SHOWN);
  }, [r, nearest, me]);
  const download = async () => {
    if (!current) return;
    setErr(null);
    try {
      const { blob, filename } = await api.spotsCsv(current.forest.id);
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = filename;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) { setErr((e as Error).message); }
  };
  return (
    <Card className={className} title={current?.forest.spotLevels ? 'Spots by risk level' : `Tonight's top ${pct}`} icon={<Crosshair size={16} />}
      subtitle={current?.forest.spotLevels ? 'From the highest risk down: the best spot at each points level' : `Sent to the VanRakshak group at ${briefTime}${current?.brief ? ` · ${current.brief.state === 'sent' ? `sent ${timeAgo(current.brief.at)}` : `not sent: ${current.brief.error ?? 'failed'} (retrying)`}` : ''}`}
      action={current ? <button className="btn-secondary text-xs py-1.5" onClick={() => void download()}><Download size={13} />CSV</button> : undefined}>
      <div className="space-y-3">
        <div className="flex flex-wrap gap-2">
          {forests.map((f) => (
            <button key={f.forest.id} onClick={() => onForest(f.forest.id)}
              className={`chip ${f.forest.id === current?.forest.id ? 'border-emerald-400/50 text-white' : 'text-white/60'}`}>{f.forest.name}</button>
          ))}
          <label className={`ml-auto flex items-center gap-1.5 text-xs ${me ? 'text-white/70' : 'text-white/35'}`} title={me ? '' : 'Press “Use my location” on the map first'}>
            <input type="checkbox" disabled={!me} checked={nearest && !!me} onChange={(e) => setNearest(e.target.checked)} />Nearest to me first
          </label>
        </div>
        {err && <p className="text-xs text-red-300">{err}</p>}
        {!r ? <p className="text-sm text-white/55">Not mapped yet. The list appears when the first part is done.</p> : (
          <>
            <p className="text-xs text-white/50">
              {current?.forest.spotLevels ? `${r.spots.length} spots, one at each risk level · ` : `${r.spots.length} spots · the top ${pct} of `}{r.scored.toLocaleString('en-IN')} cells{current?.forest.spotLevels ? ' scored' : ` (lowest ${r.cutoff} points)`} · {r.target.toLocaleString('en-IN')} cells reach 80+
              {r.partsReady < r.partsTotal ? ` · based on ${r.partsReady} of ${r.partsTotal} parts` : ''}
            </p>
            <ol className="space-y-2 max-h-[520px] overflow-y-auto pr-1">
              {list.map((s) => (
                <li key={s.id} className="rounded-lg border border-white/10 bg-black/20 p-3 text-sm">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-bold">#{s.rank}</span>
                    <span className="font-semibold" style={{ color: pointsColor(s.points) }}>{s.points} points</span>
                    {s.target && <span className="chip text-[10px] py-0 border-red-400/40 text-red-200">Target 80+</span>}
                    {s.triggerIds.length > 0 && <span className="chip text-[10px] py-0 border-orange-400/40 text-orange-200">Alert nearby</span>}
                    <span className="text-xs text-white/45">{s.areaHa} ha</span>
                    {me && <span className="ml-auto text-xs text-white/70 inline-flex items-center gap-1"><Navigation size={11} />{km(metresBetween(me, s))} {bearing(me, s)}</span>}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px]">
                    {pointsBreakdown(s).map((b) => (
                      <span key={b.factor} className={`rounded-md border px-1.5 py-0.5 ${b.points ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-100' : 'border-white/10 text-white/40'}`}>
                        {b.factor}: {b.detail} <b>+{b.points}</b>
                      </span>
                    ))}
                    <span className="rounded-md border border-red-400/30 bg-red-500/10 px-1.5 py-0.5 text-red-100">= <b>{s.points}</b> points</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-3 text-xs">
                    <button className="font-mono text-white/80 hover:text-white" title="Copy" onClick={() => void navigator.clipboard?.writeText(coordText(s))}>{coordText(s)}</button>
                    <a className="text-emerald-300 underline" href={mapLink(s)} target="_blank" rel="noreferrer">Map</a>
                  </div>
                </li>
              ))}
            </ol>
            {r.spots.length > list.length && <p className="text-xs text-white/45">{r.spots.length - list.length} more in the CSV.</p>}
          </>
        )}
      </div>
    </Card>
  );
}

function ForestsCard({ className, forests, name, onChange }: { className?: string; forests: RiskForestView[]; name: string; onChange: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const act = async (id: string, fn: () => Promise<unknown>) => { setBusy(id); try { await fn(); onChange(); } finally { setBusy(null); } };
  return (
    <Card className={className} title="Forests" icon={<Trees size={16} />} subtitle="What each map was made from">
      <ul className="space-y-3">
        {forests.map((f) => {
          const ready = f.parts.filter((p) => p.state?.status === 'ready').length;
          const failed = f.parts.filter((p) => p.state?.status === 'failed');
          const s = f.parts.find((p) => p.state?.sources)?.state?.sources;
          const last = f.parts.map((p) => p.state?.mappedAt).filter(Boolean).sort().pop();
          return (
            <li key={f.forest.id} className="rounded-lg border border-white/10 bg-black/20 p-3 text-sm space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold min-w-0">{f.forest.name}</span>
                <span className="text-xs text-white/45">{f.forest.demo ? f.forest.detail : f.forest.kind === 'protected_area' ? (f.forest.detail ?? 'Protected area') : 'Drawn box'}</span>
              </div>
              <p className="text-xs text-white/60">
                {ready} of {f.parts.length} part(s) mapped{last ? ` · last ${timeAgo(last)}` : ''}
                {failed.length > 0 && <span className="text-red-300"> · {failed.length} failed: {failed[0].state?.error}</span>}
              </p>
              {s && (
                <p className="text-xs text-white/45">
                  {s.dem ?? 'No elevation'} · {s.sentinel2 ? `Sentinel-2 ${s.sentinel2.date} (${Math.round(s.sentinel2.clearShare * 100)}% clear)` : 'no Sentinel-2'} · {s.worldcover ?? 'no WorldCover'} · {s.osm?.ok ? `OSM ${s.osm.roads} roads, ${s.osm.villages} villages` : 'OSM unavailable'}
                </p>
              )}
              {s?.notes?.map((n) => <p key={n} className="text-xs text-amber-200/80">{n}</p>)}
              {!f.forest.demo && <SatelliteChecks f={f} />}
              <div className="flex flex-wrap gap-2 pt-1">
                <button className="btn-secondary text-xs py-1" disabled={busy === f.forest.id} onClick={() => void act(f.forest.id, () => api.remapForest(f.forest.id))}><RefreshCw size={12} />Map again</button>
                <button className="btn-secondary text-xs py-1 text-red-200" disabled={busy === f.forest.id}
                  onClick={() => { if (confirm(`Stop watching ${f.forest.name}?`)) void act(f.forest.id, () => api.removeForest(f.forest.id, name || undefined)); }}><Trash2 size={12} />Remove</button>
              </div>
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

const NOTICE_TEXT = { off: 'Telegram off', sending: 'Sending to Telegram…', sent: 'Sent to the VanRakshak group', failed: 'Telegram failed (retrying)' } as const;

function TriggersCard({ triggers, me }: { triggers: RiskTrigger[]; me: Fix | null }) {
  return (
    <Card title="Alerts near the top spots" icon={<Flame size={16} />} subtitle="Last 14 days · NASA FIRMS night heat and Sentinel-1 radar changes">
      {triggers.length === 0 ? <p className="text-sm text-white/55">None yet. Checked every hour (night heat) and every new radar pass.</p> : (
        <ul className="space-y-2">
          {triggers.map((t) => (
            <li key={t.id} className="rounded-lg border border-white/10 bg-black/20 p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                {t.kind === 'night_fire' ? <Flame size={14} style={{ color: TRIGGER_COLOR.night_fire }} /> : <Radar size={14} style={{ color: TRIGGER_COLOR.radar_drop }} />}
                <span className="font-semibold">{TRIGGER_LABEL[t.kind]}</span>
                <span className="text-xs text-white/50">{t.forestName} · {timeAgo(t.at)}</span>
                {me && <span className="ml-auto text-xs text-white/70">{km(metresBetween(me, t.coords))} {bearing(me, t.coords)}</span>}
              </div>
              <p className="text-xs text-white/65 mt-1">
                {t.fire ? `${t.fire.satellites.join(' + ')} · ${t.fire.detections} detection(s)${t.fire.frpMw !== null ? ` · ${t.fire.frpMw} MW` : ''}` : ''}
                {t.radar ? `Radar fell ${t.radar.dropDb} dB over ${t.radar.areaHa} ha (${t.radar.referenceDate} → ${t.radar.latestDate})` : ''}
                {` · ${km(t.nearest.distanceM)} from a top spot (${t.nearest.points} points)`}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs">
                <span className="font-mono">{coordText(t.coords)}</span>
                <a className="text-emerald-300 underline" href={mapLink(t.coords)} target="_blank" rel="noreferrer">Map</a>
                <span className={`inline-flex items-center gap-1 ${t.notice?.state === 'failed' ? 'text-amber-300' : 'text-white/50'}`}><Send size={11} />{NOTICE_TEXT[t.notice?.state ?? 'off']}</span>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function RulesCard() {
  return (
    <Card title="How the points work" icon={<Layers size={16} />} subtitle="The blueprint's four rules, on every 30 m cell">
      <ul className="text-sm space-y-1 list-disc pl-5 text-white/75">
        {RULES_LEGEND.map((r) => <li key={r}>{r}</li>)}
      </ul>
      <p className="text-xs text-white/55 mt-3">
        Tonight's list is the top {Math.round(0.01 * 1000) / 10}% of each forest's cells, even when some have fewer than {RISK_RULES.targetPoints} points.
        Ties go to cells near an alert, then 100–500 m from water and 2–5 km from a road or the forest edge (the blueprint's camp ranges), then denser canopy.
      </p>
      <p className="text-xs text-white/45 mt-2">{HONESTY_LINE}</p>
      <ul className="text-xs text-white/40 mt-2 space-y-0.5 list-disc pl-5">
        <li>Data: Copernicus DEM 30 m, Sentinel-2 (NDVI, NDWI), ESA WorldCover, OpenStreetMap, NASA FIRMS, Sentinel-1.</li>
        <li>The elevation model is a surface model: in thick forest a large clearing can look like a dip.</li>
        <li>Canopy % drops in the leaf-off season; streams traced from the terrain are approximate.</li>
      </ul>
    </Card>
  );
}

/** The two live satellite checks of a forest, in plain words: what was looked at, when, and what came of it. */
function SatelliteChecks({ f }: { f: RiskForestView }) {
  const fc = f.firms;
  const radar = f.parts.map((p) => p.state?.radar).filter(Boolean).sort((a, b) => (b!.checkedAt ?? '').localeCompare(a!.checkedAt ?? ''))[0];
  const changes = f.parts.reduce((n, p) => n + (p.state?.radar?.changes ?? 0), 0);
  return (
    <div className="text-xs space-y-0.5 pt-1">
      <p className={fc?.error ? 'text-amber-300' : 'text-white/55'}>
        <Flame size={11} className="inline align-[-1px] mr-1" style={{ color: TRIGGER_COLOR.night_fire }} />
        Night heat (NASA FIRMS, hourly):{' '}
        {!fc ? 'not checked yet' : fc.error ? `NASA refused the check: ${fc.error}` : `checked ${timeAgo(fc.at)} · ${fc.detections} fire pixel(s) in 2 days, ${fc.night} at night, ${fc.alerts} near a top spot`}
      </p>
      <p className={radar?.error ? 'text-white/45' : 'text-white/55'}>
        <Radar size={11} className="inline align-[-1px] mr-1" style={{ color: TRIGGER_COLOR.radar_drop }} />
        Radar (Sentinel-1, each new pass):{' '}
        {!radar ? 'not checked yet' : radar.latestDate ? `pass of ${radar.latestDate} vs ${radar.referenceDate} · ${radar.error ? radar.error : `${changes} change(s) near top spots`}` : radar.error}
      </p>
    </div>
  );
}
