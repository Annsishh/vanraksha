import express from 'express';
import path from 'path';

// ---------------------------------------------------------------------------
// The ranger phone app (mobile-app/) is a PWA served by this same server at
// /mobile-app/. Vite serves its pages and modules (dev) or dist/ does (prod);
// this mounts the files that must keep fixed URLs in both modes: the service
// worker (its URL defines its scope), the web manifest and the icons.
// ---------------------------------------------------------------------------

export const FIELD_APP_BASE = '/mobile-app';

export function mountFieldAppStatic(app: express.Express, publicDir = path.join(process.cwd(), 'mobile-app', 'public')) {
  app.use(FIELD_APP_BASE, express.static(publicDir, {
    index: false,
    setHeaders: (res, file) => {
      // A stale service worker would pin phones to an old app forever
      if (file.endsWith('sw.js')) {
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Service-Worker-Allowed', `${FIELD_APP_BASE}/`);
      }
      if (file.endsWith('.webmanifest')) res.setHeader('Content-Type', 'application/manifest+json');
    },
  }));
}

/** Production: /mobile-app/* (except real files) → the built phone app page. */
export function mountFieldAppFallback(app: express.Express, distDir: string) {
  const page = path.join(distDir, 'mobile-app', 'index.html');
  app.get([FIELD_APP_BASE, `${FIELD_APP_BASE}/*`], (_req, res) => res.sendFile(page));
}

const VIRTUAL_NIC = /vethernet|wsl|hyper-v|virtualbox|vmware|docker|vbox|loopback|bluetooth|tailscale|zerotier/i;
const WIFI_NIC = /wi-?fi|wlan|wireless|^wl/i;

/**
 * Orders this PC's IPv4 addresses by how likely a phone on the same Wi-Fi can
 * reach them: Wi-Fi first, then Ethernet, then Docker/WSL/VirtualBox adapters
 * (172.16–31.x, 192.168.56.x), which phones can never reach.
 */
export function lanAddresses(nics: Record<string, { address: string; family: string | number; internal: boolean }[] | undefined>): string[] {
  const rank = (name: string, ip: string) => {
    if (VIRTUAL_NIC.test(name) || /^192\.168\.56\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 3;
    if (/^169\.254\./.test(ip)) return 4; // no DHCP lease
    return WIFI_NIC.test(name) ? 0 : 1;
  };
  return Object.entries(nics)
    .flatMap(([name, list]) => (list ?? [])
      .filter((n) => (n.family === 'IPv4' || n.family === 4) && !n.internal)
      .map((n) => ({ ip: n.address, r: rank(name, n.address) })))
    .sort((a, b) => a.r - b.r)
    .map((x) => x.ip);
}

/** Tunnel hosts the Vite dev server must accept (it rejects unknown Host headers). */
export function devAllowedHosts(publicUrl = process.env.PUBLIC_URL): string[] {
  const hosts = ['.trycloudflare.com', '.ngrok-free.app', '.ngrok.app', '.loca.lt'];
  try { if (publicUrl) hosts.push(new URL(publicUrl).hostname); } catch { /* not a URL */ }
  return hosts;
}
