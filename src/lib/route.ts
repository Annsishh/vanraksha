export type Tab = 'scan' | 'region' | 'watchlist' | 'dashboard' | 'ranger' | 'nightwatch' | 'system' | 'boundaries' | 'report' | 'me' | 'autopilot';
export const TAB_IDS: Tab[] = ['scan', 'region', 'watchlist', 'dashboard', 'ranger', 'nightwatch', 'system', 'boundaries', 'report', 'me', 'autopilot'];

export type CitizenView = 'reports' | 'report';
export type Route = { page: 'landing' } | { page: 'app'; tab: Tab; aoi?: string; region?: string } | { page: 'evidence'; ref: string }
  | { page: 'citizen'; view: CitizenView } | { page: 'sim' };

/**
 * "#/app/dashboard" → dashboard tab; "#/app/area/<id>" → that area's latest result
 * (shareable link); anything else is the landing page.
 */
export function parseRoute(hash: string): Route {
  // "#/evidence/CW-20261204-1A2B3C4D" → public check of a printed report (QR code target)
  const ev = hash.match(/^#\/evidence\/(CW-\d{8}-[0-9A-Fa-f]{8})$/);
  if (ev) return { page: 'evidence', ref: ev[1].toUpperCase() };
  // "#/citizen" → the citizen portal (my reports); "#/citizen/report" → file a report
  const citizen = hash.match(/^#\/citizen(?:\/([a-z]+))?\/?$/);
  if (citizen) return { page: 'citizen', view: citizen[1] === 'report' ? 'report' : 'reports' };
  // "#/sim" → the 3D forest simulator (full screen, loaded on demand)
  if (/^#\/sim\/?$/.test(hash)) return { page: 'sim' };
  const area = hash.match(/^#\/app\/area\/([A-Za-z0-9_-]+)/);
  if (area) return { page: 'app', tab: 'scan', aoi: area[1] };
  const region = hash.match(/^#\/app\/region\/([A-Za-z0-9_-]+)/);
  if (region) return { page: 'app', tab: 'region', region: region[1] };
  // "#/app/autopilot/<run id>" → an Autopilot district run
  const autopilot = hash.match(/^#\/app\/autopilot\/([A-Za-z0-9_-]+)/);
  if (autopilot) return { page: 'app', tab: 'autopilot', region: autopilot[1] };
  const m = hash.match(/^#\/app(?:\/([a-z]+))?/);
  if (!m) return { page: 'landing' };
  const tab = TAB_IDS.includes(m[1] as Tab) ? (m[1] as Tab) : 'scan';
  return { page: 'app', tab };
}

/**
 * Where a route really goes for the current session. Citizens only report and
 * follow their reports, so a signed-in citizen never lands on the officer app;
 * "#/app/me" (old My reports link) always moves to the citizen portal.
 */
export function resolveRoute(r: Route, s: { citizen: boolean }): { route: Route; redirect?: string } {
  if (r.page !== 'app') return { route: r };
  if (r.tab === 'me' || s.citizen) {
    const view: CitizenView = r.tab === 'report' ? 'report' : 'reports';
    return { route: { page: 'citizen', view }, redirect: view === 'report' ? '#/citizen/report' : '#/citizen' };
  }
  return { route: r };
}
