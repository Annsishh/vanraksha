export type Tab = 'scan' | 'region' | 'watchlist' | 'dashboard' | 'accuracy' | 'system' | 'boundaries' | 'report';
export const TAB_IDS: Tab[] = ['scan', 'region', 'watchlist', 'dashboard', 'accuracy', 'system', 'boundaries', 'report'];

export type Route = { page: 'landing' } | { page: 'app'; tab: Tab; aoi?: string; region?: string };

/**
 * "#/app/dashboard" → dashboard tab; "#/app/area/<id>" → that area's latest result
 * (shareable link); anything else is the landing page.
 */
export function parseRoute(hash: string): Route {
  const area = hash.match(/^#\/app\/area\/([A-Za-z0-9_-]+)/);
  if (area) return { page: 'app', tab: 'scan', aoi: area[1] };
  const region = hash.match(/^#\/app\/region\/([A-Za-z0-9_-]+)/);
  if (region) return { page: 'app', tab: 'region', region: region[1] };
  const m = hash.match(/^#\/app(?:\/([a-z]+))?/);
  if (!m) return { page: 'landing' };
  const tab = TAB_IDS.includes(m[1] as Tab) ? (m[1] as Tab) : 'scan';
  return { page: 'app', tab };
}
