import { Bot, ChevronRight, Loader2 } from 'lucide-react';
import { api } from '../lib/api';
import { useLiveData } from '../lib/live';
import { Card } from '../components/ui';
import { timeAgo } from '../lib/format';

/** Autopilot district runs as cards (Watchlist and Dashboard); each opens its Autopilot view. */
export function AutopilotRuns({ onOpen, className = '' }: { onOpen: (runId: string) => void; className?: string }) {
  const { data } = useLiveData(() => api.autopilotRuns(), ['region'], 30000);
  if (!data?.length) return null;
  return (
    <Card className={className} title={`Autopilot districts · ${data.length}`} icon={<Bot size={16} />}
      subtitle="Whole districts screened tile by tile; the biggest losses get full scans">
      <div className="grid sm:grid-cols-2 xl:grid-cols-3 gap-3">
        {data.map(({ region: r, progress: p, fullScans }) => {
          const pct = p.total ? Math.round(((p.total - p.queued) / p.total) * 100) : 0;
          return (
            <button key={r.id} onClick={() => onOpen(r.id)}
              className="text-left rounded-xl border border-white/10 bg-black/30 hover:border-emerald-400/40 p-3 space-y-2 transition-colors">
              <div className="flex items-center gap-2">
                <p className="font-medium text-sm flex-1 truncate">{r.district ? `${r.district.name}, ${r.district.state}` : r.name}</p>
                {p.queued ? <Loader2 size={13} className="animate-spin text-amber-300" /> : <ChevronRight size={14} className="text-white/40" />}
              </div>
              <div className="h-1.5 rounded-full bg-white/10 overflow-hidden"><div className="h-full bg-emerald-400" style={{ width: `${pct}%` }} /></div>
              <p className="text-[11px] text-white/55">
                {p.queued ? `${p.total - p.queued}/${p.total} screened` : `${p.total} tiles screened`} · {p.flagged} flagged · {fullScans} full scan{fullScans === 1 ? '' : 's'} · {timeAgo(r.createdAt)}
              </p>
            </button>
          );
        })}
      </div>
    </Card>
  );
}
