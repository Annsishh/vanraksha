// CanopyWatch Field — service worker.
//
// Goal: the app opens with no signal. Strategy for the app's own files is
// network-first (always fresh when online) with a cache fallback (offline),
// so it works the same with Vite dev modules and the production build.
// API calls are never cached here: the app keeps its data in IndexedDB and
// decides itself what is stale.

const CACHE = 'cw-field-v1';
const SHELL = ['/mobile-app/', '/mobile-app/manifest.webmanifest', '/mobile-app/icon-192.png', '/mobile-app/icon.svg'];
/** On a weak signal, fall back to the cached copy after this long. */
const NETWORK_TIMEOUT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;  // map tiles, external links
  if (url.pathname.startsWith('/api/')) return;      // data: handled by the app (IndexedDB)
  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const network = fetch(req)
    .then((res) => {
      if (res.ok && res.type === 'basic') cache.put(req, res.clone()).catch(() => {});
      return res;
    })
    .catch(() => null); // offline
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_TIMEOUT_MS, null));
  const fast = await Promise.race([network, timeout]);
  if (fast) return fast;
  const cached = await match(cache, req);
  if (cached) return cached;
  const late = await network; // slow but maybe still coming
  return late ?? new Response('Offline and not saved on this phone yet', { status: 503, headers: { 'Content-Type': 'text/plain' } });
}

/** Page navigations (any /mobile-app/... URL, with or without #hash) fall back to the cached app page. */
async function match(cache, req) {
  const hit = await cache.match(req);
  if (hit) return hit;
  if (req.mode === 'navigate') return cache.match('/mobile-app/');
  return undefined;
}

// Tapping a notification opens (or focuses) the app on that alert
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const id = event.notification.data && event.notification.data.id;
  const target = `/mobile-app/${id ? `#/alert/${encodeURIComponent(id)}` : ''}`;
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find((c) => new URL(c.url).pathname.startsWith('/mobile-app'));
    if (open) {
      await open.focus();
      // navigate() rejects for a tab this worker does not control yet; the app also listens for this message
      open.postMessage({ type: 'open-alert', id });
      if ('navigate' in open) await open.navigate(target).catch(() => {});
      return;
    }
    return self.clients.openWindow(target);
  })());
});
