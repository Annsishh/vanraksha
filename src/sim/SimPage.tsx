import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, Axe, Bell, CheckCircle2, CloudRain, ExternalLink, Flame, FlaskConical, Footprints, Hand, Info, Loader2, Pickaxe, RotateCcw, Route, Satellite, ShieldAlert, TreePine, Trees,
  Volume2, VolumeX, X,
} from 'lucide-react';
import { encodeCells, fromWireEvent, lossHa, simDate, world0Of, worldAt, type SimPassSummary, type SimSessionInfo, type SimTool } from '../../backend/sim/model';
import { api, type AreaRecord, type Health } from '../lib/api';
import { useSession } from '../lib/auth';
import { useLiveEvent } from '../lib/live';
import { OfficerButton } from '../components/Verify';
import { BrushRing, FALL_MS, ForestScene, SatellitePass, type GroundPointer } from './ForestScene';
import { SimSound } from './sound';
import { fpsFrom } from './walk';
import { PASS_ANIM_MS, stageList, stageState } from './pass_anim';
import { treeLayout } from './geometry';
import { simApi, savedSessionId, saveSessionId, SimApiError } from './api';
import {
  BRUSH_MAX_M, BRUSH_MIN_M, BRUSH_TOOLS, PRIORITY_STYLE, ROAD_RADIUS_M, TOOLS, TOOL_INFO,
  belowDetection, clampBrush, cutStats, deliveryText, toolCells, toolForKey, withLocalTool, type Tool,
} from './tools';

const TOOL_ICON: Record<Tool, React.ComponentType<{ size?: number }>> = {
  look: Hand, chainsaw: Axe, clearfell: Trees, mining: Pickaxe, fire: Flame, road: Route,
};

// ---------------------------------------------------------------------------
// #/sim — the 3D forest simulator. Clearly labelled SIMULATION: the forest is
// simulated, the satellite analysis that judges it is the real pipeline.
//
//   1. Clear-fell trees with the brush (left-drag; right-drag turns the view)
//   2. "Satellite pass": the cut forest becomes synthetic Sentinel-2/1 data and
//      runs through processMonitoringJob — the same code as a real scan
//   3. The verdict and the [SIMULATION] alerts appear; deliveries stream in live
// ---------------------------------------------------------------------------

type LoadState = { kind: 'loading' } | { kind: 'off' } | { kind: 'signin' } | { kind: 'error'; message: string } | { kind: 'ready' };
const MUTE_KEY = 'vanrakshak.sim.muted';
type Delivery = { channel: string; ok: boolean; detail?: string };

export default function SimPage({ navigate }: { navigate: (hash: string) => void }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [session, setSession] = useState<SimSessionInfo | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [tool, setTool] = useState<Tool>('clearfell');
  const [radius, setRadius] = useState(40);
  const [cursor, setCursor] = useState<{ x: number; z: number } | null>(null);
  /** Cells of the stroke being painted (shown at once, sent on release). */
  const [stroke, setStroke] = useState<number[]>([]);
  const [saving, setSaving] = useState(0);
  const [passing, setPassing] = useState(false);
  /** Monsoon pass: no clear optical image — only Sentinel-1 radar sees the ground. */
  const [cloudy, setCloudy] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [result, setResult] = useState<SimPassSummary | null>(null);
  /** The pipeline's own record of the last pass (the images it compared, its change map). */
  const [record, setRecord] = useState<AreaRecord | null>(null);
  const [deliveries, setDeliveries] = useState<Record<string, Delivery[] | undefined>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const officer = useSession();
  const painting = useRef(false);
  const strokeRef = useRef<Set<number>>(new Set());
  /** The tool of the stroke being painted (fixed for the whole drag). */
  const strokeTool = useRef<SimTool>('clearfell');
  /** Chainsawed trees still falling (cell → start), animated by the scene. */
  const falling = useRef(new Map<number, number>()).current;
  /** Last pointer position of the stroke: fast drags are filled in along the path. */
  const lastPoint = useRef<{ x: number; z: number } | null>(null);
  const sound = useMemo(() => new SimSound(), []);
  const [muted, setMuted] = useState(() => { try { return localStorage.getItem(MUTE_KEY) === '1'; } catch { return false; } });
  useEffect(() => { sound.setMuted(muted); try { localStorage.setItem(MUTE_KEY, muted ? '1' : '0'); } catch { /* storage blocked */ } }, [muted]);
  /** Walk among the trees (pointer lock + WASD). */
  const [walk, setWalk] = useState(false);
  /** Frame-rate meter (key F): checks the 60 fps target on the demo laptop. */
  const [showFps, setShowFps] = useState(false);
  const [fps, setFps] = useState(0);
  useEffect(() => {
    if (!showFps) return;
    let raf = 0, shown = performance.now();
    const times: number[] = [];
    const tick = (t: number) => {
      times.push(t);
      while (times.length && t - times[0] > 1000) times.shift();
      if (t - shown > 500) { setFps(fpsFrom(times)); shown = t; }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [showFps]);

  useEffect(() => { api.health().then(setHealth).catch(() => {}); }, []);

  // Resume the last session on this browser, or start one
  useEffect(() => {
    let live = true;
    (async () => {
      try { await simApi.config(); } catch (e) {
        if (live) setState((e as SimApiError).status === 404 ? { kind: 'off' } : { kind: 'error', message: (e as Error).message });
        return;
      }
      const id = savedSessionId();
      if (id) {
        try {
          const s = await simApi.get(id);
          if (live) { setSession(s); setResult(s.passes[s.passes.length - 1] ?? null); setState({ kind: 'ready' }); }
          return;
        } catch { /* expired or from another server: start a new one */ }
      }
      try {
        // "Real forest": the newest clear Sentinel-2 image of the tile decides where the trees stand
        const s = await simApi.create({ seedFromReal: true });
        saveSessionId(s.id);
        if (live) { setSession(s); setState({ kind: 'ready' }); }
      } catch (e) {
        if (live) setState((e as SimApiError).status === 401 ? { kind: 'signin' } : { kind: 'error', message: (e as Error).message });
      }
    })();
    return () => { live = false; };
  }, [officer?.token]);

  const world0 = useMemo(() => (session ? world0Of(session) : null), [session?.seed, session?.forestMask]);
  const layout = useMemo(() => (world0 && session ? treeLayout(world0, session.seed) : []), [world0]);
  /** Where the forest came from (real Sentinel-2 or synthetic). */
  const forestSource = session?.realTile
    ? `Trees placed from Sentinel-2 of ${session.realTile.date} (${Math.round(session.realTile.forestShare * 100)}% forest)`
    : session?.seedNote ?? 'Synthetic forest';
  // The forest now: every cut so far (cuts happen the day after the last pass) + the stroke being painted
  const saved = useMemo(
    () => (session && world0 ? worldAt(world0, session.events.map(fromWireEvent), session.clockDay + 1) : null),
    [session, world0],
  );
  const world = useMemo(() => (saved ? withLocalTool(saved, strokeTool.current, stroke) : null), [saved, stroke]);
  const byType = world0 && world ? lossHa(world0, world).byType : null;
  const lastPass = session?.passes[session.passes.length - 1];
  const stats = world0 && world ? cutStats(world0, world, lastPass) : null;
  const strictPa = session?.protectedAreas.find((p) => p.strict);

  // Live: pipeline stages of this pass, and alert deliveries as the notifier sends them
  useLiveEvent(['scan', 'alert', 'delivery'], (e) => {
    if (!session) return;
    if (e.type === 'scan' && e.aoi_id === session.aoi_id && e.progress) setStage(e.progress.stage);
    if (e.type === 'alert' && e.alert.aoi_id === session.aoi_id) {
      setDeliveries((d) => ({ ...d, [e.alert.id]: e.alert.deliveries ?? d[e.alert.id] })); // unset = still sending
    }
    // Alerts go live before the channels finish; results follow as `delivery`
    if (e.type === 'delivery') setDeliveries((d) => (e.alertId in d ? { ...d, [e.alertId]: e.deliveries } : d));
  });

  const fail = (e: unknown) => {
    const err = e as SimApiError;
    setNotice(err.status === 401 ? 'Officer sign-in needed — use “Officer sign-in” at the top right.' : err.message);
  };

  // ── painting ─────────────────────────────────────────────────────────────
  const addAt = useCallback((x: number, z: number) => {
    if (!saved) return;
    const before = strokeRef.current.size;
    const t = strokeTool.current;
    // Pointer events arrive every few tens of metres on a fast drag: paint every few metres along the path
    // so a road is one continuous strip, not a dotted line (the chainsaw takes one tree per click)
    const from = t === 'chainsaw' ? null : lastPoint.current;
    const steps = from ? Math.max(1, Math.ceil(Math.hypot(x - from.x, z - from.z) / 4)) : 1;
    for (let k = 1; k <= steps; k++) {
      const px = from ? from.x + ((x - from.x) * k) / steps : x, pz = from ? from.z + ((z - from.z) * k) / steps : z;
      for (const i of toolCells(t, saved, px, pz, radius)) {
        if (strokeRef.current.has(i)) continue;
        strokeRef.current.add(i);
        if (t === 'chainsaw') { falling.set(i, performance.now()); sound.treeFall(FALL_MS); }
      }
    }
    lastPoint.current = { x, z };
    if (strokeRef.current.size !== before) setStroke([...strokeRef.current]);
  }, [saved, radius]);

  const endStroke = useCallback(async () => {
    if (!painting.current) return;
    painting.current = false;
    // The chainsaw buzz lingers a moment after the click; machinery and fire stop with the stroke
    if (strokeTool.current === 'chainsaw') setTimeout(() => sound.toolStop(), 500); else sound.toolStop();
    const cells = [...strokeRef.current];
    if (!cells.length || !session) return;
    setSaving((n) => n + 1);
    try {
      const { session: next } = await simApi.cut(session.id, strokeTool.current, encodeCells(cells));
      setSession(next);
    } catch (e) { fail(e); } finally {
      strokeRef.current = new Set();
      setStroke([]);
      setSaving((n) => n - 1);
    }
  }, [session]);

  const pointer: GroundPointer = {
    onDown: (p, e) => {
      if (tool === 'look' || e.button !== 0 || passing) return;
      e.stopPropagation();
      painting.current = true;
      strokeTool.current = tool;
      strokeRef.current = new Set();
      lastPoint.current = null;
      sound.toolStart(tool);
      addAt(p.x, p.z);
    },
    onMove: (p) => {
      setCursor({ x: p.x, z: p.z });
      if (painting.current) addAt(p.x, p.z);
    },
    onUp: () => { void endStroke(); },
    onLeave: () => { setCursor(null); void endStroke(); },
  };
  useEffect(() => {
    const up = () => { void endStroke(); };
    window.addEventListener('pointerup', up);
    return () => window.removeEventListener('pointerup', up);
  }, [endStroke]);

  // Hotkeys: 1–6 tools, P satellite pass, [ ] brush size
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.metaKey || e.ctrlKey) return;
      const t = toolForKey(e.key);
      if (t) { setTool(t); return; }
      // (W/A/S/D and Shift are bound only to walking, so no clash here)
      if (e.key === 'p' || e.key === 'P') void runPass();
      if (e.key === 'v' || e.key === 'V') setWalk((w) => !w);
      if (e.key === 'm' || e.key === 'M') setMuted((m) => !m);
      if (e.key === 'f' || e.key === 'F') setShowFps((s) => !s);
      if (e.key === '[') setRadius((r) => clampBrush(r - 5));
      if (e.key === ']') setRadius((r) => clampBrush(r + 5));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  // ── satellite pass ───────────────────────────────────────────────────────
  const runPass = async () => {
    if (!session || passing) return;
    setPassing(true); setStage(null); setNotice(null); setResult(null);
    setWalk(false);
    sound.passPing();
    try {
      // With context cached a pass takes ~1 s: keep the satellite on screen for one full crossing
      const [{ summary, session: next }] = await Promise.all([
        simApi.pass(session.id, cloudy),
        new Promise((r) => setTimeout(r, PASS_ANIM_MS)),
      ]);
      setSession(next);
      setResult(summary);
      api.history(next.aoi_id).then(setRecord).catch(() => setRecord(null));
      if (summary.status === 'failed') setNotice(`The pipeline could not finish: ${summary.error ?? 'unknown error'}`);
    } catch (e) { fail(e); } finally { setPassing(false); setStage(null); }
  };

  const reset = async () => {
    if (!session) return;
    try {
      const fresh = await simApi.reset(session.id);
      saveSessionId(fresh.id);
      setSession(fresh); setResult(null); setRecord(null); setDeliveries({}); setNotice(null);
    } catch (e) { fail(e); }
  };

  return (
    <div className="h-screen w-screen flex flex-col bg-[#070a08] text-white overflow-hidden select-none">
      <header className="h-14 shrink-0 border-b border-white/10 bg-[#0b100c] px-3 md:px-5 flex items-center gap-3 z-10">
        <button onClick={() => navigate('#/app/scan')} className="flex items-center gap-1.5 text-white/60 hover:text-white text-sm shrink-0">
          <ArrowLeft size={16} /><span className="hidden sm:inline">VanRakshak</span>
        </button>
        <span className="flex items-center gap-1.5 rounded-md bg-amber-400 text-black text-[11px] font-bold tracking-wider px-2 py-1 shrink-0">
          <FlaskConical size={13} /> SIMULATION
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-tight truncate">{session?.name ?? 'Forest simulator'}</p>
          <p className="text-[11px] text-white/55 truncate">
            {session ? `${session.coords.lat.toFixed(3)}, ${session.coords.lng.toFixed(3)} · 1.28 km tile` : 'Simulated forest · real satellite analysis'}
          </p>
        </div>
        <div className="ml-auto shrink-0 flex items-center gap-2">
          <button className="chip" onClick={() => setMuted((m) => !m)} aria-label={muted ? 'Sound on' : 'Mute'} title={muted ? 'Sound on (M)' : 'Mute (M)'}>
            {muted ? <VolumeX size={12} /> : <Volume2 size={12} />}<span className="hidden sm:inline">{muted ? 'Muted' : 'Sound'}</span>
          </button>
          <OfficerButton mode={health?.auth} />
        </div>
      </header>

      <main className="relative flex-1 min-h-0">
        {state.kind === 'ready' && world && (
          <ForestScene world={world} world0={world0 ?? undefined} groundUrl={session?.realTile ? simApi.groundUrl(session.id) : undefined}
            layout={layout} falling={falling} pointer={walk ? undefined : pointer} painting={!walk && tool !== 'look'}
            walk={walk} onWalkExit={() => setWalk(false)} cloudy={cloudy}>
            {tool !== 'look' && !passing && !walk && (
              <BrushRing at={cursor} active={stroke.length > 0}
                radius={tool === 'chainsaw' ? 6 : tool === 'road' ? ROAD_RADIUS_M : radius} />
            )}
            <SatellitePass active={passing} />
          </ForestScene>
        )}

        {state.kind === 'ready' && session && stats && (
          <>
            {/* HUD */}
            <div className="absolute top-3 left-3 w-[min(320px,calc(100vw-1.5rem))] rounded-xl bg-[#0c110d]/90 border border-white/10 p-3.5 space-y-2.5 shadow-2xl">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-[11px] uppercase tracking-wider text-white/50">Canopy cut</span>
                <span className="text-[11px] text-white/50">sim day {session.clockDay} · {simDate(session.startDate, session.clockDay)}</span>
              </div>
              <p className="text-3xl font-bold tabular-nums leading-none">{stats.totalHa.toFixed(2)} <span className="text-base font-medium text-white/60">ha</span></p>
              <p className="text-xs text-white/60">
                {stats.sinceLastPassHa > 0.004 ? <><b className="text-amber-200">{stats.sinceLastPassHa.toFixed(2)} ha</b> since the last satellite pass</> : 'Nothing new since the last satellite pass'}
                {saving > 0 && ' · saving…'}
              </p>
              {tool === 'chainsaw' && (
                <p className="text-[11px] text-sky-200/80 flex gap-1.5"><Info size={12} className="shrink-0 mt-0.5" />One tree is a fraction of one 10 m satellite pixel — Sentinel-2 needs roughly 0.3 ha of clearing to see it.</p>
              )}
              {byType && stats.totalHa > 0 && (
                <div className="flex flex-wrap gap-1.5 text-[11px]">
                  {([['felled', 'felled', '#b08a5a'], ['bare', 'mine pit', '#e76624'], ['water', 'flooded pit', '#338ced'], ['burned', 'burnt', '#e24d8b'], ['road', 'road', '#9887ef']] as const)
                    .filter(([k]) => byType[k] > 0.004)
                    .map(([k, label, color]) => (
                      <span key={k} className="rounded-md border border-white/10 px-1.5 py-0.5 flex items-center gap-1">
                        <span className="h-2 w-2 rounded-sm" style={{ background: color }} />{byType[k].toFixed(2)} ha {label}
                      </span>
                    ))}
                </div>
              )}
              <p className="text-[11px] text-white/45">{forestSource}</p>
              <div className={`rounded-lg px-2.5 py-2 text-xs flex gap-2 ${strictPa ? 'bg-red-500/10 border border-red-400/30 text-red-100' : 'bg-white/5 border border-white/10 text-white/65'}`}>
                <ShieldAlert size={14} className="shrink-0 mt-0.5" />
                {strictPa
                  ? <span>Inside <b>{strictPa.name}</b> ({strictPa.kind}) — strictly protected. Any clearing here is a legal matter.</span>
                  : <span>No strictly protected area recorded at this spot (WDPA).</span>}
              </div>
            </div>

            {walk && (
              <>
                <div className="absolute inset-0 grid place-items-center pointer-events-none">
                  <div className="w-4 h-4 rounded-full border-2 border-white/80" />
                </div>
                <div className="absolute top-3 left-1/2 -translate-x-1/2 rounded-lg bg-[#0c110d]/90 border border-white/10 px-3 py-2 text-xs text-white/80 text-center">
                  Click the forest to look around · <b>WASD</b> to walk · <b>Shift</b> to run · <b>Esc</b> to fly back up
                  <span className="block text-white/50">Down here one felled tree is obvious; from 786 km up it is a fraction of one 10 m pixel.</span>
                </div>
              </>
            )}
            {showFps && (
              <div className={`absolute bottom-24 right-3 rounded-md px-2 py-1 text-xs font-mono ${fps >= 55 ? 'bg-emerald-500/20 text-emerald-200' : fps >= 30 ? 'bg-amber-500/20 text-amber-200' : 'bg-red-500/20 text-red-200'}`}>
                {fps} fps
              </div>
            )}

            {/* Toolbar */}
            <div className="absolute bottom-4 left-1/2 -translate-x-1/2 w-[min(760px,calc(100vw-1.5rem))] rounded-2xl bg-[#0c110d]/92 border border-white/10 p-2.5 flex flex-wrap items-center gap-2 shadow-2xl">
              {TOOLS.map((t) => {
                const Icon = TOOL_ICON[t];
                return <ToolButton key={t} active={tool === t} onClick={() => setTool(t)} icon={<Icon size={16} />} label={TOOL_INFO[t].label}
                  hint={`${TOOL_INFO[t].hint}${t === 'look' ? '' : '; right-drag turns the view'} (key ${TOOL_INFO[t].key})`} />;
              })}
              {BRUSH_TOOLS.includes(tool as SimTool) && (
                <label className="flex items-center gap-2 text-xs text-white/70 px-2">
                  Brush
                  <input type="range" min={BRUSH_MIN_M} max={BRUSH_MAX_M} step={5} value={radius}
                    onChange={(e) => setRadius(clampBrush(Number(e.target.value)))} className="accent-amber-400 w-28" />
                  <span className="tabular-nums w-10">{radius} m</span>
                </label>
              )}
              <div className="ml-auto flex items-center gap-2">
                <button onClick={() => setWalk((w) => !w)} disabled={passing} className={`btn-secondary py-2 ${walk ? 'border-amber-400/50 text-amber-100' : ''}`} title="Walk among the trees (V)">
                  <Footprints size={15} /> {walk ? 'Fly' : 'Walk'}
                </button>
                <button onClick={reset} disabled={passing} className="btn-secondary py-2" title="Start over with a fresh forest"><RotateCcw size={15} /> Reset</button>
                <button onClick={() => setCloudy((c) => !c)} disabled={passing} aria-pressed={cloudy}
                  className={`btn-secondary py-2 ${cloudy ? 'border-sky-400/60 text-sky-100 bg-sky-500/10' : ''}`}
                  title="Monsoon: clouds hide the forest from Sentinel-2 — only Sentinel-1 radar sees through">
                  <CloudRain size={15} /> {cloudy ? 'Cloudy' : 'Clear'}
                </button>
                <button onClick={runPass} disabled={passing || saving > 0} className="btn-primary py-2 px-4 bg-amber-400 text-black hover:bg-amber-300">
                  {passing ? <Loader2 size={16} className="animate-spin" /> : <Satellite size={16} />}
                  {passing ? 'Satellite pass…' : 'Satellite pass'}
                </button>
              </div>
            </div>

            {passing && (
              <div className="absolute top-3 right-3 w-[min(360px,calc(100vw-1.5rem))] rounded-xl bg-[#0c110d]/92 border border-amber-400/30 p-4 space-y-2 shadow-2xl">
                <p className="text-sm font-semibold flex items-center gap-2"><Satellite size={16} className="text-amber-300 animate-pulse" />Satellite pass</p>
                <p className="text-xs text-white/65">The forest is turned into synthetic satellite data and run through the <b>real</b> VanRakshak pipeline — the same code that scans real Sentinel-2.</p>
                <ol className="space-y-1">
                  {stageList().map((s, k, list) => {
                    const st = stageState(list, k, stage);
                    return (
                      <li key={s} className={`text-xs flex items-center gap-1.5 ${st === 'todo' ? 'text-white/35' : st === 'active' ? 'text-amber-100' : 'text-white/70'}`}>
                        {st === 'done' ? <CheckCircle2 size={12} className="text-emerald-400" /> : st === 'active' ? <Loader2 size={12} className="animate-spin text-amber-300" /> : <span className="w-3 h-3 rounded-full border border-white/20 inline-block" />}
                        {s}
                      </li>
                    );
                  })}
                </ol>
              </div>
            )}

            {result && !passing && (
              <ResultCard result={result} record={record} deliveries={deliveries} onClose={() => setResult(null)}
                onOpen={() => navigate(`#/app/area/${session.aoi_id}`)} />
            )}

            {notice && (
              <div className="absolute top-3 left-1/2 -translate-x-1/2 max-w-md rounded-lg bg-red-500/15 border border-red-400/40 text-red-100 text-sm px-3 py-2 flex gap-2 items-start">
                <span className="flex-1">{notice}</span>
                <button onClick={() => setNotice(null)} aria-label="Dismiss"><X size={14} /></button>
              </div>
            )}
          </>
        )}

        {state.kind !== 'ready' && (
          <div className="absolute inset-0 grid place-items-center p-6">
            <div className="max-w-md text-center space-y-3">
              {state.kind === 'loading' && <p className="text-white/60 text-sm flex items-center gap-2 justify-center"><Loader2 size={16} className="animate-spin" />Growing the forest…</p>}
              {state.kind === 'off' && (<>
                <TreePine size={32} className="mx-auto text-white/40" />
                <p className="font-semibold">The forest simulator is switched off</p>
                <p className="text-sm text-white/60">Set <code className="text-emerald-300">SIM_ENABLED=true</code> in <code>.env</code> and restart the server.</p>
              </>)}
              {state.kind === 'signin' && (<>
                <ShieldAlert size={32} className="mx-auto text-amber-300" />
                <p className="font-semibold">Officer sign-in needed</p>
                <p className="text-sm text-white/60">A satellite pass sends real (labelled) alerts, so the simulator is for signed-in officers. Use “Officer sign-in” at the top right.</p>
              </>)}
              {state.kind === 'error' && <p className="text-sm text-red-300">{state.message}</p>}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

function ToolButton({ active, onClick, icon, label, hint }: { active: boolean; onClick: () => void; icon: React.ReactNode; label: string; hint: string }) {
  return (
    <button onClick={onClick} title={hint}
      className={`flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm border transition-colors ${active ? 'bg-amber-400/15 border-amber-400/50 text-amber-100' : 'border-white/10 text-white/70 hover:bg-white/5'}`}>
      {icon}{label}
    </button>
  );
}

const VERDICT_TEXT: Record<string, string> = {
  likely_illegal: 'Likely illegal', permitted: 'Likely permitted', unverified: 'Permit unknown', no_loss: 'No significant clearing',
};

function ResultCard({ result: r, record, deliveries, onClose, onOpen }: {
  result: SimPassSummary; record: AreaRecord | null; deliveries: Record<string, Delivery[] | undefined>; onClose: () => void; onOpen: () => void;
}) {
  const p = PRIORITY_STYLE[r.priority ?? 'low'] ?? PRIORITY_STYLE.low;
  const [overlay, setOverlay] = useState(true);
  const before = record?.baseline?.imageBase64 ? record.baseline : record?.frames?.find((f) => f.label === 'T-60');
  const after = record?.frames?.[0];
  const changeMap = record?.landChange?.changeMapBase64;
  return (
    <div className="absolute top-3 right-3 w-[min(400px,calc(100vw-1.5rem))] max-h-[calc(100%-7.5rem)] overflow-y-auto rounded-xl bg-[#0c110d]/95 border border-white/10 shadow-2xl">
      <div className="p-4 space-y-3">
        <div className="flex items-center gap-2">
          <span className="rounded-md px-2 py-1 text-xs font-bold text-black" style={{ background: p.color }}>{p.label}</span>
          <span className="text-xs text-white/55">Satellite pass · sim day {r.day} · {r.date}{r.cloudy ? ' · cloudy' : ''}</span>
          <button className="ml-auto text-white/40 hover:text-white" onClick={onClose} aria-label="Close"><X size={15} /></button>
        </div>

        {r.cloudy && (
          <p className="rounded-lg bg-sky-500/10 border border-sky-400/30 px-3 py-2 text-xs text-sky-100">
            Monsoon pass: clouds hid the forest from Sentinel-2. Only Sentinel-1 radar saw the ground — through the cloud.
          </p>
        )}
        {belowDetection(r) && (
          <p className="rounded-lg bg-white/5 border border-white/10 px-3 py-2 text-xs text-white/75">
            <b>Below the detection limit.</b> You cut {r.canopyLostHa.toFixed(2)} ha, but in pieces too small or too scattered for 10 m satellite pixels
            (roughly 0.3 ha of clearing is needed). Selective logging of single trees is the hardest case for any satellite — rangers and citizen reports cover it.
          </p>
        )}
        {r.legal && (
          <div className={`rounded-lg px-3 py-2 text-sm ${r.legal.verdict === 'likely_illegal' ? 'bg-red-500/10 border border-red-400/30' : 'bg-white/5 border border-white/10'}`}>
            <p className="font-semibold">{VERDICT_TEXT[r.legal.verdict] ?? r.legal.verdict}</p>
            <p className="text-xs text-white/70 mt-0.5">{r.legal.headline}</p>
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 text-xs">
          <Fact label="Pipeline measured" value={`${r.lostHa.toFixed(2)} ha`} hint={`you cut ${r.canopyLostHa.toFixed(2)} ha`} />
          <Fact label="Evidence score" value={r.confidence ? `${r.confidence.score}/100` : '—'} hint={r.confidence?.confirmation} />
          <Fact label="Fresh (pass-to-pass)" value={r.recentLostHa != null ? `${r.recentLostHa.toFixed(2)} ha` : '—'} hint="last 5 days" />
          <Fact label="Radar (Sentinel-1)" value={r.radarLossHa != null ? `${r.radarLossHa.toFixed(2)} ha` : '—'} hint="sees through cloud" />
        </div>

        {before?.imageBase64 && after?.imageBase64 && (
          <div className="space-y-1.5">
            <p className="text-[10px] uppercase tracking-wider text-white/50">What the satellite saw (synthetic Sentinel-2)</p>
            <div className="grid grid-cols-2 gap-2">
              <figure className="space-y-1">
                <img src={`data:image/jpeg;base64,${before.imageBase64}`} alt="Before: a year ago" className="aspect-square w-full rounded-md object-cover" />
                <figcaption className="text-[10px] text-white/55 text-center">Year ago · {before.date}</figcaption>
              </figure>
              <figure className="space-y-1">
                <div className="relative aspect-square w-full rounded-md overflow-hidden">
                  <img src={`data:image/jpeg;base64,${after.imageBase64}`} alt="After: this pass" className="absolute inset-0 w-full h-full object-cover" />
                  {overlay && changeMap && <img src={`data:image/png;base64,${changeMap}`} alt="Change map" className="absolute inset-0 w-full h-full object-cover" style={{ imageRendering: 'pixelated' }} />}
                </div>
                <figcaption className="text-[10px] text-white/55 text-center">This pass · {after.date}</figcaption>
              </figure>
            </div>
            {changeMap && (
              <label className="flex items-center gap-1.5 text-[11px] text-white/65 cursor-pointer">
                <input type="checkbox" checked={overlay} onChange={(e) => setOverlay(e.target.checked)} className="accent-amber-400" />
                Change map (yellow = canopy loss, orange = bare soil, violet = built-up, magenta = burn, blue = water)
              </label>
            )}
          </div>
        )}

        {r.confidence && r.confidence.signals.length > 0 && (
          <div className="text-xs space-y-1">
            <p className="text-white/50 uppercase tracking-wider text-[10px]">Independent signals</p>
            {r.confidence.signals.map((s) => <p key={s} className="flex items-center gap-1.5"><CheckCircle2 size={12} className="text-emerald-400" />{s}</p>)}
          </div>
        )}

        {r.drivers.length > 0 && (
          <p className="text-xs text-white/75"><span className="text-white/50">Cause: </span>{r.drivers.map((d) => `${d.label} (${d.areaHa.toFixed(2)} ha, ${d.confidence})`).join(' · ')}</p>
        )}
        {r.co2Tonnes != null && r.co2Tonnes > 0 && <p className="text-xs text-white/65">≈ {r.co2Tonnes.toLocaleString()} t CO₂ released (upper bound)</p>}

        <div className="space-y-1.5">
          <p className="text-[10px] uppercase tracking-wider text-white/50 flex items-center gap-1.5"><Bell size={11} />Alerts sent · labelled [SIMULATION]</p>
          {r.alerts.length ? r.alerts.map((a) => (
            <div key={a.id} className="rounded-lg border border-white/10 px-2.5 py-1.5">
              <p className="text-xs font-medium">{a.title}</p>
              <p className="text-[11px] text-white/55">{a.severity} · {deliveryText(deliveries[a.id])}</p>
            </div>
          )) : <p className="text-xs text-white/55">No alert — nothing the rules consider significant.</p>}
        </div>

        <button onClick={onOpen} className="btn-secondary w-full justify-center py-2 text-sm"><ExternalLink size={14} /> Open the full report</button>
      </div>
    </div>
  );
}

function Fact({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="rounded-lg bg-white/[0.04] border border-white/10 px-2.5 py-2">
      <p className="text-[10px] uppercase tracking-wider text-white/45">{label}</p>
      <p className="text-base font-semibold tabular-nums">{value}</p>
      {hint && <p className="text-[10px] text-white/45">{hint}</p>}
    </div>
  );
}
