import { lazy, Suspense, useEffect, useState } from 'react';
import { Landing } from './pages/Landing';
import { AppShell } from './pages/AppShell';
import { parseRoute, resolveRoute } from './lib/route';
import { useCitizen } from './lib/citizen';
import { CitizenPortal } from './pages/CitizenPortal';
import { EvidencePage } from './pages/EvidencePage';

// three.js is big: the simulator is its own chunk, loaded only on #/sim
const SimPage = lazy(() => import('./sim/SimPage'));

export default function App() {
  const [hash, setHash] = useState(window.location.hash);
  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  const navigate = (next: string) => {
    if (next !== window.location.hash) window.location.hash = next;
    // In-page anchors (#how) keep their scroll; page changes start at the top
    if (next.startsWith('#/')) window.scrollTo({ top: 0 });
  };

  const citizen = useCitizen();
  const { route, redirect } = resolveRoute(parseRoute(hash), { citizen: !!citizen });
  // Keep the address bar honest (a citizen typing #/app/scan lands on #/citizen)
  useEffect(() => { if (redirect && window.location.hash !== redirect) window.location.replace(redirect); }, [redirect]);

  if (route.page === 'citizen') return <CitizenPortal view={route.view} navigate={navigate} />;
  if (route.page === 'evidence') return <EvidencePage refId={route.ref} navigate={navigate} />;
  if (route.page === 'sim') {
    return (
      <Suspense fallback={<div className="min-h-screen grid place-items-center text-white/60 text-sm">Loading the forest simulator…</div>}>
        <SimPage navigate={navigate} />
      </Suspense>
    );
  }
  return route.page === 'app' ? <AppShell tab={route.tab} aoi={route.aoi} region={route.region} navigate={navigate} /> : <Landing navigate={navigate} />;
}
