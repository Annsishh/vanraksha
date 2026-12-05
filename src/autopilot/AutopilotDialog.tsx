import { useEffect, useMemo, useState } from 'react';
import { Bot, Loader2, MapPinned, Play, Search, ShieldAlert, X } from 'lucide-react';
import { api, type AutopilotPlan, type AutopilotTarget, type DistrictSummary } from '../lib/api';
import { MapView } from '../components/MapView';
import { matchDistricts, outlineBounds, planLine } from './helpers';

// ---------------------------------------------------------------------------
// Autopilot popup (Scan page): pick a state and a district — no coordinates —
// preview what will be screened, then start. The run opens in the region view.
// ---------------------------------------------------------------------------

/** Pseudo-state for uploaded monitoring areas (divisions / ranges). */
const UPLOADED = 'Uploaded boundary';
const targetOf = (d: DistrictSummary): AutopilotTarget =>
  d.id.startsWith('boundary:') ? { boundaryId: d.id.slice('boundary:'.length) } : { districtId: d.id };

export function AutopilotDialog({ onClose, onStarted }: { onClose: () => void; onStarted: (regionId: string) => void }) {
  const [states, setStates] = useState<{ name: string; districts: number }[] | null>(null);
  const [state, setState] = useState<string | null>(null);
  const [districts, setDistricts] = useState<DistrictSummary[]>([]);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<DistrictSummary | null>(null);
  const [plan, setPlan] = useState<AutopilotPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Autopilot ON: re-screen the district whenever a new Sentinel-2 image covers it. */
  const [keepWatching, setKeepWatching] = useState(true);

  /** Uploaded divisions / ranges (Boundaries → "Monitoring area"), shown as an extra "state". */
  const [areas, setAreas] = useState<DistrictSummary[]>([]);
  useEffect(() => {
    api.districtStates().then((s) => { setStates(s); if (s.length) setState(s[0].name); }).catch((e) => setError(e.message));
    api.boundaries().then((bs) => setAreas(bs.filter((b) => b.kind === 'monitoring_area')
      .map((b) => ({ id: `boundary:${b.id}`, name: b.name, state: UPLOADED, bbox: b.bbox })))).catch(() => {});
  }, []);
  useEffect(() => {
    if (!state) return;
    setDistricts([]); setPicked(null); setPlan(null); setQuery('');
    if (state === UPLOADED) { setDistricts(areas); return; }
    api.districts(state).then(setDistricts).catch((e) => setError(e.message));
  }, [state]);
  useEffect(() => {
    if (!picked) return;
    let live = true;
    setPlan(null); setPlanning(true); setError(null);
    api.autopilotPlan(targetOf(picked))
      .then((p) => { if (live) setPlan(p); })
      .catch((e) => { if (live) setError(e.message); })
      .finally(() => { if (live) setPlanning(false); });
    return () => { live = false; };
  }, [picked?.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const shown = useMemo(() => matchDistricts(districts, query), [districts, query]);
  const fit = plan ? outlineBounds(plan.outline) : picked ? [[picked.bbox.minLat, picked.bbox.minLng], [picked.bbox.maxLat, picked.bbox.maxLng]] as [[number, number], [number, number]] : null;

  const start = async () => {
    if (!picked) return;
    setStarting(true); setError(null);
    try {
      const { region } = await api.autopilotStart(targetOf(picked), keepWatching);
      onStarted(region.id);
    } catch (e) {
      const msg = (e as Error).message;
      setError(/sign-in/i.test(msg) ? 'Officer sign-in needed to start Autopilot — it can queue up to 1,500 tiles. Use “Officer sign-in” at the top right.' : msg);
    } finally { setStarting(false); }
  };

  return (
    <div className="fixed inset-0 z-[1100] bg-black/70 backdrop-blur-sm flex items-center justify-center p-3" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label="Autopilot" className="w-full max-w-4xl max-h-[calc(100vh-1.5rem)] overflow-y-auto rounded-2xl border border-white/10 bg-[#0c110d] shadow-2xl">
        <div className="flex items-center gap-3 px-5 py-4 border-b border-white/10">
          <div className="h-9 w-9 rounded-lg bg-emerald-500/15 grid place-items-center"><Bot size={18} className="text-emerald-300" /></div>
          <div className="min-w-0">
            <h2 className="font-semibold">Autopilot — watch a whole district</h2>
            <p className="text-xs text-white/55">No coordinates: pick a district. Every forest tile in it is screened; suspicious tiles get a full scan.</p>
          </div>
          <button className="ml-auto text-white/50 hover:text-white" onClick={onClose} aria-label="Close"><X size={18} /></button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-5 gap-5 p-4 md:p-5">
          <div className="md:col-span-2 space-y-3 min-w-0">
            <div>
              <p className="text-[11px] uppercase tracking-wider text-white/50 mb-1.5">State</p>
              <div className="flex flex-wrap gap-1.5">
                {states === null && <span className="text-xs text-white/50">Loading…</span>}
                {[...(states ?? []), ...(areas.length ? [{ name: UPLOADED, districts: areas.length }] : [])].map((s) => (
                  <button key={s.name} onClick={() => setState(s.name)}
                    className={`rounded-lg px-3 py-1.5 text-sm border ${state === s.name ? 'border-emerald-400/50 bg-emerald-500/15 text-emerald-100' : 'border-white/10 text-white/70 hover:bg-white/5'}`}>
                    {s.name} <span className="text-white/40 text-xs">{s.districts}</span>
                  </button>
                ))}
              </div>
            </div>
            <label className="block">
              <span className="text-[11px] uppercase tracking-wider text-white/50">District</span>
              <span className="relative block mt-1.5">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-white/40" />
                <input className="input pl-8" placeholder="Search, e.g. Ballari or Kodagu" value={query} onChange={(e) => setQuery(e.target.value)} />
              </span>
            </label>
            <ul className="max-h-64 overflow-y-auto rounded-lg border border-white/10 divide-y divide-white/5">
              {shown.map((d) => (
                <li key={d.id}>
                  <button onClick={() => setPicked(d)}
                    className={`w-full text-left px-3 py-2 text-sm flex items-center gap-2 ${picked?.id === d.id ? 'bg-emerald-500/15 text-emerald-100' : 'hover:bg-white/5'}`}>
                    <MapPinned size={13} className="text-white/40 shrink-0" />{d.name}
                  </button>
                </li>
              ))}
              {state && !shown.length && <li className="px-3 py-2 text-xs text-white/50">{districts.length ? 'No district matches' : 'Loading districts…'}</li>}
            </ul>
            <p className="text-[10px] text-white/40">District outlines: geoBoundaries (LGD, ODbL). Indicative only. Upload a division or range under Boundaries → “Monitoring area”.</p>
          </div>

          <div className="md:col-span-3 space-y-3 min-w-0">
            <MapView height={300} initialZoom={5} fit={fit}
              polygons={plan ? [{ id: 'district', rings: plan.outline, color: '#fbbf24', label: `${plan.district.name}, ${plan.district.state}` }] : []} />
            {!picked && <p className="text-sm text-white/55">Pick a district to see how much of it is forest and how long a run takes.</p>}
            {planning && <p className="text-sm text-white/65 flex items-center gap-2"><Loader2 size={14} className="animate-spin" />Planning — reading ESA WorldCover for {picked?.name}…</p>}
            {plan && (
              <div className="space-y-2">
                <p className="text-base font-semibold">{[plan.district.name, plan.district.state].filter(Boolean).join(', ')}</p>
                <p className="text-sm text-white/75">{planLine(plan)}</p>
                <p className="text-xs text-white/50">
                  Forest mask: {plan.landcover} (tiles with ≥ {Math.round(plan.minForest * 100)}% tree cover). Each tile is compared with the same season last year on Sentinel-2;
                  tiles that lost more than 1 ha get a full scan — radar, legal check, report and alerts.
                </p>
              </div>
            )}
            {error && <p className="text-sm text-red-300 flex gap-1.5"><ShieldAlert size={15} className="shrink-0 mt-0.5" />{error}</p>}
            <label className="flex items-start gap-2 text-sm text-white/75 cursor-pointer">
              <input type="checkbox" className="accent-emerald-500 mt-1" checked={keepWatching} onChange={(e) => setKeepWatching(e.target.checked)} />
              <span><b>Keep watching (Autopilot ON)</b> — screen the district again whenever a new Sentinel-2 image covers it (checked every hour, only the tiles under the new image).</span>
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button className="btn-secondary" onClick={onClose}>Cancel</button>
              <button className="btn-primary px-4" disabled={!plan || starting} onClick={start}>
                {starting ? <Loader2 size={15} className="animate-spin" /> : <Play size={15} />} Start Autopilot
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
