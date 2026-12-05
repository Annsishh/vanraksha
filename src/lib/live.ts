import { useEffect, useRef, useState } from 'react';
import type { LiveEvent } from '../../backend/store';

// One EventSource per tab (/api/stream), shared by every component. The
// server relays Redis pub/sub, so a scan finishing on any worker, a new alert
// or a field verification shows up in every open browser within a second.

export type { LiveEvent };
type Listener = (e: LiveEvent) => void;

const listeners = new Set<Listener>();
const statusListeners = new Set<(connected: boolean) => void>();
let source: EventSource | null = null;
let connected = false;
// EventSource only delivers named events we subscribe to, so a type missing
// here is silently dropped. `satisfies` makes the compiler list every type.
const ALL_TYPES = {
  scan: 1, alert: 1, delivery: 1, watch: 1, region: 1, report: 1, verification: 1, ack: 1, escalation: 1, transfer_rejected: 1,
} satisfies Record<LiveEvent['type'], 1>;
export const LIVE_TYPES = Object.keys(ALL_TYPES) as LiveEvent['type'][];
const TYPES = LIVE_TYPES;

function setConnected(v: boolean) {
  if (connected === v) return;
  connected = v;
  statusListeners.forEach((l) => l(v));
}

function ensureSource() {
  if (source || typeof EventSource === 'undefined') return;
  source = new EventSource('/api/stream');
  source.addEventListener('hello', () => setConnected(true));
  source.onopen = () => setConnected(true);
  source.onerror = () => setConnected(false); // EventSource reconnects by itself
  for (const t of TYPES) {
    source.addEventListener(t, (msg) => {
      let e: LiveEvent;
      try { e = JSON.parse((msg as MessageEvent).data); } catch { return; }
      listeners.forEach((l) => l(e));
    });
  }
}

/** Calls `cb` for every live event of the given types. */
export function useLiveEvent(types: LiveEvent['type'][], cb: Listener) {
  const ref = useRef(cb);
  ref.current = cb;
  const key = types.join(',');
  useEffect(() => {
    ensureSource();
    const l: Listener = (e) => { if (types.includes(e.type)) ref.current(e); };
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, [key]);
}

export function useLiveConnected() {
  const [v, set] = useState(connected);
  useEffect(() => {
    ensureSource();
    statusListeners.add(set);
    set(connected);
    return () => { statusListeners.delete(set); };
  }, []);
  return v;
}

/**
 * Loads data now, reloads (debounced) on matching live events, and falls back
 * to a slow poll so the page is never stale if the stream drops.
 */
export function useLiveData<T>(load: () => Promise<T>, types: LiveEvent['type'][], fallbackMs = 60000) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const reload = () => loadRef.current()
    .then((d) => { setData(d); setError(null); setUpdatedAt(Date.now()); })
    .catch((e) => setError((e as Error).message));

  useEffect(() => {
    reload();
    const t = setInterval(reload, fallbackMs);
    return () => { clearInterval(t); if (timer.current) clearTimeout(timer.current); };
  }, []);

  useLiveEvent(types, () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(reload, 400); // bursts of events → one reload
  });

  return { data, error, updatedAt, reload };
}
