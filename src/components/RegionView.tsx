import { useEffect, useMemo, useState } from 'react';
import { Grid3x3, MousePointerClick, Trash2, ExternalLink, AlertTriangle, CloudOff } from 'lucide-react';
import { api, type Region, type RegionProgress, type RegionTile, type RegionTileImages } from '../lib/api';
import { LOSS_BINS, fmtHa, lossColor, timeAgo } from '../lib/format';
import { MAX_TILES, TILE_KM, boundsFromCorners, regionSize, toLeaflet, type Bounds } from '../lib/region';
import { MapView, type MapRect } from './MapView';
import { Card, Spinner, Stat } from './ui';
import { LocateButton } from './LocateButton';
import { boundsAround, type Fix } from '../lib/geolocate';

const POLL_MS = 4000;
const POLL_TIMEOUT_MS = 15 * 60 * 1000;

type Detail = { region: Region; tiles: RegionTile[]; progress: RegionProgress };

export function RegionView({ onOpenArea, regionId, onSelectRegion }: {
  onOpenArea: (aoiId: string) => void;
  /** From the #/app/region/<id> deep link. */
  regionId?: string;
  onSelectRegion?: (id: string) => void;
}) {
  const [corners, setCorners] = useState<[number, number][]>([]);
  const [name, setName] = useState('');
  const [list, setList] = useState<{ region: Region; progress: RegionProgress }[]>([]);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<RegionTile | null>(null);
  const [drawing, setDrawing] = useState(true);
  const [you, setYou] = useState<Fix | null>(null);

  const loadList = () => api.regions().then(setList).catch(() => {});
  useEffect(() => { loadList(); }, []);
  useEffect(() => { if (regionId && regionId !== detail?.region.id) open(regionId); }, [regionId]);

  const bounds: Bounds | null = corners.length === 2 ? boundsFromCorners(corners[0], corners[1]) : null;
  const size = bounds ? regionSize(bounds) : null;
  const tooBig = !!size && size.tiles > MAX_TILES;

  const pick = (lat: number, lng: number) => {
    if (!drawing) return;
    setCorners((c) => (c.length >= 2 ? [[lat, lng]] : [...c, [lat, lng]]));
  };

  const open = async (id: string) => {
    setError(null);
    setSelected(null);
    try {
      setDetail(await api.region(id));
      setDrawing(false);
      setCorners([]);
    } catch (e) { setError((e as Error).message); }
  };

  // Poll a region until every tile has a terminal status (or 15 min pass)
  useEffect(() => {
    if (!detail || detail.progress.queued === 0) return;
    const started = Date.now();
    const id = detail.region.id;
    const t = setInterval(async () => {
      if (Date.now() - started > POLL_TIMEOUT_MS) { clearInterval(t); setError('Some tiles are still queued after 15 minutes — check that the worker is running.'); return; }
      try {
        const d = await api.region(id);
        setDetail(d);
        if (d.progress.queued === 0) { clearInterval(t); loadList(); }
      } catch { /* keep polling */ }
    }, POLL_MS);
    return () => clearInterval(t);
  }, [detail?.region.id, detail?.progress.queued === 0]);

  const submit = async () => {
    if (!bounds) return;
    setBusy(true); setError(null);
    try {
      const { region } = await api.createRegion(name.trim() || `Region ${new Date().toLocaleDateString()}`, bounds);
      await open(region.id);
      onSelectRegion?.(region.id);
      loadList();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };

  const remove = async (id: string) => {
    await api.deleteRegion(id).catch(() => {});
    if (detail?.region.id === id) setDetail(null);
    loadList();
  };

  const rects: MapRect[] = useMemo(() => (detail?.tiles ?? []).map((t) => {
    const fill = t.status === 'done' ? lossColor(t.lostSqKm) : null;
    const status = t.status === 'queued' ? 'queued' : t.status === 'no_data' ? 'no clear image' : t.status === 'failed' ? 'failed' : `${fmtHa(t.lostSqKm, 2)} lost`;
    return {
      id: `${t.regionId}_${t.index}`,
      bounds: toLeaflet(t.bbox),
      color: t.flagged ? '#ffffff' : t.status === 'done' ? '#d0d0d0' : '#9c9c9c',
      weight: t.flagged ? 2.5 : 1,
      dashed: t.status !== 'done',
      fillColor: fill,
      fillOpacity: 0.42,
      label: `Tile ${t.row + 1}-${t.col + 1}: ${status}${t.flagged ? ' · flagged' : ''}`,
      onClick: () => setSelected(t),
    };
  }), [detail]);

  // Autopilot runs show the district outline instead of the bounding rectangle
  const outline = detail?.region.outline ? [{ id: 'district', rings: detail.region.outline, color: '#fbbf24', label: detail.region.name }] : [];
  const regionRect: MapRect[] = detail && !detail.region.outline ? [{
    id: 'outline', color: '#34d399', fillColor: null, weight: 2,
    bounds: [[detail.region.bounds.south, detail.region.bounds.west], [detail.region.bounds.north, detail.region.bounds.east]],
  }] : [];

  const flagged = (detail?.tiles ?? []).filter((t) => t.flagged).sort((a, b) => (b.lostSqKm ?? 0) - (a.lostSqKm ?? 0));
  const p = detail?.progress;

  return (
    <div className="space-y-6">
      <div className="grid lg:grid-cols-5 gap-6">
        <div className="lg:col-span-2 space-y-6">
          <Card title="Scan a whole region" icon={<Grid3x3 size={16} />}>
            <div className="space-y-4 text-sm">
              <p className="text-white/65">
                Click two opposite corners on the map. The area is split into {TILE_KM} km tiles, sent to Kafka and screened in parallel
                (year-over-year change). Tiles that lost over 1 ha get a full scan automatically: YOLO, radar, legal check and alerts.
              </p>
              {!drawing && <button className="btn-secondary w-full justify-center" onClick={() => { setDrawing(true); setDetail(null); setSelected(null); }}>
                <MousePointerClick size={14} /> Draw a new region</button>}
              {drawing && (
                <>
                  <div className="rounded-lg border border-white/10 bg-black/30 p-3 text-xs text-white/70">
                    {corners.length === 0 && 'Click the first corner on the map.'}
                    {corners.length === 1 && 'Now click the opposite corner.'}
                    {size && (
                      <span className={tooBig ? 'text-red-300' : ''}>
                        {size.widthKm.toFixed(1)} × {size.heightKm.toFixed(1)} km = <b>{size.tiles} tiles</b> ({size.rows} × {size.cols})
                        {tooBig ? ` — limit is ${MAX_TILES}, draw a smaller area` : ` · ~${Math.max(1, Math.round((size.tiles * 15) / 4 / 60))} min with 4 workers`}
                      </span>
                    )}
                  </div>
                  <LocateButton label="Zoom to my location" onFix={setYou} />
                  <label className="block space-y-1.5">
                    <span className="text-[11px] uppercase tracking-wider text-white/50">Region name</span>
                    <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Sandur iron-ore belt" className="input" />
                  </label>
                  <div className="flex gap-2">
                    <button disabled={!bounds || tooBig || busy} onClick={submit} className="btn-primary flex-1 justify-center py-2.5">
                      <Grid3x3 size={15} /> {busy ? 'Queuing…' : 'Scan region'}
                    </button>
                    {corners.length > 0 && <button onClick={() => setCorners([])} className="btn-secondary">Clear</button>}
                  </div>
                </>
              )}
              {error && <p className="text-xs text-red-300 flex gap-1.5"><AlertTriangle size={14} className="shrink-0" />{error}</p>}
            </div>
          </Card>

          {list.length > 0 && (
            <Card title="Region scans">
              <ul className="space-y-2">
                {list.map(({ region: r, progress: pr }) => (
                  <li key={r.id} className={`rounded-lg border px-3 py-2 flex items-center gap-3 ${detail?.region.id === r.id ? 'border-emerald-400/50 bg-emerald-500/5' : 'border-white/10 bg-black/30'}`}>
                    <button className="flex-1 text-left" onClick={() => { open(r.id); onSelectRegion?.(r.id); }}>
                      <div className="text-sm font-medium">{r.name}</div>
                      <div className="text-[11px] text-white/50">
                        {r.tileCount} tiles · {pr.queued ? `${pr.total - pr.queued}/${pr.total} screened` : `${pr.flagged} flagged · ${fmtHa(pr.lostSqKm)} lost`} · {timeAgo(r.createdAt)}
                      </div>
                    </button>
                    <button onClick={() => remove(r.id)} className="text-white/40 hover:text-red-300" title="Delete region"><Trash2 size={14} /></button>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>

        <div className="lg:col-span-3 space-y-3">
          <MapView height={560} onPick={pick} crosshair={drawing} initialZoom={5}
            draft={drawing ? { mode: 'rect', points: corners } : null}
            rectangles={[...regionRect, ...rects]}
            polygons={outline}
            you={you}
            fit={detail ? [[detail.region.bounds.south, detail.region.bounds.west], [detail.region.bounds.north, detail.region.bounds.east]]
              : you ? boundsAround(you.lat, you.lng, 6) : null} />
          {detail && <Legend />}
        </div>
      </div>

      {detail && p && (
        <>
          {detail.region.autopilot && (
            <div className="rounded-xl border border-amber-400/25 bg-amber-400/[0.06] px-4 py-3 text-sm flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="font-semibold text-amber-100">{detail.region.name}</span>
              <span className="text-white/65">{detail.region.autopilot.areaSqKm.toLocaleString()} km² · {detail.region.autopilot.forestTiles} forest tiles of {detail.region.autopilot.totalTiles} screened</span>
              <span className="text-white/45 text-xs">Forest mask: {detail.region.autopilot.landcover} · up to {detail.region.maxPromotions} full scans</span>
            </div>
          )}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
            <Stat label="Tiles screened" value={`${p.total - p.queued} / ${p.total}`} hint={p.queued ? 'Workers running in parallel…' : 'Complete'} />
            <Stat label="Forest loss (1 yr)" value={fmtHa(p.lostSqKm)} hint="Sum over clear tiles" />
            <Stat label="Flagged tiles" value={p.flagged} hint="≥ 1 ha lost → full scan" />
            <Stat label="No clear image" value={p.noData + p.failed} hint={p.failed ? `${p.failed} failed` : 'Cloud — radar covers these in full scans'} />
          </div>
          {p.queued > 0 && <Spinner label={`Screening ${p.queued} more tile${p.queued > 1 ? 's' : ''}…`} />}

          <div className="grid lg:grid-cols-5 gap-6">
            <Card className="lg:col-span-3" title={`Flagged tiles · ${flagged.length}`} icon={<AlertTriangle size={16} />}>
              {flagged.length ? (
                <table className="w-full text-sm">
                  <thead><tr className="text-[11px] uppercase tracking-wider text-white/45 text-left">
                    <th className="pb-2 font-medium">Tile</th><th className="pb-2 font-medium text-right">Loss (1 yr)</th><th className="pb-2 pl-6 font-medium">Dates</th><th className="pb-2" />
                  </tr></thead>
                  <tbody>
                    {flagged.map((t) => (
                      <tr key={t.index} className="border-t border-white/5 hover:bg-white/[0.03] cursor-pointer" onClick={() => setSelected(t)}>
                        <td className="py-2">{t.row + 1}-{t.col + 1}<span className="text-white/40 text-xs font-mono ml-2">{t.center.lat.toFixed(4)}, {t.center.lng.toFixed(4)}</span></td>
                        <td className="py-2 text-right font-mono">{fmtHa(t.lostSqKm, 2)}</td>
                        <td className="py-2 pl-6 text-xs text-white/55">{t.beforeDate} → {t.afterDate}</td>
                        <td className="py-2 text-right">
                          {t.aoi_id
                            ? <button onClick={(e) => { e.stopPropagation(); onOpenArea(t.aoi_id!); }} className="text-emerald-300 text-xs hover:underline inline-flex items-center gap-1">Full scan <ExternalLink size={11} /></button>
                            : <span className="text-[11px] text-white/40" title={t.reason}>not auto-scanned</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : <p className="text-sm text-white/60">{p.queued ? 'Waiting for tiles…' : 'No tile lost more than 1 ha in the last year.'}</p>}
            </Card>
            <div className="lg:col-span-2">
              {selected ? <TileDetail tile={selected} onOpenArea={onOpenArea} /> : (
                <Card title="Tile detail"><p className="text-sm text-white/55">Click a tile on the map or in the table.</p></Card>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function TileDetail({ tile, onOpenArea }: { tile: RegionTile; onOpenArea: (id: string) => void }) {
  const [images, setImages] = useState<RegionTileImages | null>(null);
  const [overlay, setOverlay] = useState(true);
  useEffect(() => {
    setImages(null);
    api.regionTileImages(tile.regionId, tile.index).then(setImages).catch(() => setImages({}));
  }, [tile.regionId, tile.index, tile.status]);
  return (
    <Card title={`Tile ${tile.row + 1}-${tile.col + 1}`}>
      <div className="space-y-3">
        <div className="relative aspect-square rounded-lg overflow-hidden bg-black/60 border border-white/10">
          {images?.trueColor ? (
            <>
              <img src={`data:image/jpeg;base64,${images.trueColor}`} alt="Latest Sentinel-2 image of the tile" className="absolute inset-0 w-full h-full object-cover" />
              {overlay && images.changeMap && <img src={`data:image/png;base64,${images.changeMap}`} alt="Change map" className="absolute inset-0 w-full h-full object-cover" style={{ imageRendering: 'pixelated' }} />}
            </>
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center text-white/40 text-xs gap-1">
              <CloudOff size={18} />{images ? 'No image' : 'Loading…'}
            </div>
          )}
        </div>
        {images?.changeMap && (
          <label className="flex items-center gap-1.5 text-[11px] text-white/70 cursor-pointer">
            <input type="checkbox" checked={overlay} onChange={(e) => setOverlay(e.target.checked)} className="accent-emerald-500" /> Change since a year ago
          </label>
        )}
        <div className="text-sm space-y-1">
          <div><span className="text-white/50">Status </span>{tile.status === 'done' ? 'screened' : tile.status.replace('_', ' ')}</div>
          {tile.lostSqKm != null && <div><span className="text-white/50">Forest loss </span><b>{fmtHa(tile.lostSqKm, 2)}</b> <span className="text-white/45 text-xs">({tile.beforeDate} → {tile.afterDate})</span></div>}
          {tile.shifted && <div className="text-xs text-yellow-200/80">Whole tile changed brightness between dates — treat as indicative.</div>}
          {tile.reason && <div className="text-xs text-white/55">{tile.reason}</div>}
        </div>
        {tile.aoi_id && <button className="btn-primary w-full justify-center" onClick={() => onOpenArea(tile.aoi_id!)}>Open full scan</button>}
      </div>
    </Card>
  );
}

function Legend() {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-white/65">
      <span className="text-white/45">Forest loss per tile:</span>
      {[...LOSS_BINS].reverse().map((b) => (
        <span key={b.label} className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm" style={{ background: b.color }} />{b.label}</span>
      ))}
      <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm border border-[#d0d0d0]" />&lt; 0.5 ha</span>
      <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm border-2 border-white" />flagged → full scan</span>
      <span className="flex items-center gap-1.5"><span className="w-3 h-3 rounded-sm border border-dashed border-[#9c9c9c]" />queued / no clear image</span>
    </div>
  );
}
