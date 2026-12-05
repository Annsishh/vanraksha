import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';
import { Camera, X } from 'lucide-react';
import { FrameCollector, type Envelope } from '../lib/transfer';

// ---------------------------------------------------------------------------
// "Receive (QR)": reads the other phone's looping QR code with the camera and
// rebuilds the packet from its frames (any order; duplicates and misses are
// fine). The decoder is bundled with the app, so this works with no network.
// The camera needs a secure page (HTTPS, e.g. the cloudflared link).
// ---------------------------------------------------------------------------

/** Longest side of the camera image we decode (smaller = faster on old phones). */
const SCAN_PX = 720;
/** Decode at most this often. */
const SCAN_EVERY_MS = 70;

export function QrReceive({ onDone, onClose, demoCorrupt, onDemoCorrupt }: {
  onDone: (env: Envelope, intact: boolean) => void; onClose: () => void;
  /** Demo switch: change one character of relayed checks before upload. */
  demoCorrupt?: boolean; onDemoCorrupt?: (on: boolean) => void;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const collector = useRef(new FrameCollector());
  const [progress, setProgress] = useState<{ have: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    let raf = 0, last = 0, finished = false;
    const stop = () => { cancelAnimationFrame(raf); stream?.getTracks().forEach((t) => t.stop()); };

    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setError('The camera needs the secure (https://) link of the app. Ask the control room for it, or use the QR on the dashboard.');
      return;
    }
    navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
      .then(async (s) => {
        stream = s;
        if (!video.current) return;
        video.current.srcObject = s;
        await video.current.play().catch(() => {});
        const tick = (t: number) => {
          raf = requestAnimationFrame(tick);
          const v = video.current, c = canvas.current;
          if (finished || !v || !c || v.readyState < 2 || t - last < SCAN_EVERY_MS) return;
          last = t;
          const scale = Math.min(1, SCAN_PX / Math.max(v.videoWidth, v.videoHeight));
          const w = Math.round(v.videoWidth * scale), h = Math.round(v.videoHeight * scale);
          if (!w || !h) return;
          c.width = w; c.height = h;
          const ctx = c.getContext('2d', { willReadFrequently: true })!;
          ctx.drawImage(v, 0, 0, w, h);
          const code = jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
          if (!code?.data) return;
          const r = collector.current.add(code.data);
          if (r.ignored) { setHint('That is not a VanRakshak code'); return; }
          setHint(r.error ?? null);
          if (r.progress) setProgress(r.progress);
          if (r.complete && r.envelope) {
            finished = true;
            navigator.vibrate?.([80, 40, 80]);
            stop();
            onDone(r.envelope, r.intact === true);
          }
        };
        raf = requestAnimationFrame(tick);
      })
      .catch((e) => setError(e?.name === 'NotAllowedError' ? 'Camera permission was denied — allow it in the browser settings.' : `Camera unavailable: ${e?.message ?? e}`));
    return stop;
  }, []);

  const pct = progress ? Math.round((progress.have / progress.total) * 100) : 0;
  return (
    <div className="fixed inset-0 z-50 bg-black text-white flex flex-col" role="dialog" aria-label="Receive by QR">
      <div className="flex items-center gap-2 px-4 py-3">
        <Camera size={18} className="text-emerald-400" />
        <p className="font-semibold flex-1">Receive from another phone</p>
        <button className="p-2 -mr-2" onClick={onClose} aria-label="Close"><X size={20} /></button>
      </div>
      <div className="relative flex-1 min-h-0">
        <video ref={video} playsInline muted className="absolute inset-0 w-full h-full object-cover" />
        <div className="absolute inset-0 grid place-items-center pointer-events-none">
          <div className="w-[72vmin] h-[72vmin] rounded-2xl border-4 border-emerald-400/80 shadow-[0_0_0_100vmax_rgba(0,0,0,0.45)]" />
        </div>
        <canvas ref={canvas} className="hidden" />
      </div>
      <div className="px-4 py-4 space-y-2">
        {error
          ? <p className="text-sm text-amber-200">{error}</p>
          : <>
              <div className="h-2 rounded-full bg-white/10 overflow-hidden"><div className="h-full bg-emerald-400 transition-[width]" style={{ width: `${pct}%` }} /></div>
              <p className="text-sm text-white/70">
                {progress ? `Frame ${progress.have} of ${progress.total} received` : 'Point the camera at the other phone’s QR code'}
                {hint && <span className="block text-amber-200 text-xs mt-0.5">{hint}</span>}
              </p>
            </>}
        {onDemoCorrupt && (
          <label className="flex items-start gap-2 text-xs text-white/50 pt-1">
            <input type="checkbox" className="mt-0.5 accent-red-500" checked={!!demoCorrupt} onChange={(e) => onDemoCorrupt(e.target.checked)} />
            <span>Demo: corrupt one byte before upload. The control room must refuse the check as altered in transit.</span>
          </label>
        )}
      </div>
    </div>
  );
}
