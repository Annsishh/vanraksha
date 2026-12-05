import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Bot, ExternalLink, Loader2, MapPinned, Power, RefreshCw } from 'lucide-react';
import { api, type AutopilotStatus, type WatchEntry } from '../lib/api';
import { useLiveEvent } from '../lib/live';
import { MapView, aoiBounds, type MapRect } from '../components/MapView';
import { Card, PriorityBadge, Stat } from '../components/ui';
import { fmtHa, timeAgo } from '../lib/format';
import { outlineBounds } from './helpers';
import { TILE_STYLE, etaMinutes, tileState, type TileState } from './status';

// ---------------------------------------------------------------------------
// #/app/autopilot/<id> — one Autopilot run over a district: the tile grid
// coloured live as the region workers screen it, counters and ETA, and the
// flagged tiles ranked by loss (each opens the same full report as a point scan).
// ---------------------------------------------------------------------------

export function AutopilotView({ runId, onOpenArea }: { runId: string; onOpenArea: (aoiId: string) => void }) {
  const [status, setStatus] = useState<AutopilotStatus | null>(null);
  const [outline, setOutline] = useState<[number, number][][] | null>(null);
  const [watches, setWatches] = useState<Map<string, WatchEntry>>(new Map());
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const load = () => api.autopilotStatus(runId).then((s) => { setStatus(s); setError(null); }).catch((e) => setError(e.message));
  useEffect(() => {
    setStatus(null); setOutline(null);
    void load();
    api.region(runId).then((d) => setOutline((d.region.outline as [number, number][][] | undefined) ?? null)).catch(() => {});
    const t = setInterval(load, 10000); // safety net if the live stream drops
    return () => clearInterval(t);
  }, [runId]);
  // Tiles stream in over SSE: reload at most every 1.5 s
  useLiveEvent(['region', 'watch', 'scan'], (e) => {
    if (e.type === 'region' && e.regionId !== runId) return;
    if (timer.current) return;
    timer.current = setTimeout(() => { timer.current = null; void load(); }, 1500);
  });
  // Priorities of the full scans (for the ranked list)
  const scannedIds = status?.tiles.filter((t) => t.watchId).map((t) => t.watchId!).join(',') ?? '';
  useEffect(() => {
    if (!scannedIds) return;
    api.watches().then((ws) => setWatches(new Map(ws.map((w) => [w.aoi_id, w])))).catch(() => {});
  }, [scannedIds, status?.progress.done]);

  // Tiles without a position (a server older than this view) are skipped instead of crashing the page
  const rects: MapRect[] = useMemo(() => (status?.tiles ?? []).filter((t) => Number.isFinite(t.lat) && Number.isFinite(t.lng)).map((t) => {
    const st = TILE_STYLE[tileState(t)];
    return {
      id: `t${t.i}`, bounds: aoiBounds(t.lat, t.lng, status!.region.tileKm) as [[number, number], [number, number]],
      color: st.color, fillColor: st.fill, fillOpacity: 0.45, weight: t.watchId ? 2.5 : 1, dashed: st.dashed,
      label: `Tile ${t.row + 1}-${t.col + 1}: ${st.label}${t.lossHa != null ? ` · ${t.lossHa.toFixed(2)} ha lost in a year` : ''}`,
      onClick: t.watchId ? () => onOpenArea(t.watchId!) : undefined,
    };
  }), [status]);

  if (error && !status) return <Card title="Autopilot"><p className="text-sm text-red-300">{error}</p></Card>;
  if (!status) return <p className="text-sm text-white/60 flex items-center gap-2"><Loader2 size={15} className="animate-spin" />Loading the Autopilot run…</p>;

  const { region: r, progress: p } = status;
  const ap = r.autopilot;
  const nextCheckMin = ap?.lastCheckAt ? Math.max(1, Math.round((Date.parse(ap.lastCheckAt) + 60 * 60e3 - Date.now()) / 60e3)) : null;
  const toggle = async () => {
    if (!ap) return;
    setBusy(true); setNotice(null);
    try { await api.autopilotSetWatching(r.id, !ap.keepWatching); await load(); }
    catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
  };
  const runNow = async () => {
    setBusy(true); setNotice(null);
    try {
      const out = await api.autopilotCheckNow(r.id);
      setNotice(out.images
        ? `${out.images} new Sentinel-2 image${out.images > 1 ? 's' : ''} → ${out.tilesQueued} tile${out.tilesQueued === 1 ? '' : 's'} screened again`
        : `No new image since ${ap?.lastSeen ? ap.lastSeen.slice(0, 10) : 'the run started'}`);
      await load();
    } catch (e) { setNotice((e as Error).message); } finally { setBusy(false); }
  };
  const fit = outline ? outlineBounds(outline) : [[r.bounds.south, r.bounds.west], [r.bounds.north, r.bounds.east]] as [[number, number], [number, number]];
  const eta = etaMinutes(r.createdAt, p.total, p.queued);
  const flagged = status.tiles.filter((t) => t.flagged).sort((a, b) => (b.lossHa ?? 0) - (a.lossHa ?? 0));
  const scans = flagged.filter((t) => t.watchId).length;
  const counts = status.tiles.reduce((acc, t) => { const s = tileState(t); acc[s] = (acc[s] ?? 0) + 1; return acc; }, {} as Record<TileState, number>);

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-amber-400/25 bg-amber-400/[0.06] px-5 py-4 flex flex-wrap items-center gap-x-6 gap-y-2">
        <div className="flex items-center gap-3">
          <div className="h-10 w-10 rounded-xl bg-emerald-500/15 grid place-items-center"><Bot size={20} className="text-emerald-300" /></div>
          <div>
            <p className="font-semibold text-lg leading-tight">{r.district ? `${r.district.name}, ${r.district.state}` : r.name}</p>
            <p className="text-xs text-white/55">
              Autopilot run · started {timeAgo(r.createdAt)}
              {r.autopilot && ` · ${r.autopilot.areaSqKm.toLocaleString()} km² · ${r.autopilot.forestTiles} forest tiles of ${r.autopilot.totalTiles}`}
            </p>
          </div>
        </div>
        <div className="ml-auto text-right text-xs text-white/60">
          {p.queued
            ? <span className="flex items-center gap-1.5 text-amber-100"><Loader2 size={13} className="animate-spin" />Screening {p.total - p.queued} / {p.total}{eta != null ? ` · about ${eta} min left` : ''}</span>
            : <span className="text-emerald-200">Screened — the biggest losses got full scans</span>}
          {r.autopilot && <span className="block text-white/40">Forest mask: {r.autopilot.landcover}</span>}
        </div>
        {ap && (
          <div className="w-full flex flex-wrap items-center gap-2 pt-1 border-t border-white/5">
            <span className={`chip ${ap.keepWatching ? 'border-emerald-400/40 text-emerald-200' : 'text-white/55'}`}>
              <Power size={11} />Autopilot {ap.keepWatching ? 'ON' : 'OFF'}
            </span>
            <span className="text-xs text-white/55">
              {ap.lastSeen ? `last image ${ap.lastSeen.slice(0, 10)}` : 'no new image yet'}
              {ap.keepWatching && ` · next check ${nextCheckMin != null ? `in ${nextCheckMin} min` : 'within the hour'}`}
            </span>
            <div className="ml-auto flex gap-2">
              <button className="btn-secondary py-1.5 text-xs" disabled={busy || p.queued > 0} onClick={runNow} title="Look for new Sentinel-2 images over the district now">
                <RefreshCw size={13} className={busy ? 'animate-spin' : ''} />Run now
              </button>
              <button className="btn-secondary py-1.5 text-xs" disabled={busy} onClick={toggle}>{ap.keepWatching ? 'Turn Autopilot off' : 'Turn Autopilot on'}</button>
            </div>
            {notice && <p className="w-full text-xs text-amber-100">{notice}</p>}
          </div>
        )}
      </div>

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        <Stat label="Tiles screened" value={`${p.total - p.queued} / ${p.total}`} hint={p.queued ? 'workers in parallel' : 'complete'} />
        <Stat label="Forest loss (1 yr)" value={fmtHa(p.lostSqKm)} hint="sum over forest pixels" />
        <Stat label="Flagged" value={p.flagged} hint="≥ 1 ha in a tile" />
        <Stat label="Full scans" value={scans} hint={`biggest losses first (max ${r.maxPromotions ?? '—'})`} />
        <Stat label="No clear image" value={p.noData + p.failed} hint={p.failed ? `${p.failed} failed` : 'cloud'} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
        <div className="lg:col-span-3 space-y-2 min-w-0">
          <MapView height={560} initialZoom={8} fit={fit} rectangles={rects}
            polygons={outline ? [{ id: 'district', rings: outline, color: '#fbbf24', label: r.name }] : []} />
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-white/65">
            {(Object.keys(TILE_STYLE) as TileState[]).filter((s) => counts[s]).map((s) => (
              <span key={s} className="flex items-center gap-1.5">
                <span className={`w-3 h-3 rounded-sm ${TILE_STYLE[s].dashed ? 'border border-dashed' : ''}`}
                  style={{ background: TILE_STYLE[s].fill ?? 'transparent', borderColor: TILE_STYLE[s].color }} />
                {TILE_STYLE[s].label} · {counts[s]}
              </span>
            ))}
          </div>
        </div>

        <Card className="lg:col-span-2 min-w-0" title={`Flagged tiles · ${flagged.length}`} icon={<AlertTriangle size={16} />}
          subtitle={p.queued ? 'Full scans start when the whole district is screened' : undefined}>
          {flagged.length ? (
            <ul className="divide-y divide-white/5 max-h-[520px] overflow-y-auto -mx-1">
              {flagged.map((t, k) => {
                const w = t.watchId ? watches.get(t.watchId) : undefined;
                return (
                  <li key={t.i} className="px-1 py-2 flex items-center gap-3">
                    <span className="text-xs text-white/40 w-6 tabular-nums">{k + 1}</span>
                    <div className="flex-1 min-w-0">
                      <p className="text-sm">Tile {t.row + 1}-{t.col + 1}{Number.isFinite(t.lat) && <span className="text-white/40 text-xs font-mono"> {t.lat.toFixed(3)}, {t.lng.toFixed(3)}</span>}</p>
                      <p className="text-[11px] text-white/55">{(t.lossHa ?? 0).toFixed(2)} ha lost in a year</p>
                    </div>
                    {t.watchId
                      ? <button className="text-emerald-300 text-xs hover:underline inline-flex items-center gap-1" onClick={() => onOpenArea(t.watchId!)}>
                          {w?.lastPriority ? <PriorityBadge priority={w.lastPriority} small /> : 'Full scan'} <ExternalLink size={11} />
                        </button>
                      : <span className="text-[11px] text-white/40">{p.queued ? 'waiting' : 'not auto-scanned'}</span>}
                  </li>
                );
              })}
            </ul>
          ) : <p className="text-sm text-white/60 flex items-center gap-2"><MapPinned size={14} />{p.queued ? 'Nothing flagged yet…' : 'No forest tile lost more than 1 ha in the last year.'}</p>}
        </Card>
      </div>
    </div>
  );
}
