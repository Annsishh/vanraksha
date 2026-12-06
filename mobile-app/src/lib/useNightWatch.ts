import { useCallback, useEffect, useState } from 'react';
import type { KV } from './kv';
import { api, ApiError } from './api';
import { isRiskSummary, type RiskSummary } from '../../../backend/riskmap/model';

// ---------------------------------------------------------------------------
// Night watch on the phone: tonight's top-1 % spots, read-only. The last list
// is kept on the phone, so it still shows with no signal in the forest.
// Officer sign-in needed: signing out (or a refused sign-in) forgets it.
// ---------------------------------------------------------------------------

/** How often the list refreshes while the Night watch screen is open. */
const REFRESH_MS = 60_000;
export const NIGHT_CACHE_KEY = 'nightwatch:summary';

interface Cached { summary: RiskSummary; savedAt: string }

export type NightStatus = 'unknown' | 'ok' | 'signin' | 'off' | 'offline' | 'error';

/**
 * Downloads tonight's list and keeps it on the phone. Keeps the saved list when
 * there is no signal or the server has no Night watch; forgets it when the
 * server no longer accepts this phone's officer sign-in.
 */
export async function refreshNightList(kv: KV, load: () => Promise<unknown> = api.riskmap, now = () => new Date()):
  Promise<{ status: NightStatus; cached: Cached | null; error?: string }> {
  const kept = async () => {
    const c = await kv.get<Cached>(NIGHT_CACHE_KEY);
    return c && isRiskSummary(c.summary) ? c : null;
  };
  try {
    const summary = await load();
    // An older server answers unknown routes with the web page: don't trust res.ok, check the shape
    if (!isRiskSummary(summary)) return { status: 'off', cached: await kept() };
    const saved: Cached = { summary, savedAt: now().toISOString() };
    await kv.set(NIGHT_CACHE_KEY, saved);
    return { status: 'ok', cached: saved };
  } catch (e) {
    if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
      await kv.del(NIGHT_CACHE_KEY);
      return { status: 'signin', cached: null };
    }
    if (e instanceof ApiError && e.status === 404) return { status: 'off', cached: await kept() };
    if (e instanceof ApiError) return { status: 'error', cached: await kept(), error: e.message };
    return { status: 'offline', cached: await kept() };
  }
}

export function useNightWatch(kv: KV | null, online: boolean, open: boolean) {
  const [cached, setCached] = useState<Cached | null>(null);
  const [ready, setReady] = useState(false);
  const [status, setStatus] = useState<NightStatus>('unknown');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!kv) return;
    let cancelled = false;
    kv.get<Cached>(NIGHT_CACHE_KEY).then((c) => {
      if (cancelled) return;
      setCached(c && isRiskSummary(c.summary) ? c : null);
      setReady(true);
    });
    return () => { cancelled = true; };
  }, [kv]);

  /** Forgets the saved list (sign-out, or the server no longer accepts this phone's sign-in). */
  const forget = useCallback(async () => {
    setCached(null);
    await kv?.del(NIGHT_CACHE_KEY);
  }, [kv]);

  const refresh = useCallback(async () => {
    if (!kv) return;
    const r = await refreshNightList(kv);
    setCached(r.cached);
    setStatus(r.status);
    setError(r.error ?? null);
  }, [kv]);

  useEffect(() => {
    if (!open || !kv) return;
    void refresh();
    const t = setInterval(() => { if (online) void refresh(); }, REFRESH_MS);
    return () => clearInterval(t);
  }, [open, kv, online, refresh]);

  return { ready, summary: cached?.summary ?? null, savedAt: cached?.savedAt ?? null, status, error, refresh, forget };
}

export type NightState = ReturnType<typeof useNightWatch>;
