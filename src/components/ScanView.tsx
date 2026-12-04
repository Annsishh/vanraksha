import { useEffect, useState } from 'react';
import { MapPin, Search, AlertTriangle } from 'lucide-react';
import { MapView } from './MapView';
import { ResultView } from './ResultView';
import { Card, Spinner } from './ui';
import { LocateButton } from './LocateButton';
import type { Fix } from '../lib/geolocate';
import { PRESETS } from '../lib/format';
import type { useScanJob } from '../lib/useScanJob';

const STEPS = [
  'Queued on Kafka (area-monitoring-requests)',
  'Finding the clearest Sentinel-2 scene in each window (cloud-masked per pixel)',
  'YOLOv11 segmentation on every clear image',
  'Year-over-year spectral change: canopy loss, soil, built-up, burn, water',
  'Pass-to-pass change between the two newest clear images (clearing done in days)',
  'Sentinel-1 radar backscatter change (sees through cloud)',
  'Context: ISRO Bhuvan, protected areas, OpenStreetMap, NASA FIRMS, terrain & rain',
  'Legal check against protected areas, leases and approved diversions',
  'Scoring priority, carbon and flood risk; alert check in Redis',
];

function parse(text: string): { lat: number; lng: number } | null {
  const parts = text.split(',').map((s) => Number(s.trim()));
  if (parts.length !== 2 || parts.some((n) => !Number.isFinite(n))) return null;
  const [lat, lng] = parts;
  return Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? { lat, lng } : null;
}

export function ScanView({ job, onShare, onManageBoundaries }: {
  job: ReturnType<typeof useScanJob>; onShare?: (aoiId: string) => void; onManageBoundaries?: () => void;
}) {
  const [text, setText] = useState('15.0583, 76.6271');
  const [name, setName] = useState('Sandur iron-ore belt');
  const coords = parse(text);
  const running = job.state.phase === 'running';
  const [elapsed, setElapsed] = useState(0);
  const [you, setYou] = useState<Fix | null>(null);

  useEffect(() => {
    if (job.state.phase !== 'running') return;
    const startedAt = job.state.startedAt;
    const t = setInterval(() => setElapsed(Math.round((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(t);
  }, [job.state.phase, job.state.phase === 'running' ? job.state.startedAt : 0]);

  // Once a scan finishes, give it a shareable URL
  useEffect(() => {
    if (job.state.phase === 'done' && !window.location.hash.includes(job.state.aoiId)) onShare?.(job.state.aoiId);
  }, [job.state.phase === 'done' ? job.state.aoiId : null]);

  const pick = (lat: number, lng: number) => { setText(`${lat.toFixed(5)}, ${lng.toFixed(5)}`); setName(''); };

  return (
    <div className="space-y-6">
      <div className="grid lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-2" title="Area of interest" icon={<MapPin size={16} />}>
          <div className="space-y-4">
            <label className="block space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Coordinates (lat, lng)</span>
              <input value={text} onChange={(e) => setText(e.target.value)} placeholder="12.50, 75.80"
                className={`input font-mono ${coords ? '' : 'border-red-500/60'}`} />
            </label>
            <label className="block space-y-1.5">
              <span className="text-[11px] uppercase tracking-wider text-white/50">Name (optional)</span>
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Kodagu block 4" className="input" />
            </label>
            <LocateButton onFix={(f) => { setYou(f); setText(`${f.lat.toFixed(5)}, ${f.lng.toFixed(5)}`); setName('My location'); }} />
            <button disabled={!coords || running} onClick={() => coords && job.start(coords, name || undefined)} className="btn-primary w-full justify-center py-3">
              <Search size={16} /> {running ? 'Scanning…' : 'Scan & add to watchlist'}
            </button>
            <p className="text-[11px] text-white/45">Click the map to pick a point. The model analyses a 1.28 km tile (green square) at 10 m resolution.</p>
            <div>
              <div className="text-[11px] uppercase tracking-wider text-white/50 mb-2">Demo locations</div>
              <div className="space-y-2">
                {PRESETS.map((p) => (
                  <button key={p.name} onClick={() => { setText(`${p.lat}, ${p.lng}`); setName(p.name); }}
                    className="w-full text-left rounded-lg border border-white/10 hover:border-emerald-400/50 bg-black/30 px-3 py-2 transition-colors">
                    <div className="text-sm font-medium">{p.name} <span className="text-white/45 font-normal">· {p.region}</span></div>
                    <div className="text-[11px] text-white/55">{p.shows}</div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        </Card>
        <div className="lg:col-span-3">
          <MapView height={480} selected={coords} onPick={pick} you={you} initialZoom={coords ? 13 : 5}
            center={coords ? [coords.lat, coords.lng] : undefined} />
        </div>
      </div>

      {job.state.phase === 'running' && (
        <Card title="Scan in progress" icon={<Search size={16} />}>
          <Spinner label={`${job.state.status === 'processing' ? 'Processing' : 'Queued'} · ${elapsed}s (usually 15–60 s)`} />
          <ol className="mt-4 space-y-1.5 text-sm text-white/65 list-decimal pl-5">
            {STEPS.map((s) => <li key={s}>{s}</li>)}
          </ol>
        </Card>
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
    </div>
  );
}
