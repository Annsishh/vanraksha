import { useEffect, useState } from 'react';
import { ArrowLeft, Camera, FileText, LogOut, UserRound } from 'lucide-react';
import { Logo } from './Logo';
import { ForestBackdrop } from '../components/ForestBackdrop';
import { MyReportsView, CitizenAuthCard } from '../components/MyReportsView';
import { ReportView } from '../components/ReportView';
import { OfficerButton } from '../components/Verify';
import { api } from '../lib/api';
import { setCitizen, useCitizen } from '../lib/citizen';
import type { CitizenView } from '../lib/route';

// The citizen's own page: report a sighting and follow your reports. Nothing
// else: no scanning, watchlist, dashboards or ranger tools. Those stay
// in the officer app (#/app), which a signed-in citizen is never routed to.

const VIEWS: { id: CitizenView; label: string; icon: typeof FileText; hash: string }[] = [
  { id: 'reports', label: 'My reports', icon: FileText, hash: '#/citizen' },
  { id: 'report', label: 'Report a sighting', icon: Camera, hash: '#/citizen/report' },
];

export function CitizenPortal({ view, navigate }: { view: CitizenView; navigate: (hash: string) => void }) {
  const citizen = useCitizen();
  const [authMode, setAuthMode] = useState<'pin' | 'open' | undefined>();
  useEffect(() => { api.health().then((h) => setAuthMode(h.auth)).catch(() => {}); }, []);

  const signOut = () => { setCitizen(null); navigate('#/'); };

  return (
    <div className="min-h-screen text-white">
      <div className="app-bg" aria-hidden><ForestBackdrop variant="app" /></div>
      <header className="sticky top-0 z-[1000] border-b border-white/[0.07] bg-[#070a08]/80 backdrop-blur-xl">
        <div className="max-w-6xl mx-auto px-4 md:px-6 h-16 flex items-center gap-3">
          <button onClick={() => navigate('#/')} className="flex items-center gap-2 text-white/60 hover:text-white shrink-0" title="Back to home">
            <ArrowLeft size={16} /><Logo small />
          </button>
          <span className="hidden sm:inline chip border-emerald-400/25 text-emerald-200">Citizen</span>
          <nav className="flex gap-0.5 ml-2 overflow-x-auto" aria-label="Citizen pages">
            {VIEWS.map(({ id, label, icon: Icon, hash }) => (
              <button key={id} onClick={() => navigate(hash)} aria-current={view === id ? 'page' : undefined}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm whitespace-nowrap transition-colors border ${view === id ? 'text-emerald-200 bg-emerald-500/15 border-emerald-400/20' : 'text-white/60 border-transparent hover:text-white hover:bg-white/5'}`}>
                <Icon size={15} />{label}
              </button>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2 shrink-0">
            {citizen ? (
              <>
                <span className="hidden md:flex chip"><UserRound size={11} className="text-emerald-400" />{citizen.user.name.split(' ')[0]}</span>
                <button className="chip hover:border-white/25" onClick={signOut} title="Sign out of your citizen account"><LogOut size={11} /> Sign out</button>
              </>
            ) : null}
            {/* Forest staff can still switch: this signs the citizen out and opens the ranger desk */}
            <OfficerButton mode={authMode} onSignedIn={() => navigate('#/app/ranger')} />
          </div>
        </div>
      </header>

      <main className="on-forest max-w-6xl mx-auto px-4 md:px-6 py-6">
        {view === 'report' ? (
          <ReportView onMyReports={() => navigate('#/citizen')} showRecent={false} />
        ) : citizen ? (
          <MyReportsView onReport={() => navigate('#/citizen/report')} />
        ) : (
          <div className="space-y-4">
            <div>
              <h1 className="text-2xl font-bold tracking-tight">Citizen reports</h1>
              <p className="text-sm text-white/60">Sign in to see every report you have sent and what forest officers did about it.
                {' '}Or <button className="text-emerald-300 underline" onClick={() => navigate('#/citizen/report')}>report without an account</button>.</p>
            </div>
            <CitizenAuthCard />
          </div>
        )}
      </main>
    </div>
  );
}
