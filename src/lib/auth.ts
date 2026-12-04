import { useEffect, useState } from 'react';

// Officer session: a signed token from /api/auth/login, kept in localStorage
// until it expires. Every API request sends it; the server decides.

const KEY = 'canopywatch.officer';
type Session = { token: string; expiresAt: string };
const listeners = new Set<() => void>();

export function getSession(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Session | null;
    if (!s || Date.parse(s.expiresAt) <= Date.now()) return null;
    return s;
  } catch { return null; }
}

export function setSession(s: Session | null) {
  if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY);
  listeners.forEach((l) => l());
}

export function authHeader(): Record<string, string> {
  if (typeof localStorage === 'undefined') return {};
  const s = getSession();
  return s ? { Authorization: `Bearer ${s.token}` } : {};
}

/** Re-renders when the officer signs in or out. */
export function useSession() {
  const [session, set] = useState(getSession());
  useEffect(() => {
    const l = () => set(getSession());
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return session;
}
