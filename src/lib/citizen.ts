import { useEffect, useState } from 'react';

// Citizen session: a signed token from /api/citizen/login|register, kept in
// localStorage. Sent as X-Citizen-Token so it never clashes with an officer's
// Authorization header on the same browser.

const KEY = 'canopywatch.citizen';
export type CitizenSession = { token: string; expiresAt: string; user: { id: string; name: string; login: string } };
const listeners = new Set<() => void>();

export function getCitizen(): CitizenSession | null {
  try {
    const s = JSON.parse(localStorage.getItem(KEY) ?? 'null') as CitizenSession | null;
    if (!s || Date.parse(s.expiresAt) <= Date.now()) return null;
    return s;
  } catch { return null; }
}

export function setCitizen(s: CitizenSession | null) {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s)); else localStorage.removeItem(KEY);
  } catch { /* private mode */ }
  listeners.forEach((l) => l());
}

export function citizenHeader(): Record<string, string> {
  if (typeof localStorage === 'undefined') return {};
  const s = getCitizen();
  return s ? { 'X-Citizen-Token': s.token } : {};
}

/** Re-renders when the citizen signs in or out. */
export function useCitizen() {
  const [s, set] = useState(getCitizen());
  useEffect(() => {
    const l = () => set(getCitizen());
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, []);
  return s;
}
