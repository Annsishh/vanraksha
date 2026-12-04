import { useEffect, useRef, useState, type ReactNode } from 'react';
import { animate } from 'motion';
import { PRIORITY_META } from '../lib/format';
import type { Priority } from '../../backend/analysis/drivers';

export function Card({ title, icon, children, className = '', action, subtitle }: {
  title?: string; icon?: ReactNode; children: ReactNode; className?: string; action?: ReactNode; subtitle?: ReactNode;
}) {
  return (
    <section className={`glass p-5 ${className}`}>
      {title && (
        <div className="flex items-start justify-between mb-4 gap-2">
          <div>
            <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.14em] text-white/75">
              {icon && <span className="text-emerald-400">{icon}</span>}{title}
            </h3>
            {subtitle && <p className="text-[11px] text-white/45 mt-1 normal-case tracking-normal">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

/** Status colour always paired with its text label. */
export function PriorityBadge({ priority, small }: { priority: Priority | 'pending'; small?: boolean }) {
  const m = PRIORITY_META[priority] ?? PRIORITY_META.pending;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border font-semibold uppercase tracking-wider ${small ? 'px-2 py-0.5 text-[10px]' : 'px-3 py-1 text-[11px]'}`}
      style={{ borderColor: `${m.color}80`, background: `${m.color}1f`, color: m.color }} title={m.blurb}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: m.color }} />{m.label}
    </span>
  );
}

/** Number that counts up to its new value when it changes (respects reduced motion). */
export function CountUp({ value, format = (v) => Math.round(v).toLocaleString() }: { value: number; format?: (v: number) => string }) {
  const [shown, setShown] = useState(value);
  const prev = useRef(value);
  useEffect(() => {
    const reduce = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (reduce || prev.current === value) { setShown(value); prev.current = value; return; }
    const controls = animate(prev.current, value, { duration: 0.8, ease: 'easeOut', onUpdate: setShown });
    prev.current = value;
    return () => controls.stop();
  }, [value]);
  return <>{format(shown)}</>;
}

export function Stat({ label, value, hint, spark, accent, icon }: {
  label: string; value: ReactNode; hint?: ReactNode; spark?: number[]; accent?: string; icon?: ReactNode;
}) {
  return (
    <div className="glass glass-hover p-4 relative overflow-hidden">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[11px] uppercase tracking-wider text-white/50">{label}</div>
        {icon && <span className="text-white/30">{icon}</span>}
      </div>
      <div className="text-2xl font-bold mt-1 tabular-nums tracking-tight">{value}</div>
      {hint && <div className="text-[11px] text-white/45 mt-1">{hint}</div>}
      {spark && spark.length > 1 && <Sparkline values={spark} color={accent ?? '#10b981'} className="absolute right-3 bottom-3 opacity-80" />}
    </div>
  );
}

/** Tiny trend line for a stat tile (decorative companion to the number; the number carries the value). */
export function Sparkline({ values, color, width = 84, height = 26, className = '' }: { values: number[]; color: string; width?: number; height?: number; className?: string }) {
  const max = Math.max(...values), min = Math.min(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * (width - 4) + 2, height - 3 - ((v - min) / span) * (height - 6)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const last = pts[pts.length - 1];
  return (
    <svg width={width} height={height} className={className} aria-hidden>
      <path d={`${d}L${last[0]},${height}L2,${height}Z`} fill={color} opacity={0.12} />
      <path d={d} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" strokeLinecap="round" />
      <circle cx={last[0]} cy={last[1]} r={2.5} fill={color} />
    </svg>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 text-sm text-white/70">
      <span className="w-4 h-4 rounded-full border-2 border-emerald-400 border-t-transparent animate-spin" />{label}
    </div>
  );
}

export function LiveBadge({ connected, updatedAt }: { connected: boolean; updatedAt?: number | null }) {
  return (
    <span className="inline-flex items-center gap-1.5 text-[11px] text-white/55" title={connected ? 'Receiving live updates' : 'Reconnecting — falling back to periodic refresh'}>
      <span className={`w-1.5 h-1.5 rounded-full ${connected ? 'live-dot text-emerald-400 bg-emerald-400' : 'bg-white/30'}`} />
      {connected ? 'Live' : 'Reconnecting'}
      {updatedAt ? <span className="text-white/35">· {new Date(updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span> : null}
    </span>
  );
}

/**
 * Semicircle meter for a 0–100 score. The number and label carry the value;
 * the arc is a visual aid. Colour follows the level, always with its label.
 */
export function ScoreGauge({ score, label, sub }: { score: number; label: string; sub?: string }) {
  const color = score >= 70 ? '#0aac23' : score >= 45 ? '#fbb315' : '#f18a59';
  const r = 52, c = Math.PI * r;
  return (
    <div className="flex flex-col items-center">
      <svg width={132} height={76} viewBox="0 0 132 76" role="img" aria-label={`${label}: ${score} out of 100`}>
        <path d="M 14 70 A 52 52 0 0 1 118 70" fill="none" stroke="rgba(255,255,255,0.08)" strokeWidth={10} strokeLinecap="round" />
        <path d="M 14 70 A 52 52 0 0 1 118 70" fill="none" stroke={color} strokeWidth={10} strokeLinecap="round"
          strokeDasharray={`${(score / 100) * c} ${c}`} style={{ transition: 'stroke-dasharray 0.8s ease-out' }} />
        <text x={66} y={62} textAnchor="middle" fill="white" fontSize={26} fontWeight={700} className="tabular-nums">{score}</text>
      </svg>
      <div className="text-xs font-semibold mt-1" style={{ color }}>{label}</div>
      {sub && <div className="text-[11px] text-white/45 text-center">{sub}</div>}
    </div>
  );
}

export function Empty({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-8 px-4">
      {icon && <div className="text-white/25 mb-2">{icon}</div>}
      <div className="text-sm font-medium text-white/70">{title}</div>
      {children && <div className="text-xs text-white/45 mt-1 max-w-sm">{children}</div>}
    </div>
  );
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`animate-pulse rounded-lg bg-white/[0.05] ${className}`} />;
}
