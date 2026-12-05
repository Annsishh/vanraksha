import { useEffect, useMemo, useState } from 'react';
import { ArrowLeft, FlaskConical, Loader2, ShieldAlert, TreePine } from 'lucide-react';
import { fromWireEvent, makeWorld0, worldAt, type SimSessionInfo } from '../../backend/sim/model';
import { api, type Health } from '../lib/api';
import { useSession } from '../lib/auth';
import { OfficerButton } from '../components/Verify';
import { ForestScene } from './ForestScene';
import { treeLayout } from './geometry';
import { simApi, savedSessionId, saveSessionId, SimApiError } from './api';

// ---------------------------------------------------------------------------
// #/sim — the 3D forest simulator. Clearly labelled SIMULATION: the forest is
// simulated, the satellite analysis that judges it is the real pipeline.
// ---------------------------------------------------------------------------

type LoadState = { kind: 'loading' } | { kind: 'off' } | { kind: 'signin' } | { kind: 'error'; message: string } | { kind: 'ready' };

export default function SimPage({ navigate }: { navigate: (hash: string) => void }) {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [session, setSession] = useState<SimSessionInfo | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const officer = useSession();

  useEffect(() => { api.health().then(setHealth).catch(() => {}); }, []);

  // Resume the last session on this browser, or start one
  useEffect(() => {
    let live = true;
    (async () => {
      try { await simApi.config(); } catch (e) {
        if (live) setState((e as SimApiError).status === 404 ? { kind: 'off' } : { kind: 'error', message: (e as Error).message });
        return;
      }
      const id = savedSessionId();
      if (id) {
        try {
          const s = await simApi.get(id);
          if (live) { setSession(s); setState({ kind: 'ready' }); }
          return;
        } catch { /* expired or from another server: start a new one */ }
      }
      try {
        const s = await simApi.create();
        saveSessionId(s.id);
        if (live) { setSession(s); setState({ kind: 'ready' }); }
      } catch (e) {
        if (live) setState((e as SimApiError).status === 401 ? { kind: 'signin' } : { kind: 'error', message: (e as Error).message });
      }
    })();
    return () => { live = false; };
  }, [officer?.token]);

  const world0 = useMemo(() => (session ? makeWorld0(session.seed) : null), [session?.seed]);
  const layout = useMemo(() => (world0 && session ? treeLayout(world0, session.seed) : []), [world0]);
  // What the forest looks like now: every cut so far (cuts happen the day after the last pass)
  const world = useMemo(
    () => (session && world0 ? worldAt(world0, session.events.map(fromWireEvent), session.clockDay + 1) : null),
    [session, world0],
  );
  const strictPa = session?.protectedAreas.find((p) => p.strict);

  return (
    <div className="h-screen w-screen flex flex-col bg-[#070a08] text-white overflow-hidden">
      <header className="h-14 shrink-0 border-b border-white/10 bg-[#0b100c] px-3 md:px-5 flex items-center gap-3 z-10">
        <button onClick={() => navigate('#/app/scan')} className="flex items-center gap-1.5 text-white/60 hover:text-white text-sm shrink-0">
          <ArrowLeft size={16} /><span className="hidden sm:inline">VanRakshak</span>
        </button>
        <span className="flex items-center gap-1.5 rounded-md bg-amber-400 text-black text-[11px] font-bold tracking-wider px-2 py-1 shrink-0">
          <FlaskConical size={13} /> SIMULATION
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold leading-tight truncate">{session?.name ?? 'Forest simulator'}</p>
          <p className="text-[11px] text-white/55 truncate">
            {session ? `${session.coords.lat.toFixed(3)}, ${session.coords.lng.toFixed(3)} · 1.28 km tile` : 'Simulated forest · real satellite analysis'}
            {strictPa && ` · inside ${strictPa.name} (${strictPa.kind})`}
          </p>
        </div>
        <div className="ml-auto shrink-0"><OfficerButton mode={health?.auth} /></div>
      </header>

      <main className="relative flex-1 min-h-0">
        {state.kind === 'ready' && world && <ForestScene world={world} layout={layout} />}
        {state.kind !== 'ready' && (
          <div className="absolute inset-0 grid place-items-center p-6">
            <div className="max-w-md text-center space-y-3">
              {state.kind === 'loading' && <p className="text-white/60 text-sm flex items-center gap-2 justify-center"><Loader2 size={16} className="animate-spin" />Growing the forest…</p>}
              {state.kind === 'off' && (<>
                <TreePine size={32} className="mx-auto text-white/40" />
                <p className="font-semibold">The forest simulator is switched off</p>
                <p className="text-sm text-white/60">Set <code className="text-emerald-300">SIM_ENABLED=true</code> in <code>.env</code> and restart the server.</p>
              </>)}
              {state.kind === 'signin' && (<>
                <ShieldAlert size={32} className="mx-auto text-amber-300" />
                <p className="font-semibold">Officer sign-in needed</p>
                <p className="text-sm text-white/60">A satellite pass sends real (labelled) alerts, so the simulator is for signed-in officers. Use “Officer sign-in” at the top right.</p>
              </>)}
              {state.kind === 'error' && <p className="text-sm text-red-300">{state.message}</p>}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
