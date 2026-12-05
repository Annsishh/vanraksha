import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type AreaRecord } from './api';
import { interpretPoll, POLL_INTERVAL_MS } from '../polling';
import { useLiveEvent } from './live';
import type { ScanProgress } from '../../backend/pipeline';

export type JobState =
  | { phase: 'idle' }
  | { phase: 'running'; aoiId: string; status: string; startedAt: number; progress?: ScanProgress }
  | { phase: 'done'; aoiId: string; record: AreaRecord }
  | { phase: 'failed'; aoiId: string | null; error: string };

/**
 * Starts/watches one scan job and polls /api/history until it reaches a
 * terminal state (done / failed / timeout) — never spins forever.
 */
export function useScanJob(onDone?: (r: AreaRecord) => void) {
  const [state, setState] = useState<JobState>({ phase: 'idle' });
  const pollRef = useRef<{ stop: () => void; tick: () => void; aoiId: string } | null>(null);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const stopPolling = () => { pollRef.current?.stop(); pollRef.current = null; };
  useEffect(() => stopPolling, []);

  const poll = useCallback((aoiId: string) => {
    stopPolling();
    const startedAt = Date.now();
    let stopped = false;
    setState({ phase: 'running', aoiId, status: 'queued', startedAt });

    const tick = async () => {
      const response = await api.historyRaw(aoiId);
      if (stopped) return;
      const decision = interpretPoll(response, startedAt, Date.now());
      if (decision.kind === 'continue') {
        if (decision.status !== 'unknown') {
          setState((prev) => ({ phase: 'running', aoiId, status: decision.status, startedAt, progress: prev.phase === 'running' ? prev.progress : undefined }));
        }
        return;
      }
      stopped = true;
      clearInterval(timer);
      if (decision.kind === 'done') {
        setState({ phase: 'done', aoiId, record: decision.record });
        onDoneRef.current?.(decision.record);
      } else {
        setState({ phase: 'failed', aoiId, error: decision.error });
      }
    };
    const timer = setInterval(tick, POLL_INTERVAL_MS);
    pollRef.current = { stop: () => { stopped = true; clearInterval(timer); }, tick, aoiId };
    tick();
  }, []);

  // Live: stage-by-stage progress, and an immediate fetch the moment the scan ends
  useLiveEvent(['scan'], (e) => {
    if (e.type !== 'scan' || pollRef.current?.aoiId !== e.aoi_id) return;
    if (e.status === 'done' || e.status === 'failed') { pollRef.current.tick(); return; }
    if (e.progress) {
      setState((prev) => (prev.phase === 'running' && prev.aoiId === e.aoi_id ? { ...prev, status: 'processing', progress: e.progress } : prev));
    }
  });

  const start = useCallback(async (coords: { lat: number; lng: number }, name?: string) => {
    try {
      const res = await api.monitor(coords, name);
      poll(res.aoi_id);
    } catch (err) {
      setState({ phase: 'failed', aoiId: null, error: (err as Error).message });
    }
  }, [poll]);

  const rescan = useCallback(async (aoiId: string) => {
    try {
      await api.rescan(aoiId);
      poll(aoiId);
    } catch (err) {
      setState({ phase: 'failed', aoiId, error: (err as Error).message });
    }
  }, [poll]);

  /** Show an already-finished record without polling. */
  const show = useCallback((record: AreaRecord) => {
    stopPolling();
    setState({ phase: 'done', aoiId: record.aoi_id, record });
  }, []);

  return { state, start, rescan, show, poll };
}
