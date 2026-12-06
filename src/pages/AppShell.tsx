import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowLeft, Bell, Camera, Eye, FlaskConical, Gavel, LayoutDashboard, Moon, Search, Server, Shield, X } from 'lucide-react';
import { api, type AlertEvent, type Health } from '../lib/api';
import { useScanJob } from '../lib/useScanJob';
import { useLiveConnected, useLiveEvent } from '../lib/live';
import { PRIORITY_META } from '../lib/format';
import { ScanView } from '../components/ScanView';
import { WatchlistView } from '../components/WatchlistView';
import { DashboardView } from '../components/DashboardView';
import { ReportView } from '../components/ReportView';
import { RegionView } from '../components/RegionView';
import { BoundaryView } from '../components/BoundaryView';
import { SystemView } from '../components/SystemView';
import { RangerView } from '../components/RangerView';
import { NightWatchView } from '../components/NightWatchView';
import { MyReportsView, CitizenButton } from '../components/MyReportsView';
import { AutopilotView } from '../autopilot/AutopilotView';
import { OfficerButton } from '../components/Verify';
import { LiveBadge } from '../components/ui';
import { Logo } from './Logo';

import type { Tab } from '../lib/route';
import { ForestBackdrop } from '../components/ForestBackdrop';

const TABS: { id: Tab; label: string; icon: React.ComponentType<{ size?: number }> }[] = [
  { id: 'scan', label: 'Scan', icon: Search },
  { id: 'watchlist', label: 'Watchlist', icon: Eye },
  { id: 'dashboard', label: 'Dashboard', icon: LayoutDashboard },
  { id: 'ranger', label: 'Rangers', icon: Shield },
  { id: 'nightwatch', label: 'Night watch', icon: Moon },
  { id: 'system', label: 'System', icon: Server },
  { id: 'boundaries', label: 'Boundaries', icon: Gavel },
  { id: 'report', label: 'Report', icon: Camera },
];
// "My reports" (#/app/me) opens from the citizen chip in the header, keeping the nav on one line

const FEATURE_LABEL: Record<string, string> = {
  roboflow: 'YOLO', isroBhuvan: 'ISRO Bhuvan', wdpa: 'WDPA', sentinel1: 'Sentinel-1', firms: 'NASA FIRMS', telegram: 'Telegram', whatsapp: 'WhatsApp', sms: 'SMS', voice: 'Voice call',
};

export function AppShell({ tab, aoi, region, navigate }: { tab: Tab; aoi?: string; region?: string; navigate: (hash: string) => void }) {
  const job = useScanJob();
  const [health, setHealth] = useState<Health | null>(null);
  const [toasts, setToasts] = useState<AlertEvent[]>([]);
  const connected = useLiveConnected();

  useEffect(() => {
    const load = () => api.health().then(setHealth).catch(() => setHealth({ redis: false }));
    load();
    const t = setInterval(load, 30000);
    return () => clearInterval(t);
  }, []);

  // New alerts pop up wherever the user is
  useLiveEvent(['alert'], (e) => {
    if (e.type !== 'alert' || e.alert.test) return;
    setToasts((t) => [e.alert, ...t].slice(0, 3));
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== e.alert.id)), 9000);
  });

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
  // Simulator and Autopilot are feature flags, not services: being off is not a fault
  const features = Object.entries(health?.features ?? {}).filter(([k]) => k !== 'sim' && k !== 'autopilot' && k !== 'nightwatch');
  const services = health ? [health.redis, kafkaUp, ...features.map(([, v]) => v)] : [];
  const off = features.filter(([, v]) => !v).map(([k]) => FEATURE_LABEL[k] ?? k);

  return (
    <div className="min-h-screen text-white">
      <div className="app-bg" aria-hidden><ForestBackdrop variant="app" /></div>
      <header className="sticky top-0 z-[1000] border-b border-white/[0.07] bg-[#070a08]/80 backdrop-blur-xl">
        <div className="max-w-[1440px] mx-auto px-4 md:px-6 h-16 flex items-center gap-3">
          <button onClick={() => navigate('#/')} className="flex items-center gap-2 text-white/60 hover:text-white shrink-0" title="Back to home">
            <ArrowLeft size={16} /><Logo small />
          </button>
          <nav className="flex gap-0.5 ml-2 overflow-x-auto relative">
            {TABS.map(({ id, label, icon: Icon }) => (
              <button key={id} onClick={() => navigate(`#/app/${id}`)}
                className={`relative flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm whitespace-nowrap transition-colors ${tab === id ? 'text-emerald-200' : 'text-white/55 hover:text-white hover:bg-white/5'}`}>
                {tab === id && <motion.span layoutId="tab-pill" className="absolute inset-0 rounded-lg bg-emerald-500/15 border border-emerald-400/20" transition={{ type: 'spring', bounce: 0.2, duration: 0.4 }} />}
                <span className="relative flex items-center gap-1.5"><Icon size={15} />{label}</span>
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 shrink-0">
            <span className="hidden xl:inline"><LiveBadge connected={connected} /></span>
            {health && (
              <span className="hidden 2xl:flex items-center gap-1.5 text-[11px] text-white/55 whitespace-nowrap"
                title={`Redis ${health.redis ? 'on' : 'off'} · Kafka ${kafkaUp ? 'on' : 'off'}${off.length ? ` · off: ${off.join(', ')}` : ''}`}>
                <span className="w-1.5 h-1.5 rounded-full" style={{ background: health.redis && kafkaUp ? '#0aac23' : '#dc3c3d' }} />
                {services.filter(Boolean).length}/{services.length} services
              </span>
            )}
            {health?.features?.sim && (
              <button className="chip border-amber-400/40 text-amber-200 hover:border-amber-300" onClick={() => navigate('#/sim')} title="3D forest simulator — cut trees, then run a satellite pass through the real pipeline">
                <FlaskConical size={11} /> <span className="hidden sm:inline">Simulator</span>
              </button>
            )}
            <CitizenButton onOpen={() => navigate('#/citizen')} />
            <OfficerButton mode={health?.auth} onSignedIn={() => navigate('#/app/ranger')} />
          </div>
        </div>
      </header>

      <main className="on-forest max-w-[1440px] mx-auto px-4 md:px-6 py-6">
        <AnimatePresence mode="wait">
          <motion.div key={tab} initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.18 }}>
            {tab === 'scan' && <ScanView job={job} onShare={(id) => navigate(`#/app/area/${id}`)} onManageBoundaries={() => navigate('#/app/boundaries')} onOpen={open}
              onOpenRegion={(id) => navigate(`#/app/autopilot/${id}`)} />}
            {tab === 'autopilot' && region && <AutopilotView runId={region} onOpenArea={open} />}
            {tab === 'region' && <RegionView onOpenArea={open} regionId={region} onSelectRegion={(id) => navigate(`#/app/region/${id}`)} />}
            {tab === 'boundaries' && <BoundaryView />}
            {tab === 'watchlist' && <WatchlistView onOpen={open} onRescan={rescan} onOpenAutopilot={(id) => navigate(`#/app/autopilot/${id}`)} />}
            {tab === 'dashboard' && <DashboardView onOpen={open} onOpenAutopilot={(id) => navigate(`#/app/autopilot/${id}`)} />}
            {tab === 'system' && <SystemView />}
            {tab === 'report' && <ReportView onMyReports={() => navigate('#/citizen')} />}
            {tab === 'ranger' && <RangerView onOpen={open} authMode={health?.auth} />}
            {tab === 'nightwatch' && <NightWatchView authMode={health?.auth} enabled={health?.features?.nightwatch} />}
            {tab === 'me' && <MyReportsView onReport={() => navigate('#/app/report')} onOpen={open} />}
          </motion.div>
        </AnimatePresence>
      </main>

      <div className="fixed bottom-4 right-4 z-[1200] space-y-2 w-[340px] max-w-[calc(100vw-2rem)]" aria-live="polite">
        <AnimatePresence>
          {toasts.map((a) => (
            <motion.div key={a.id} initial={{ opacity: 0, x: 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 40 }}
              className="glass p-3 border-l-4 shadow-2xl" style={{ borderLeftColor: PRIORITY_META[a.severity].color }}>
              <div className="flex items-start gap-2">
                <Bell size={15} className="mt-0.5 shrink-0" style={{ color: PRIORITY_META[a.severity].color }} />
                <button className="text-left flex-1" onClick={() => a.aoi_id && open(a.aoi_id)}>
                  <div className="text-[10px] uppercase tracking-wider font-semibold" style={{ color: PRIORITY_META[a.severity].color }}>{PRIORITY_META[a.severity].label} alert</div>
                  <div className="text-sm font-medium">{a.title}</div>
                </button>
                <button className="icon-btn p-1" onClick={() => setToasts((t) => t.filter((x) => x.id !== a.id))} aria-label="Dismiss"><X size={13} /></button>
              </div>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
    </div>
  );
}
