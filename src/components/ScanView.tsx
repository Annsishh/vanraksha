import { useEffect, useState } from 'react';
import { MapPin, Search, AlertTriangle, Flame, Eye, CheckCircle2, Circle, Loader2, Radio, Bot } from 'lucide-react';
import { MapView } from './MapView';
import { ResultView } from './ResultView';
import { Card, Empty, PriorityBadge, Skeleton } from './ui';
import { LocateButton } from './LocateButton';
import type { Fix } from '../lib/geolocate';
import { api, type HotspotFeed, type LiveStats, type WatchEntry } from '../lib/api';
import { timeAgo, fmtHa } from '../lib/format';
import type { useScanJob } from '../lib/useScanJob';
import { SCAN_STAGES } from '../../backend/scan_stages';
import { AutopilotDialog } from '../autopilot/AutopilotDialog';
import { OUTSIDE_INDIA, inIndia } from '../lib/india';

function parse(text: string): { lat: number; lng: number } | null {
  const parts = text.split(',').map((s) => Number(s.trim()));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) return null;
  const [lat, lng] = parts;
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

const PRIORITY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

export function ScanView({ job, onShare, onManageBoundaries, onOpen, onOpenRegion }: {
  job: ReturnType<typeof useScanJob>; onShare?: (aoiId: string) => void; onManageBoundaries?: () => void; onOpen?: (aoiId: string) => void;
  /** Opens a region / Autopilot run (#/app/region/<id>). */
  onOpenRegion?: (regionId: string) => void;
}) {
  const [text, setText] = useState('');
  const [name, setName] = useState('');
  const typed = parse(text);
  // The maps cover India only: a typed (or GPS) place outside India can't be scanned from here
  const outside = typed !== null && !inIndia(typed.lat, typed.lng);
  const coords = outside ? null : typed;
  const running = job.state.phase === 'running';
  const [elapsed, setElapsed] = useState(0);
  const [you, setYou] = useState<Fix | null>(null);
  const [hotspots, setHotspots] = useState<HotspotFeed | null>(null);
  const [hotspotError, setHotspotError] = useState<string | null>(null);
  const [watches, setWatches] = useState<WatchEntry[] | null>(null);
  const [stats, setStats] = useState<LiveStats | null>(null);
  const [autopilot, setAutopilot] = useState(false);

  useEffect(() => {
    api.hotspots().then(setHotspots).catch((e) => setHotspotError(e.message));
    api.watches().then(setWatches).catch(() => setWatches([]));
    api.stats().then(setStats).catch(() => {});
  }, []);

  useEffect(() => {
    if (job.state.phase !== 'running') return;
    const startedAt = job.state.startedAt;
    const t = setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 250);
    return () => clearInterval(t);
  }, [job.state.phase, job.state.phase === 'running' ? job.state.startedAt : 0]);

  // Once a scan finishes, give it a shareable URL
  useEffect(() => {
    if (job.state.phase === 'done' && !window.location.hash.includes(job.state.aoiId)) onShare?.(job.state.aoiId);
  }, [job.state.phase === 'done' ? job.state.aoiId : null]);

  const pick = (lat: number, lng: number, label = '') => { setText(`${lat.toFixed(5)}, ${lng.toFixed(5)}`); setName(label); };
  const atRisk = (watches ?? []).filter((w) => !w.simulation && w.lastPriority && w.lastPriority !== 'low')
    .sort((a, b) => (PRIORITY_RANK[b.lastPriority!] ?? 0) - (PRIORITY_RANK[a.lastPriority!] ?? 0) || (b.lastLostSqKm ?? 0) - (a.lastLostSqKm ?? 0))
    .slice(0, 4);
  const forestFires = (hotspots?.hotspots ?? []).filter((h) => h.forest).slice(0, 5);

  return (
    <div className="space-y-6">
      {/* grid-cols-1 = minmax(0, 1fr): on phones the column never grows wider than the screen */}
      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-2" title="Area of interest" icon={<MapPin size={16} />}>
          <div className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Coordinates (lat, lng)</span>
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Click the map, or type 12.50, 75.80"
                className={`input font-mono ${text && !coords ? 'border-red-500/60' : ''}`} />
              {outside && <span className="block text-[11px] text-amber-300">{OUTSIDE_INDIA}</span>}
            </label>
            <label className="block space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Name (optional)</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Kodagu block 4" className="input" />
            </label>
            <LocateButton onFix={(f) => { setYou(f); setText(`${f.lat.toFixed(5)}, ${f.lng.toFixed(5)}`); setName('My location'); }} />
            <div className="flex flex-wrap gap-2">
              <button disabled={!coords || running} onClick={() => coords && job.start(coords, name || undefined)} className="btn-primary flex-1 min-w-[12rem] justify-center py-3">
                <Search size={16} /> {running ? 'Scanning…' : 'Scan & add to watchlist'}
              </button>
              <button onClick={() => setAutopilot(true)} className="btn-secondary justify-center py-3 px-4" title="Watch a whole district — no coordinates needed">
                <Bot size={16} /> Autopilot
              </button>
            </div>
            <p className="text-[11px] text-white/45">
              A 1.28 km tile at 10 m resolution{stats?.medianScanSec ? <> · scans currently take <b className="text-white/70">~{stats.medianScanSec} s</b> (median)</> : null}.
            </p>

            <div>
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] uppercase tracking-wider text-white/50 flex items-center gap-1.5"><Flame size={12} className="text-[#e24d8b]" /> Live forest-fire hotspots</span>
                {hotspots && <span className="text-[10px] text-white/35" title={hotspots.source}>{hotspots.indiaDetections} detections in India · 24 h</span>}
              </div>
              {hotspots ? (forestFires.length ? (
                <div className="space-y-1.5">
                  {forestFires.map((h) => (
                    <button key={h.id} onClick={() => pick(h.lat, h.lng, `Fire hotspot · ${h.state ?? 'India'}`)}
                      className="w-full text-left rounded-lg border border-white/10 hover:border-[#e24d8b]/50 bg-black/30 px-3 py-2 transition-colors">
                      <div className="text-sm font-medium flex items-center justify-between gap-2">
                        <span>{h.state ?? 'Unknown state'} <span className="text-white/45 font-normal font-mono text-xs">{h.lat.toFixed(3)}, {h.lng.toFixed(3)}</span></span>
                        <span className="text-[11px] text-white/55 font-mono">{h.frpMw} MW</span>
                      </div>
                      <div className="text-[11px] text-white/50">{h.detections} detection(s) · {h.cover?.label ?? 'land cover unknown'} · {h.latest}</div>
                    </button>
                  ))}
                  {hotspots.farmFireClusters > 0 && (
                    <p className="text-[10px] text-white/40">{hotspots.farmFireClusters} cropland fire cluster(s) (stubble burning) filtered out by land cover.</p>
                  )}
                </div>
              ) : <p className="text-xs text-white/45">No fires in forest today — {hotspots.farmFireClusters} cropland fire cluster(s) filtered out.</p>)
                : hotspotError ? <p className="text-xs text-white/45">Hotspot feed unavailable ({hotspotError}).</p>
                : <div className="space-y-1.5"><Skeleton className="h-12" /><Skeleton className="h-12" /></div>}
            </div>

            {atRisk.length > 0 && (
              <div>
                <div className="text-[11px] uppercase tracking-wider text-white/50 mb-2 flex items-center gap-1.5"><Eye size={12} /> Highest-priority watched areas</div>
                <div className="space-y-1.5">
                  {atRisk.map((w) => (
                    <button key={w.aoi_id} onClick={() => onOpen?.(w.aoi_id)}
                      className="w-full text-left rounded-lg border border-white/10 hover:border-emerald-400/40 bg-black/30 px-3 py-2 transition-colors">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-medium truncate">{w.name}</span>
                        <PriorityBadge priority={w.lastPriority!} small />
                      </div>
                      <div className="text-[11px] text-white/50">{w.state ?? '—'} · {fmtHa(w.lastLostSqKm ?? 0)} new loss · scanned {timeAgo(w.lastScanAt)}</div>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Card>
        <div className="lg:col-span-3">
          <MapView height={560} selected={coords} onPick={(lat, lng) => pick(lat, lng)} you={you} initialZoom={coords ? 13 : 5}
            center={coords ? [coords.lat, coords.lng] : undefined}
            points={forestFires.map((h) => ({ id: h.id, lat: h.lat, lng: h.lng, radius: 6, color: '#e24d8b', label: `Forest fire · ${h.state ?? ''} · ${h.frpMw} MW`, onClick: () => pick(h.lat, h.lng, `Fire hotspot · ${h.state ?? 'India'}`) }))} />
        </div>
      </div>

      {job.state.phase === 'running' && (
        <ScanProgress status={job.state.status} step={job.state.progress?.step ?? 0} elapsed={elapsed} typical={stats?.medianScanSec ?? null} />
      )}

      {job.state.phase === 'failed' && (
        <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200 flex gap-2">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />{job.state.error}
        </div>
      )}

      {job.state.phase === 'done' && (
        <ResultView record={job.state.record} onManageBoundaries={onManageBoundaries}
          onRescan={() => job.rescan(job.state.phase === 'done' ? job.state.aoiId : '')} />
      )}

      {autopilot && (
        <AutopilotDialog onClose={() => setAutopilot(false)} onStarted={(id) => { setAutopilot(false); onOpenRegion?.(id); }} />
      )}

      {job.state.phase === 'idle' && !coords && (
        <Empty icon={<MapPin size={28} />} title="Pick a place to scan">Click anywhere in India on the map, use your location, or start from a live hotspot.</Empty>
      )}
    </div>
  );
}

/** Stage-by-stage progress, pushed live from the worker over Server-Sent Events. */
function ScanProgress({ status, step, elapsed, typical }: { status: string; step: number; elapsed: number; typical: number | null }) {
  const stages = ['Queued on Kafka (area-monitoring-requests)', ...SCAN_STAGES];
  const current = status === 'queued' ? 0 : Math.max(1, step);
  return (
    <Card title="Scan in progress" icon={<Radio size={16} />}
      action={<span className="text-xs font-mono text-white/60 tabular-nums">{elapsed}s{typical ? ` · typical ~${typical}s` : ''}</span>}>
      <div className="relative h-1 rounded-full bg-white/5 overflow-hidden mb-4">
        <div className="absolute inset-y-0 left-0 bg-emerald-500/70 transition-[width] duration-500" style={{ width: `${(current / stages.length) * 100}%` }} />
        <div className="absolute inset-0 scan-line opacity-60" />
      </div>
      <ol className="grid sm:grid-cols-2 lg:grid-cols-3 gap-2">
        {stages.map((s, i) => {
          const state = i < current ? 'done' : i === current ? 'active' : 'todo';
          return (
            <li key={s} className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors ${state === 'active' ? 'border-emerald-400/40 bg-emerald-400/5 text-white' : state === 'done' ? 'border-white/10 text-white/70' : 'border-white/5 text-white/35'}`}>
              {state === 'done' ? <CheckCircle2 size={15} className="text-emerald-400 shrink-0" /> : state === 'active' ? <Loader2 size={15} className="text-emerald-300 animate-spin shrink-0" /> : <Circle size={15} className="shrink-0" />}
              {s}
            </li>
          );
        })}
      </ol>
      <p className="text-[11px] text-white/40 mt-3">Stages stream live from the worker (Kafka → worker → Redis pub/sub → this page).</p>
    </Card>
  );
}
