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

/** An optional bigger version of the packet (e.g. with pictures): the quick one is shown first. */
export interface QrExtra {
  label: string;
  /** The new packet, or why it could not be made. */
  make: () => Promise<{ envelope: Envelope; subtitle?: string } | string>;
}

export function QrPass({ envelope, title, subtitle, onClose, extra }: { envelope: Envelope; title: string; subtitle?: string; onClose: () => void; extra?: QrExtra }) {
  const [cur, setCur] = useState<{ envelope: Envelope; subtitle?: string }>({ envelope, subtitle });
  const [extraState, setExtraState] = useState<{ busy?: boolean; done?: boolean; error?: string }>({});
  const frames = useMemo(() => encodeFrames(cur.envelope, PHONE_FRAME_CHARS), [cur.envelope]);
  const [images, setImages] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [k, setK] = useState(0);

  const addExtra = async () => {
    if (!extra) return;
    setExtraState({ busy: true });
    try {
      const r = await extra.make();
      if (typeof r === 'string') setExtraState({ error: r });
      else { setCur(r); setExtraState({ done: true }); }
    } catch (e) { setExtraState({ error: (e as Error).message }); }
  };

  useEffect(() => {
    let live = true;
    setImages(null); setK(0);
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
        {cur.subtitle && <p className="text-sm text-black/60">{cur.subtitle}</p>}
        {cur.envelope.kind === 'check' && (
          <p className={`text-xs mt-0.5 ${cur.envelope.sig ? 'text-emerald-700' : 'text-black/45'}`}>
            {cur.envelope.sig ? 'Signed by this phone ✓' : 'Not signed: needs the https:// link and an officer sign-in on this phone'}
          </p>
        )}
      </div>
      {images
        ? <img src={images[k % images.length]} alt={`QR frame ${(k % images.length) + 1} of ${images.length}`} className="w-full max-w-[min(92vw,70vh)] aspect-square" style={{ imageRendering: 'pixelated' }} />
        : <div className="w-full max-w-[min(92vw,70vh)] aspect-square grid place-items-center text-black/50">{error ?? 'Preparing…'}</div>}
      <p className="text-sm font-mono tabular-nums">frame {images ? (k % images.length) + 1 : 0} / {frames.length}{frames.length > FPS ? ` · ${Math.ceil(frames.length / FPS)} s a loop` : ''}</p>
      {extra && !extraState.done && (
        <button className="text-sm underline text-black/70 disabled:no-underline" disabled={extraState.busy} onClick={addExtra}>
          {extraState.busy ? 'Adding…' : extra.label}
        </button>
      )}
      {extraState.error && <p className="text-xs text-red-700">{extraState.error}</p>}
      <p className="text-xs text-black/60 flex items-center gap-1.5 text-center max-w-sm">
        <Sun size={14} className="shrink-0" />Turn brightness up. On the other phone tap “Receive” and hold it 20–30 cm away — no signal needed.
      </p>
    </div>
  );
}
