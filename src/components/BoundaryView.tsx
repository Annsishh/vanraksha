import { useEffect, useMemo, useRef, useState } from 'react';
import { Gavel, Upload, PenLine, Trash2, Undo2, Check, X, Info } from 'lucide-react';
import { api, type Boundary, type BoundaryKind } from '../lib/api';
import { BOUNDARY_GROUP, timeAgo } from '../lib/format';
import { MapView, type MapPoly } from './MapView';
import { Card } from './ui';
import { LocateButton } from './LocateButton';
import { boundsAround, type Fix } from '../lib/geolocate';

const KINDS: { id: BoundaryKind; hint: string }[] = [
  { id: 'mining_lease', hint: 'Clearing inside is expected; clearing just outside is flagged' },
  { id: 'approved_diversion', hint: 'Forest land diverted under the Forest (Conservation) Act' },
  { id: 'reserved_forest', hint: 'Notified reserved/protected forest — clearing is flagged' },
  { id: 'no_go', hint: 'Any other zone where clearing is prohibited' },
  { id: 'monitoring_area', hint: 'A forest division or range for Autopilot to watch (not used in the legal check)' },
];

export function BoundaryView() {
  const [list, setList] = useState<Boundary[]>([]);
  const [kind, setKind] = useState<BoundaryKind>('mining_lease');
  const [name, setName] = useState('');
  const [note, setNote] = useState('');
  const [drawing, setDrawing] = useState(false);
  const [points, setPoints] = useState<[number, number][]>([]);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [fit, setFit] = useState<[[number, number], [number, number]] | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [you, setYou] = useState<Fix | null>(null);

  const load = () => api.boundaries().then((items) => { setList(items); return items; }).catch(() => [] as Boundary[]);
  // On first load, zoom to everything on file
  useEffect(() => {
    load().then((items) => {
      if (!items.length) return;
      const b = items.reduce((a, x) => ({
        minLat: Math.min(a.minLat, x.bbox.minLat), minLng: Math.min(a.minLng, x.bbox.minLng),
        maxLat: Math.max(a.maxLat, x.bbox.maxLat), maxLng: Math.max(a.maxLng, x.bbox.maxLng),
      }), items[0].bbox);
      setFit([[b.minLat, b.minLng], [b.maxLat, b.maxLng]]);
    });
  }, []);

  const saved = (items: Boundary[]) => {
    setMsg({ ok: true, text: `Saved ${items.length} boundar${items.length === 1 ? 'y' : 'ies'}. Future scans of tiles they touch use them in the legal check.` });
    setName(''); setNote('');
    if (items[0]) setFit([[items[0].bbox.minLat, items[0].bbox.minLng], [items[0].bbox.maxLat, items[0].bbox.maxLng]]);
    load();
  };

  const upload = async (file: File) => {
    setBusy(true); setMsg(null);
    try {
      if (file.size > 5 * 1024 * 1024) throw new Error('File must be 5 MB or smaller');
      saved(await api.uploadBoundary({ kind, name: name.trim() || undefined, note: note.trim() || undefined, text: await file.text() }));
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const finish = async () => {
    if (points.length < 3) return;
    setBusy(true); setMsg(null);
    const ring = [...points, points[0]].map(([lat, lng]) => [lng, lat]);
    try {
      saved(await api.uploadBoundary({ kind, name: name.trim() || undefined, note: note.trim() || undefined, geojson: { type: 'Polygon', coordinates: [ring] } }));
      setDrawing(false); setPoints([]);
    } catch (e) { setMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); }
  };

  const remove = async (id: string) => { await api.deleteBoundary(id).catch(() => {}); load(); };

  const polys: MapPoly[] = useMemo(() => list.map((b) => ({
    id: b.id, rings: b.rings, color: BOUNDARY_GROUP[b.kind].color, dashed: BOUNDARY_GROUP[b.kind].group === 'permitted',
    label: `${b.name} · ${BOUNDARY_GROUP[b.kind].label}`,
  })), [list]);

  return (
    <div className="grid lg:grid-cols-5 gap-6">
      <div className="lg:col-span-2 space-y-6">
        <Card title="Legal boundaries" icon={<Gavel size={16} />}>
          <div className="space-y-4 text-sm">
            <p className="text-white/65">
              Add mining leases, approved forest diversions and no-go zones. Every scan overlays its changed pixels on them and on the official
              protected-area register (WDPA, added automatically). The result is <b>likely illegal</b>, <b>likely permitted</b> or <b>permit unknown</b>.
            </p>
            <div className="space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Type</span>
              <div className="grid grid-cols-2 gap-2">
                {KINDS.map((k) => (
                  <button key={k.id} onClick={() => setKind(k.id)} title={k.hint}
                    className={`rounded-lg border px-3 py-2 text-left text-xs transition-colors ${kind === k.id ? 'border-emerald-400/60 bg-emerald-500/10' : 'border-white/10 bg-black/30 hover:border-white/25'}`}>
                    <span className="flex items-center gap-1.5 font-medium text-white/90">
                      <span className="w-3 h-0.5" style={{ background: BOUNDARY_GROUP[k.id].color }} />{BOUNDARY_GROUP[k.id].label}
                    </span>
                    <span className="text-[10px] text-white/45">{BOUNDARY_GROUP[k.id].group === 'permitted' ? 'Permitted' : 'Restricted'}</span>
                  </button>
                ))}
              </div>
              <p className="text-[11px] text-white/45">{KINDS.find((k) => k.id === kind)?.hint}</p>
            </div>
            <label className="block space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Name</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. ML 2341, M/s Example Mines" className="input" />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Reference (optional)</span>
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. FC proposal no., lease order date" className="input" />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button className="btn-secondary justify-center" disabled={busy || drawing} onClick={() => fileRef.current?.click()}>
                <Upload size={14} /> GeoJSON / KML
              </button>
              <button className="btn-secondary justify-center" disabled={busy} onClick={() => { setDrawing(!drawing); setPoints([]); setMsg(null); }}>
                <PenLine size={14} /> {drawing ? 'Stop drawing' : 'Draw on map'}
              </button>
            </div>
            <LocateButton label="Zoom to my location (to trace a boundary on site)"
              onFix={(f) => { setYou(f); setFit(boundsAround(f.lat, f.lng, 2)); }} />
            <input ref={fileRef} type="file" accept=".geojson,.json,.kml,application/geo+json,application/vnd.google-earth.kml+xml" className="hidden"
              onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
            {drawing && (
              <div className="rounded-lg border border-emerald-400/30 bg-emerald-500/5 p-3 space-y-2">
                <p className="text-xs text-white/75">Click the map to add corners ({points.length} so far). Finish with at least 3.</p>
                <div className="flex gap-2">
                  <button className="btn-primary flex-1 justify-center" disabled={points.length < 3 || busy} onClick={finish}><Check size={14} /> Save polygon</button>
                  <button className="btn-secondary" disabled={!points.length} onClick={() => setPoints((p) => p.slice(0, -1))} title="Undo last corner"><Undo2 size={14} /></button>
                  <button className="btn-secondary" onClick={() => { setDrawing(false); setPoints([]); }} title="Cancel"><X size={14} /></button>
                </div>
              </div>
            )}
            {msg && <p className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-red-300'}`}>{msg.text}</p>}
            <p className="text-[11px] text-white/40 flex gap-1.5"><Info size={12} className="shrink-0 mt-0.5" />
              Lease and diversion maps usually come from the state mines department or the PARIVESH portal (KML). The verdict is a lead for verification, not a legal finding.</p>
          </div>
        </Card>

        <Card title={`On file · ${list.length}`}>
          {list.length ? (
            <ul className="space-y-2">
              {list.map((b) => (
                <li key={b.id} className="rounded-lg border border-white/10 bg-black/30 px-3 py-2 flex items-center gap-3">
                  <span className="w-3 h-0.5 shrink-0" style={{ background: BOUNDARY_GROUP[b.kind].color }} />
                  <button className="flex-1 text-left" onClick={() => setFit([[b.bbox.minLat, b.bbox.minLng], [b.bbox.maxLat, b.bbox.maxLng]])}>
                    <div className="text-sm font-medium">{b.name}</div>
                    <div className="text-[11px] text-white/50">{BOUNDARY_GROUP[b.kind].label}{b.note ? ` · ${b.note}` : ''} · {timeAgo(b.createdAt)}</div>
                  </button>
                  <button onClick={() => remove(b.id)} className="text-white/40 hover:text-red-300" title="Delete boundary"><Trash2 size={14} /></button>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-white/55">No boundaries yet. Protected areas from WDPA are still checked automatically.</p>}
        </Card>
      </div>
      <div className="lg:col-span-3 space-y-2">
        <MapView height={620} initialZoom={5} polygons={polys} you={you} fit={fit} crosshair={drawing}
          onPick={(lat, lng) => drawing && setPoints((p) => [...p, [lat, lng]])}
          draft={drawing ? { mode: 'poly', points } : null} />
        <div className="flex gap-4 text-[11px] text-white/60">
          <span className="flex items-center gap-1.5"><span className="w-4 border-t-2 border-dashed border-[#338ced]" />Permitted (lease, diversion)</span>
          <span className="flex items-center gap-1.5"><span className="w-4 border-t-2 border-[#e24d8b]" />Restricted (reserved forest, no-go)</span>
        </div>
      </div>
    </div>
  );
}
