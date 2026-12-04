import type { ReactNode } from 'react';
import { PRIORITY_META } from '../lib/format';
import type { Priority } from '../../backend/analysis/drivers';

export function Card({ title, icon, children, className = '', action }: {
  title?: string; icon?: ReactNode; children: ReactNode; className?: string; action?: ReactNode;
}) {
  return (
    <section className={`rounded-2xl border border-white/10 bg-white/[0.03] p-5 ${className}`}>
      {title && (
        <div className="flex items-center justify-between mb-4 gap-2">
          <h3 className="flex items-center gap-2 text-xs font-semibold uppercase tracking-widest text-white/70">
            {icon && <span className="text-emerald-400">{icon}</span>}{title}
          </h3>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

/** Status colour always paired with its text label. */
export function PriorityBadge({ priority, small }: { priority: Priority | 'pending'; small?: boolean }) {
  const m = PRIORITY_META[priority];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border font-semibold uppercase tracking-wider ${small ? 'px-2 py-0.5 text-[10px]' : 'px-3 py-1 text-[11px]'}`}
      style={{ borderColor: `${m.color}80`, background: `${m.color}1f`, color: m.color }} title={m.blurb}>
      <span className="w-1.5 h-1.5 rounded-full" style={{ background: m.color }} />{m.label}
    </span>
  );
}

export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] p-4">
      <div className="text-[11px] uppercase tracking-wider text-white/50">{label}</div>
      <div className="text-2xl font-bold mt-1 tabular-nums">{value}</div>
      {hint && <div className="text-[11px] text-white/40 mt-1">{hint}</div>}
    </div>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-3 text-sm text-white/70">
      <span className="w-4 h-4 rounded-full border-2 border-emerald-400 border-t-transparent animate-spin" />{label}
    </div>
  );
}
