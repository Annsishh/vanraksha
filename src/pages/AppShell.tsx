import { useEffect, useState } from 'react';
import { ArrowLeft, Camera, Eye, Gavel, Grid3x3, LayoutDashboard, Search } from 'lucide-react';
import { api, type Health } from '../lib/api';
import { useScanJob } from '../lib/useScanJob';
import { ScanView } from '../components/ScanView';
import { WatchlistView } from '../components/WatchlistView';
import { DashboardView } from '../components/DashboardView';
import { ReportView } from '../components/ReportView';
import { RegionView } from '../components/RegionView';
import { BoundaryView } from '../components/BoundaryView';
import { Logo } from './Logo';

import type { Tab } from '../lib/route';

const TABS: { id: Tab; label: string; icon: React.ComponentType<{ size?: number }> }[] = [
  { id: 'scan', label: 'Scan', icon: Search },
  { id: 'region', label: 'Region scan', icon: Grid3x3 },
  { id: 'watchlist', label: 'Watchlist', icon: Eye },
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'boundaries', label: 'Boundaries', icon: Gavel },
  { id: 'report', label: 'Report', icon: Camera },
];

const FEATURE_LABEL: Record<string, string> = {
  roboflow: 'YOLO', isroBhuvan: 'ISRO Bhuvan', wdpa: 'WDPA', sentinel1: 'Sentinel-1', firms: 'NASA FIRMS', telegram: 'Telegram', whatsapp: 'WhatsApp', sms: 'SMS', voice: 'Voice call',
};

export function AppShell({ tab, aoi, region, navigate }: { tab: Tab; aoi?: string; region?: string; navigate: (hash: string) => void }) {
  const job = useScanJob();
  const [health, setHealth] = useState<Health | null>(null);

  useEffect(() => {
    const load = () => api.health().then(setHealth).catch(() => setHealth({ redis: false }));
    load();
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, []);

  // Deep link (#/app/area/<id>) → load that area's latest result
  useEffect(() => { if (aoi) load(aoi); }, [aoi]);

  const open = (aoiId: string) => navigate(`#/app/area/${aoiId}`);
  const load = async (aoiId: string) => {
    try {
      const rec = await api.history(aoiId);
      if (rec.status === 'done') job.show(rec);
      else job.poll(aoiId);
    } catch {
      job.poll(aoiId);
    }
  };
  const rescan = (aoiId: string) => { navigate('#/app/scan'); job.rescan(aoiId); };

  const kafkaUp = !!health?.kafka?.producer || !!health?.kafka?.scanWorker;

  return (
    <div className="min-h-screen bg-[#0b0f0c] text-white">
      <header className="sticky top-0 z-[1000] border-b border-white/10 bg-[#0b0f0c]/90 backdrop-blur">
        <div className="max-w-[1400px] mx-auto px-4 md:px-6 h-16 flex items-center gap-4">
          <button onClick={() => navigate('#/')} className="flex items-center gap-2 text-white/60 hover:text-white" title="Back to home">
            <ArrowLeft size={16} /><Logo small />
          </button>
          <nav className="flex gap-1 ml-2 overflow-x-auto">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button key={id} onClick={() => navigate(`#/app/${id}`)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm whitespace-nowrap transition-colors ${tab === id ? 'bg-emerald-500/15 text-emerald-300' : 'text-white/60 hover:text-white hover:bg-white/5'}`}>
                <Icon size={15} />{label}
              </button>
            ))}
          </nav>
          {health && (() => {
            const all = [health.redis, kafkaUp, ...Object.values(health.features ?? {})];
            const on = all.filter(Boolean).length;
            const off = Object.entries(health.features ?? {}).filter(([, v]) => !v).map(([k]) => FEATURE_LABEL[k] ?? k);
            return (
              <span className="ml-auto hidden lg:flex 2xl:hidden items-center gap-1.5 text-[11px] text-white/60 whitespace-nowrap"
                title={`Redis ${health.redis ? 'on' : 'off'} · Kafka ${kafkaUp ? 'on' : 'off'}${off.length ? ` · off: ${off.join(', ')}` : ''}`}>
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: health.redis && kafkaUp ? '#0aac23' : '#dc3c3d' }} />
                {on}/{all.length} services on
              </span>
            );
          })()}
          <div className="ml-auto hidden 2xl:flex items-center gap-3 text-[11px] text-white/55">
            <Dot ok={health?.redis} label="Redis" />
            <Dot ok={health ? kafkaUp : undefined} label="Kafka" />
            {health?.features && Object.entries(health.features).map(([k, v]) => <Dot key={k} ok={v} label={FEATURE_LABEL[k] ?? k} />)}
          </div>
        </div>
      </header>
      <main className="max-w-7xl mx-auto px-4 md:px-6 py-6">
        {tab === 'scan' && <ScanView job={job} onShare={(id) => navigate(`#/app/area/${id}`)} onManageBoundaries={() => navigate('#/app/boundaries')} />}
        {tab === 'region' && <RegionView onOpenArea={open} regionId={region} onSelectRegion={(id) => navigate(`#/app/region/${id}`)} />}
        {tab === 'boundaries' && <BoundaryView />}
        {tab === 'watchlist' && <WatchlistView onOpen={open} onRescan={rescan} />}
        {tab === 'dashboard' && <DashboardView onOpen={open} />}
        {tab === 'report' && <ReportView />}
      </main>
    </div>
  );
}

function Dot({ ok, label }: { ok: boolean | undefined; label: string }) {
  const color = ok === undefined ? '#9c9c9c' : ok ? '#0aac23' : '#6b7280';
  return (
    <span className="flex items-center gap-1 whitespace-nowrap" title={`${label}: ${ok === undefined ? 'checking' : ok ? 'on' : 'off — add its key in .env'}`}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: color }} />
      <span className={ok ? 'text-white/70' : 'text-white/35 line-through decoration-white/20'}>{label}</span>
    </span>
  );
}
