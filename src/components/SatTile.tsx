import { useState } from 'react';
import { CloudOff } from 'lucide-react';
import type { Frame } from '../../backend/pipeline';
import { fmtHa } from '../lib/format';

const IMG = 512;

/** YOLO segmentation outlines in image-pixel space. */
export function Detections({ frame, size = IMG }: { frame: Frame; size?: number }) {
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="absolute inset-0 w-full h-full pointer-events-none" preserveAspectRatio="none">
      {frame.detections?.map((det, i) =>
        det.points?.length ? (
          <polygon key={i} points={det.points.map((p) => `${p.x},${p.y}`).join(' ')}
            fill="rgba(220,60,61,0.22)" stroke="#dc3c3d" strokeWidth={3} strokeDasharray={det.edge ? '8 6' : undefined} />
        ) : (
          <rect key={i} x={det.bbox.x - det.bbox.width / 2} y={det.bbox.y - det.bbox.height / 2}
            width={det.bbox.width} height={det.bbox.height} fill="none" stroke="#dc3c3d" strokeWidth={3} />
        )
      )}
    </svg>
  );
}

export function SatTile({ frame, title, highlight }: { frame: Frame | null | undefined; title: string; highlight?: boolean }) {
  const area = frame?.status === 'ok' ? frame.detections.reduce((s, d) => s + d.area_sqkm, 0) : null;
  const clear = frame?.status === 'ok';
  return (
    <figure className="space-y-1.5">
      <div className={`aspect-square relative rounded-lg overflow-hidden bg-black/60 border ${highlight ? 'border-emerald-400/60' : 'border-white/10'}`}>
        {frame?.imageBase64 ? (
          <>
            <img src={`data:image/jpeg;base64,${frame.imageBase64}`} alt={`${title} satellite image`}
              className={`absolute inset-0 w-full h-full object-cover ${clear ? '' : 'opacity-40 grayscale'}`} />
            {clear && <Detections frame={frame} />}
            {!clear && (
              <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 text-center p-2">
                <CloudOff className="text-yellow-300" size={20} />
                <span className="text-[10px] text-yellow-200">Too cloudy</span>
              </div>
            )}
          </>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 p-2 text-center text-white/40">
            <CloudOff size={20} />
            <span className="text-[10px]">{frame?.reason ?? 'No imagery'}</span>
          </div>
        )}
        {clear && (
          <span className="absolute top-1.5 right-1.5 bg-black/75 rounded px-1.5 py-0.5 text-[10px] font-mono text-white">
            {frame!.detections.length ? fmtHa(area) : 'no patches'}
          </span>
        )}
      </div>
      <figcaption className="flex justify-between text-[11px]">
        <span className="font-semibold text-white/80">{title}</span>
        <span className="text-white/45 font-mono">
          {frame?.date ?? '—'}{frame?.cloudFraction != null ? ` · ${Math.round(frame.cloudFraction * 100)}% cloud` : ''}
        </span>
      </figcaption>
    </figure>
  );
}

/** Drag to compare two images; optional colour-coded change overlay on the "after" side. */
export function BeforeAfter({
  before, after, beforeLabel, afterLabel, overlay, afterFrame, mime = 'image/jpeg', overlayLabel = 'Change map overlay', boundaries,
}: {
  before: string; after: string; beforeLabel: string; afterLabel: string;
  overlay?: string | null; afterFrame?: Frame | null;
  /** MIME type of before/after (radar images are PNG). */
  mime?: string;
  overlayLabel?: string;
  /** Legal boundary outlines (PNG), drawn over both sides. */
  boundaries?: string | null;
}) {
  const [pos, setPos] = useState(50);
  const [showOverlay, setShowOverlay] = useState(true);
  const [showYolo, setShowYolo] = useState(true);
  const [showBounds, setShowBounds] = useState(true);
  return (
    <div className="space-y-2">
      <div className="relative aspect-square w-full rounded-xl overflow-hidden border border-white/10 select-none bg-black">
        {/* after (full) */}
        <img src={`data:${mime};base64,${after}`} alt={afterLabel} className="absolute inset-0 w-full h-full object-cover" />
        {overlay && showOverlay && (
          <img src={`data:image/png;base64,${overlay}`} alt="Change map"
            className="absolute inset-0 w-full h-full object-cover" style={{ imageRendering: 'pixelated' }} />
        )}
        {afterFrame && showYolo && <Detections frame={afterFrame} />}
        {/* before (clipped to the left of the handle) */}
        <div className="absolute inset-0" style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}>
          <img src={`data:${mime};base64,${before}`} alt={beforeLabel} className="absolute inset-0 w-full h-full object-cover" />
        </div>
        {boundaries && showBounds && (
          <img src={`data:image/png;base64,${boundaries}`} alt="Legal boundaries" className="absolute inset-0 w-full h-full object-cover pointer-events-none" />
        )}
        <div className="absolute inset-y-0 w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.8)]" style={{ left: `${pos}%` }}>
          <div className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 w-7 h-7 rounded-full bg-white text-black text-xs flex items-center justify-center font-bold">↔</div>
        </div>
        <span className="absolute top-2 left-2 bg-black/75 rounded px-2 py-0.5 text-[11px]">{beforeLabel}</span>
        <span className="absolute top-2 right-2 bg-black/75 rounded px-2 py-0.5 text-[11px]">{afterLabel}</span>
        <input type="range" min={0} max={100} value={pos} onChange={(e) => setPos(Number(e.target.value))}
          aria-label="Compare before and after" className="absolute inset-0 w-full h-full opacity-0 cursor-ew-resize" />
      </div>
      <div className="flex flex-wrap gap-4 text-[11px] text-white/70">
        {overlay && (
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showOverlay} onChange={(e) => setShowOverlay(e.target.checked)} className="accent-emerald-500" />
            {overlayLabel}
          </label>
        )}
        {boundaries && (
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showBounds} onChange={(e) => setShowBounds(e.target.checked)} className="accent-emerald-500" />
            Legal boundaries <span className="inline-block w-3 h-0.5 bg-[#338ced]" /> permitted <span className="inline-block w-3 h-0.5 bg-[#e24d8b]" /> restricted
          </label>
        )}
        {afterFrame && (
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input type="checkbox" checked={showYolo} onChange={(e) => setShowYolo(e.target.checked)} className="accent-emerald-500" />
            YOLO outlines <span className="inline-block w-3 h-0.5 bg-[#dc3c3d]" />
          </label>
        )}
      </div>
    </div>
  );
}
