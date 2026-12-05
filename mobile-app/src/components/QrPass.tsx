import { useEffect, useMemo, useState } from 'react';
import QRCode from 'qrcode';
import { Sun, X } from 'lucide-react';
import { encodeFrames, type Envelope } from '../lib/transfer';
import { PHONE_FRAME_CHARS } from '../lib/relay';

// ---------------------------------------------------------------------------
// "Pass on (QR)": the packet as an animated QR code that loops, so the other
// phone can pick up the frames in any order. Works with no network at all.
// ---------------------------------------------------------------------------

/** Frames per second of the loop (camera phones read 6 fps comfortably). */
const FPS = 6;

export function QrPass({ envelope, title, subtitle, onClose }: { envelope: Envelope; title: string; subtitle?: string; onClose: () => void }) {
  const frames = useMemo(() => encodeFrames(envelope, PHONE_FRAME_CHARS), [envelope]);
  const [images, setImages] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [k, setK] = useState(0);

  useEffect(() => {
    let live = true;
    Promise.all(frames.map((f) => QRCode.toDataURL(f, { errorCorrectionLevel: 'M', margin: 2, width: 720, color: { dark: '#000000', light: '#ffffff' } })))
      .then((imgs) => { if (live) setImages(imgs); })
      .catch((e) => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [frames]);

  useEffect(() => {
    if (!images || images.length < 2) return;
    const t = setInterval(() => setK((x) => (x + 1) % images.length), 1000 / FPS);
    return () => clearInterval(t);
  }, [images]);

  // Keep the screen on while the other phone reads it
  useEffect(() => {
    let lock: { release?: () => Promise<void> } | null = null;
    (navigator as any).wakeLock?.request?.('screen').then((l: any) => { lock = l; }).catch(() => {});
    return () => { void lock?.release?.(); };
  }, []);

  return (
    <div className="fixed inset-0 z-50 bg-white text-black flex flex-col items-center justify-center p-4 gap-3" role="dialog" aria-label="Pass on by QR">
      <button className="absolute top-3 right-3 p-2 rounded-full bg-black/10" onClick={onClose} aria-label="Close"><X size={20} /></button>
      <div className="text-center">
        <p className="text-lg font-bold">{title}</p>
        {subtitle && <p className="text-sm text-black/60">{subtitle}</p>}
      </div>
      {images
        ? <img src={images[k % images.length]} alt={`QR frame ${(k % images.length) + 1} of ${images.length}`} className="w-full max-w-[min(92vw,70vh)] aspect-square" style={{ imageRendering: 'pixelated' }} />
        : <div className="w-full max-w-[min(92vw,70vh)] aspect-square grid place-items-center text-black/50">{error ?? 'Preparing…'}</div>}
      <p className="text-sm font-mono tabular-nums">frame {images ? (k % images.length) + 1 : 0} / {frames.length}</p>
      <p className="text-xs text-black/60 flex items-center gap-1.5 text-center max-w-sm">
        <Sun size={14} className="shrink-0" />Turn brightness up. On the other phone tap “Receive” and hold it 20–30 cm away — no signal needed.
      </p>
    </div>
  );
}
