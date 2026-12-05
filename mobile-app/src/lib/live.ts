import { useEffect, useRef, useState } from 'react';
import type { LiveEvent } from '../../../backend/store';

// The phone listens on the same Server-Sent Events stream as the website
// (/api/stream, fed by Redis pub/sub). `client=field` lets the dashboard count
// connected phones. EventSource reconnects by itself; every (re)connect fires
// onHello so the app can fetch alerts it missed while it had no signal.

export interface LiveHandlers {
  onAlert?: (e: Extract<LiveEvent, { type: 'alert' }>) => void;
  onVerification?: (e: Extract<LiveEvent, { type: 'verification' }>) => void;
  onHello?: () => void;
}

export function useFieldStream(handlers: LiveHandlers, enabled = true) {
  const ref = useRef(handlers);
  ref.current = handlers;
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!enabled || typeof EventSource === 'undefined') return;
    const source = new EventSource('/api/stream?client=field');
    const parse = (msg: Event) => { try { return JSON.parse((msg as MessageEvent).data); } catch { return null; } };
    source.addEventListener('hello', () => { setConnected(true); ref.current.onHello?.(); });
    source.addEventListener('alert', (m) => { const e = parse(m); if (e) ref.current.onAlert?.(e); });
    source.addEventListener('verification', (m) => { const e = parse(m); if (e) ref.current.onVerification?.(e); });
    source.onerror = () => setConnected(false);
    return () => { source.close(); setConnected(false); };
  }, [enabled]);

  return connected;
}

/** Browser's own idea of connectivity (instant on airplane mode). */
export function useOnline() {
  const [online, set] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  useEffect(() => {
    const on = () => set(true), off = () => set(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  return online;
}
