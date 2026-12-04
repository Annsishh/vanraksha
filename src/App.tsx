import { useEffect, useState } from 'react';
import { Landing } from './pages/Landing';
import { AppShell } from './pages/AppShell';
import { parseRoute } from './lib/route';
import { EvidencePage } from './pages/EvidencePage';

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

  const route = parseRoute(hash);
  if (route.page === 'evidence') return <EvidencePage refId={route.ref} navigate={navigate} />;
  return route.page === 'app' ? <AppShell tab={route.tab} aoi={route.aoi} region={route.region} navigate={navigate} /> : <Landing navigate={navigate} />;
}
