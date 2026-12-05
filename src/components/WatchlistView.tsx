import { useCallback, useEffect, useRef, useState } from 'react';
import { Eye, RefreshCw, Trash2 } from 'lucide-react';
import { api, type WatchEntry } from '../lib/api';
import { useLiveEvent } from '../lib/live';
import { DRIVER_META, PRIORITY_META, fmtHa, timeAgo } from '../lib/format';
import { MapView } from './MapView';
import { Card, PriorityBadge } from './ui';
import { VerdictBadge } from './AdvancedChecks';
import { AutopilotRuns } from '../autopilot/AutopilotRuns';

const RANK = { critical: 0, high: 1, medium: 2, low: 3, pending: 4 } as const;

export function WatchlistView({ onOpen, onRescan, onOpenAutopilot }: { onOpen: (aoiId: string) => void; onRescan: (aoiId: string) => void; onOpenAutopilot?: (runId: string) => void }) {
  const [watches, setWatches] = useState<WatchEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    api.watches().then((w) => { setWatches(w); setError(null); }).catch((e) => setError(e.message));
  }, []);
  useEffect(() => { load(); const t = setInterval(load, 60000); return () => clearInterval(t); }, [load]);
  // Live: a finished scan or a new/removed watch shows up at once (the poll is only a fallback)
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useLiveEvent(['watch', 'scan'], (e) => {
    if (e.type === 'scan' && e.status !== 'done' && e.status !== 'failed') return; // skip per-stage progress
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(load, 300);
  });

  const sorted = [...(watches ?? [])].sort((a, b) =>
    RANK[a.lastPriority ?? 'pending'] - RANK[b.lastPriority ?? 'pending'] || (b.lastLostSqKm ?? 0) - (a.lastLostSqKm ?? 0));

  return (
    <div className="space-y-6">
    {onOpenAutopilot && <AutopilotRuns onOpen={onOpenAutopilot} />}
    <div className="grid grid-cols-1 lg:grid-cols-5 gap-6">
      <Card className="lg:col-span-3" title={`Active watchlist · ${watches?.length ?? 0} areas`} icon={<Eye size={16} />}
        action={<span className="text-[11px] text-white/40">Rescanned automatically every 24 h</span>}>
        {error && <p className="text-sm text-red-300">{error}</p>}
        {watches && !watches.length && <p className="text-sm text-white/60">Nothing watched yet — scan an area to add it.</p>}
        <div className="divide-y divide-white/5">
          {sorted.map((w) => (
            <div key={w.aoi_id} className="py-3 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <button onClick={() => onOpen(w.aoi_id)} className="font-medium hover:text-emerald-300 truncate text-left">{w.name}</button>
                  <PriorityBadge priority={w.lastPriority ?? 'pending'} small />
                  {w.lastLegal === 'likely_illegal' && <VerdictBadge verdict="likely_illegal" small />}
                  {w.protected && <span className="text-[10px] text-red-300 uppercase tracking-wider">Protected</span>}
                </div>
                <div className="text-[11px] text-white/50 mt-0.5">
                  {w.state ?? '—'} · new loss {fmtHa(w.lastLostSqKm ?? 0)} · scanned {timeAgo(w.lastScanAt)}
                  {w.lastDrivers?.length ? ` · ${w.lastDrivers.map((d) => DRIVER_META[d].label).join(', ')}` : ''}
                </div>
              </div>
              <button title="Rescan now" onClick={() => onRescan(w.aoi_id)} className="icon-btn"><RefreshCw size={14} /></button>
              <button title="Stop watching" onClick={() => api.removeWatch(w.aoi_id).then(load)} className="icon-btn hover:text-red-300"><Trash2 size={14} /></button>
            </div>
          ))}
        </div>
      </Card>
      <div className="lg:col-span-2">
        <MapView height={520} satellite={false} initialZoom={5}
          points={sorted.map((w) => ({
            id: w.aoi_id, lat: w.coords.lat, lng: w.coords.lng,
            color: PRIORITY_META[w.lastPriority ?? 'pending'].color,
            label: `${w.name} · ${PRIORITY_META[w.lastPriority ?? 'pending'].label}`,
            onClick: () => onOpen(w.aoi_id),
          }))} />
      </div>
    </div>
    </div>
  );
}
