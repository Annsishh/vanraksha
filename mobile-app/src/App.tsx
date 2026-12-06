import { useEffect, useState } from 'react';
import { Bell, BellRing, CloudOff, Leaf, Moon, QrCode, RefreshCw, ShieldCheck, Wifi, X } from 'lucide-react';
import { useField } from './lib/useField';
import { useGeolocation, useHeading } from './lib/device';
import { api, getSession, setSession } from './lib/api';
import { ago, SEVERITY_COLOR } from './lib/alerts';
import { StartScreen } from './components/StartScreen';
import { AlertList } from './components/AlertList';
import { AlertDetail } from './components/AlertDetail';
import { OfficerSheet, SignInSheet } from './components/SignInSheet';
import { QrReceive } from './components/QrReceive';
import { NightWatch } from './components/NightWatch';
import { useNightWatch } from './lib/useNightWatch';
import { QR_TRANSFER } from './lib/features';
import { unpackAlert } from '../../backend/alert_link';
import { ForestBackdrop } from '../../src/components/ForestBackdrop';

const STARTED_KEY = 'canopywatch.field.started';
const AUTH_MODE_KEY = 'canopywatch.field.authMode';
/** Which list is showing: the alerts, or Night watch. */
const VIEW_KEY = 'canopywatch.field.view';
type View = 'alerts' | 'night';

/** The alert packed into an SMS link: #a=<base64url>. */
const linkedAlert = () => {
  const m = location.hash.match(/^#a=([A-Za-z0-9_-]+)/);
  return m ? unpackAlert(m[1]) : null;
};

const routeId = () => {
  const m = location.hash.match(/^#\/alert\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
};

export default function App() {
  // Opening an SMS link starts the shift at once: the ranger wants the spot, not a start screen
  const [started, setStarted] = useState(() => { try { return !!linkedAlert() || sessionStorage.getItem(STARTED_KEY) === '1'; } catch { return false; } });
  const field = useField(started);
  const [openId, setOpenId] = useState<string | null>(routeId());
  const [auth, setAuth] = useState<{ open: boolean; signedIn: boolean } | null>(null);
  const [signIn, setSignIn] = useState(false);
  const [account, setAccount] = useState(false); // "Officer" chip → account sheet (sign out lives there)
  /** Airplane-mode transfer: scanning another phone's QR, and what came of it. */
  const [receiving, setReceiving] = useState(false);
  const [notice, setNotice] = useState<{ ok: boolean; message: string; alertId?: string } | null>(null);
  const { fix, error: gpsError } = useGeolocation(started);
  const heading = useHeading(started);
  const [view, setViewState] = useState<View>(() => { try { return sessionStorage.getItem(VIEW_KEY) === 'night' ? 'night' : 'alerts'; } catch { return 'alerts'; } });
  const setView = (v: View) => { setViewState(v); try { sessionStorage.setItem(VIEW_KEY, v); } catch { /* ignore */ } };
  const night = useNightWatch(field.kv, field.online, started && view === 'night' && !openId);


  // SMS link (#a=…): add the alert from the link and open it — works with mobile data off
  useEffect(() => {
    if (!field.ready) return;
    const go = () => {
      const p = linkedAlert();
      if (!p) return;
      // also when the app was already open on the start screen
      try { sessionStorage.setItem(STARTED_KEY, '1'); } catch { /* ignore */ }
      setStarted(true);
      void field.openFromLink(p).then((id) => {
        history.replaceState(null, '', `#/alert/${encodeURIComponent(id)}`);
        setOpenId(id);
      });
    };
    go();
    window.addEventListener('hashchange', go);
    return () => window.removeEventListener('hashchange', go);
  }, [field.ready]);

  // #/alert/<id> routing (also used by notification taps)
  useEffect(() => {
    const on = () => setOpenId(routeId());
    window.addEventListener('hashchange', on);
    const onMsg = (e: MessageEvent) => { if (e.data?.type === 'open-alert' && e.data.id) location.hash = `#/alert/${encodeURIComponent(e.data.id)}`; };
    navigator.serviceWorker?.addEventListener('message', onMsg);
    return () => { window.removeEventListener('hashchange', on); navigator.serviceWorker?.removeEventListener('message', onMsg); };
  }, []);

  // Offline the server can't say whether a PIN is needed: keep the last answer instead of guessing
  const loadAuth = () => api.me()
    .then((me) => {
      try { localStorage.setItem(AUTH_MODE_KEY, me.open ? 'open' : 'pin'); } catch { /* ignore */ }
      setAuth({ open: me.open, signedIn: me.open || (me.role === 'officer' && !!getSession()) });
    })
    .catch(() => setAuth((a) => {
      if (a) return a;
      let mode: string | null = null;
      try { mode = localStorage.getItem(AUTH_MODE_KEY); } catch { /* ignore */ }
      return mode ? { open: mode === 'open', signedIn: mode === 'open' || !!getSession() } : null;
    }));
  useEffect(() => { void loadAuth(); }, [field.connected]);

  const open = (id: string) => { field.markSeen(id); location.hash = `#/alert/${encodeURIComponent(id)}`; };
  const back = () => { if (history.length > 1 && routeId()) history.back(); else location.hash = ''; };

  if (!started) {
    return (
      <>
        <div className="fixed inset-0 -z-10 pointer-events-none" aria-hidden><ForestBackdrop variant="mobile" /></div>
        <StartScreen onStart={() => { try { sessionStorage.setItem(STARTED_KEY, '1'); } catch { /* ignore */ } setStarted(true); }} />
      </>
    );
  }

  const selected = openId ? field.alerts.find((a) => a.id === openId) : null;
  const status = !field.online ? 'offline' : field.connected ? 'live' : 'connecting';

  return (
    <div className="min-h-dvh flex flex-col max-w-xl mx-auto">
      <div className="fixed inset-0 -z-10 pointer-events-none" aria-hidden><ForestBackdrop variant="mobile" /></div>
      <header className="sticky top-0 z-20 bg-[#070a08]/90 backdrop-blur border-b border-white/[0.06] px-4 py-3 flex items-center gap-3">
        <div className="h-8 w-8 rounded-lg bg-emerald-500/15 grid place-items-center"><Leaf size={17} className="text-emerald-400" /></div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold leading-tight">VanRakshak Field</p>
          <StatusLine status={status} lastSync={field.lastSync} />
        </div>
        {field.pending.length + field.relays.length > 0 && <span className="chip border-amber-400/30 text-amber-200">{field.pending.length + field.relays.length} to send</span>}
        {QR_TRANSFER && (
          <button className="chip" onClick={() => { setNotice(null); setReceiving(true); }} aria-label="Receive an alert or a check from another phone by QR">
            <QrCode size={12} className="text-emerald-300" />Receive
          </button>
        )}
        {auth && (
          <button className="chip" onClick={() => (auth.open ? undefined : auth.signedIn ? setAccount(true) : setSignIn(true))}
            aria-label={auth.signedIn ? 'Officer signed in' : 'Officer sign-in'}>
            <ShieldCheck size={12} className={auth.signedIn ? 'text-emerald-400' : 'text-white/40'} />
            {auth.open ? 'Open' : auth.signedIn ? 'Officer' : 'Sign in'}
          </button>
        )}
        <button className="p-2 -mr-2 text-white/50 active:text-white" onClick={() => { void field.refresh(); void field.flush(); if (view === 'night') void night.refresh(); }} aria-label="Sync now">
          <RefreshCw size={16} />
        </button>
      </header>
      {/* Demo switch from the Receive screen: impossible to miss while it is on */}
      {QR_TRANSFER && field.demoCorrupt && (
        <div className="bg-red-600 text-white text-xs px-4 py-2 flex items-center gap-3" role="status">
          <span className="flex-1">Demo on: checks this phone uploads for others are corrupted on purpose.</span>
          <button className="underline font-semibold shrink-0" onClick={() => field.setDemoCorrupt(false)}>Turn off</button>
        </div>
      )}

      {field.banner && field.banner.id !== openId && (
        <button onClick={() => { open(field.banner!.id); field.dismissBanner(); }}
          className="animate-slide-down fixed top-2 inset-x-2 z-30 max-w-xl mx-auto text-left rounded-2xl p-3.5 shadow-2xl flex gap-3 items-start border"
          style={{ background: '#1a0f0c', borderColor: SEVERITY_COLOR[field.banner.severity] }}>
          <BellRing size={20} className="shrink-0 mt-0.5 animate-pulse" style={{ color: SEVERITY_COLOR[field.banner.severity] }} />
          <span className="flex-1 min-w-0">
            <span className="block text-[11px] font-bold tracking-wider" style={{ color: SEVERITY_COLOR[field.banner.severity] }}>
              NEW {field.banner.severity.toUpperCase()} ALERT · TAP TO OPEN
            </span>
            <span className="block text-sm font-semibold mt-0.5">{field.banner.title}</span>
            {field.banner.dispatch?.note && <span className="block text-xs text-white/70 mt-0.5 line-clamp-2">“{field.banner.dispatch.note}”</span>}
          </span>
          <span role="button" aria-label="Dismiss" className="p-1 text-white/40" onClick={(e) => { e.stopPropagation(); field.dismissBanner(); }}><X size={16} /></span>
        </button>
      )}

      {notice && (
        <div className={`mx-4 mt-3 rounded-xl border px-3 py-2.5 text-sm flex gap-2 items-start ${notice.ok ? 'border-emerald-400/30 bg-emerald-500/10 text-emerald-100' : 'border-red-400/40 bg-red-500/10 text-red-100'}`}>
          <span className="flex-1">{notice.message}</span>
          {notice.alertId && field.alerts.some((a) => a.id === notice.alertId) && openId !== notice.alertId && (
            <button className="underline shrink-0" onClick={() => open(notice.alertId!)}>Open</button>
          )}
          <button onClick={() => setNotice(null)} aria-label="Dismiss" className="shrink-0"><X size={14} /></button>
        </div>
      )}

      <main className="flex-1 px-4 py-4">
        {selected
          ? <AlertDetail alert={selected} field={field} fix={fix} gpsError={gpsError} heading={heading} onBack={back}
              needSignIn={!!auth && !auth.signedIn} onSignIn={() => setSignIn(true)} />
          : openId && field.ready
            ? <div className="card p-4 text-sm text-white/60">This alert is not on this phone. <button className="text-emerald-300 underline" onClick={back}>Back to list</button></div>
            : (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2" role="tablist" aria-label="Choose a list">
                  {([['alerts', 'Alerts', Bell], ['night', 'Night watch', Moon]] as const).map(([v, label, Icon]) => (
                    <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)}
                      className={`flex items-center justify-center gap-2 rounded-xl border py-2.5 text-sm font-semibold ${view === v ? 'border-emerald-400/50 bg-emerald-500/15 text-white' : 'border-white/10 bg-[#0c110d]/85 text-white/60'}`}>
                      <Icon size={15} className={view === v ? 'text-emerald-300' : ''} />{label}
                    </button>
                  ))}
                </div>
                {view === 'night'
                  ? <NightWatch night={night} fix={fix} gpsError={gpsError} needSignIn={!!auth && !auth.signedIn} onSignIn={() => setSignIn(true)} />
                  : <AlertList field={field} fix={fix} onOpen={open} />}
              </div>
            )}
      </main>

      <footer className="px-4 pb-4 pt-2 text-[11px] text-white/35 text-center">
        {field.alerts.length} alerts · {field.savedImages.size} with images saved on this phone
        {field.relays.length > 0 && ` · ${field.relays.length} relayed check(s) waiting for signal`}
        {!field.persistent && field.ready && ' · offline storage unavailable in this browser mode'}
        {field.syncError && field.online && <span className="block text-amber-300/70">Sync: {field.syncError}</span>}
      </footer>

      {QR_TRANSFER && receiving && (
        <QrReceive onClose={() => setReceiving(false)} demoCorrupt={field.demoCorrupt} onDemoCorrupt={field.setDemoCorrupt}
          onDone={(env, intact) => { setReceiving(false); void field.receivePacket(env, intact).then(setNotice); }} />
      )}

      {signIn && <SignInSheet onClose={() => setSignIn(false)} onDone={() => { setSignIn(false); void loadAuth(); void field.flush(); void night.refresh(); }} />}
      {account && <OfficerSheet onClose={() => setAccount(false)} onSignOut={() => { setSession(null); void night.forget(); setAccount(false); void loadAuth(); }} />}
    </div>
  );
}

function StatusLine({ status, lastSync }: { status: 'live' | 'connecting' | 'offline'; lastSync: string | null }) {
  const meta = {
    live: { dot: 'bg-emerald-400 animate-pulse', text: 'Live · alerts arrive instantly', icon: <Wifi size={11} /> },
    // Online without the live stream (e.g. behind a proxy that holds it back): the app checks every 10 s
    connecting: { dot: 'bg-emerald-400', text: 'Online', icon: <Wifi size={11} /> },
    offline: { dot: 'bg-white/30', text: `No signal · showing saved alerts${lastSync ? ` (synced ${ago(lastSync)})` : ''}`, icon: <CloudOff size={11} /> },
  }[status];
  return (
    <p className="text-[11px] text-white/50 flex items-center gap-1.5 truncate">
      <span className={`h-1.5 w-1.5 rounded-full ${meta.dot}`} />{meta.text}
    </p>
  );
}
