import { useRef, useState } from 'react';
import { LocateFixed, Loader2 } from 'lucide-react';
import { locate, fmtAccuracy, DEFAULT_TARGET_M, type Fix } from '../lib/geolocate';

/**
 * "Use my location": watches GPS until the fix is within ~20 m (or 15 s pass),
 * showing the accuracy as it improves. Calls onFix with the best fix.
 */
export function LocateButton({ onFix, className = 'btn-secondary w-full justify-center', label = 'Use my location' }: {
  onFix: (fix: Fix) => void;
  className?: string;
  label?: string;
}) {
  const [state, setState] = useState<{ kind: 'idle' } | { kind: 'busy'; fix?: Fix } | { kind: 'ok'; fix: Fix } | { kind: 'error'; msg: string }>({ kind: 'idle' });
  const running = useRef(false);

  const run = async () => {
    if (running.current) return;
    running.current = true;
    setState({ kind: 'busy' });
    try {
      const fix = await locate({
        onProgress: (f) => { setState({ kind: 'busy', fix: f }); onFix(f); },
      });
      setState({ kind: 'ok', fix });
      onFix(fix);
    } catch (e) {
      setState({ kind: 'error', msg: (e as Error).message });
    } finally {
      running.current = false;
    }
  };

  return (
    <div className="space-y-1">
      <button type="button" onClick={run} disabled={state.kind === 'busy'} className={className}>
        {state.kind === 'busy' ? <Loader2 size={14} className="animate-spin" /> : <LocateFixed size={14} />}
        {state.kind === 'busy' ? 'Locating…' : label}
      </button>
      {state.kind === 'busy' && (
        <p className="text-[11px] text-white/55">
          {state.fix ? `Refining: ${fmtAccuracy(state.fix.accuracyM)} (aiming for ±${DEFAULT_TARGET_M} m)` : 'Waiting for GPS… allow location if your browser asks.'}
        </p>
      )}
      {state.kind === 'ok' && (
        <p className={`text-[11px] ${state.fix.accuracyM <= 100 ? 'text-emerald-300' : 'text-yellow-200/80'}`}>
          Located {fmtAccuracy(state.fix.accuracyM)}
          {state.fix.accuracyM > 100 && ' — approximate (Wi-Fi/network). Go outdoors for a GPS fix, or fine-tune on the map.'}
        </p>
      )}
      {state.kind === 'error' && <p className="text-[11px] text-red-300">{state.msg}</p>}
    </div>
  );
}
