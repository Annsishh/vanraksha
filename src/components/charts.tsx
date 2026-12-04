import type { ReactNode } from 'react';
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer,
  Tooltip, XAxis, YAxis,
} from 'recharts';

// Shared chart pieces. Marks are thin, grids recessive, every chart has a
// hover tooltip; multi-series charts get a legend. Colours come from the
// app's validated dark-mode palette (driver/class colours, status colours).

export const GRID = 'rgba(255,255,255,0.06)';
const AXIS = { stroke: 'rgba(255,255,255,0.12)', tickLine: false, tick: { fontSize: 11 } } as const;
export const SURFACE = '#0e130f';

export function ChartTooltip({ active, payload, label, format, labelFormat }: {
  active?: boolean; payload?: any[]; label?: any; format?: (v: number, name: string) => string; labelFormat?: (l: any) => string;
}) {
  if (!active || !payload?.length) return null;
  return (
    <div className="rounded-lg border border-white/15 bg-[#121813]/95 backdrop-blur px-3 py-2 text-xs shadow-xl">
      <div className="text-white/55 mb-1">{labelFormat ? labelFormat(label) : label}</div>
      {payload.filter((p) => p.value != null).map((p) => (
        <div key={p.dataKey} className="flex items-center gap-2 text-white/90">
          <span className="w-2 h-2 rounded-sm" style={{ background: p.color ?? p.stroke ?? p.fill }} />
          <span className="text-white/65">{p.name}</span>
          <span className="ml-auto font-mono tabular-nums">{format ? format(Number(p.value), p.name) : p.value}</span>
        </div>
      ))}
    </div>
  );
}

export function Legend({ items }: { items: { label: string; color: string }[] }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-white/65" role="list">
      {items.map((i) => (
        <span key={i.label} role="listitem" className="flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-sm" style={{ background: i.color }} />{i.label}
        </span>
      ))}
    </div>
  );
}

const shortDate = (d: string) => {
  const x = new Date(`${d.slice(0, 10)}T00:00:00Z`);
  return x.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
};

/** Single-series trend (area). The card title names the series, so no legend box. */
export function TrendArea<T extends Record<string, any>>({ data, x, y, name, color, height = 220, format, xFormat = shortDate, yDomain }: {
  data: T[]; x: keyof T & string; y: keyof T & string; name: string; color: string; height?: number;
  format?: (v: number) => string; xFormat?: (v: any) => string; yDomain?: [number | 'auto', number | 'auto'];
}) {
  const id = `g-${y}-${color.slice(1)}`;
  // With only a few points a line is invisible — show the points themselves
  const sparse = data.filter((d) => d[y] != null).length < 3;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <AreaChart data={data} margin={{ top: 8, right: 8, left: -12, bottom: 0 }}>
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={color} stopOpacity={0.35} />
            <stop offset="100%" stopColor={color} stopOpacity={0} />
          </linearGradient>
        </defs>
        <CartesianGrid stroke={GRID} vertical={false} />
        <XAxis dataKey={x} {...AXIS} tickFormatter={xFormat} minTickGap={28} />
        <YAxis {...AXIS} axisLine={false} width={52} tickFormatter={(v) => (format ? format(v) : String(v))} domain={yDomain} />
        <Tooltip content={<ChartTooltip format={format ? (v) => format(v) : undefined} labelFormat={xFormat} />} cursor={{ stroke: 'rgba(255,255,255,0.25)', strokeWidth: 1 }} />
        <Area type="monotone" dataKey={y} name={name} stroke={color} strokeWidth={2} fill={`url(#${id})`}
          dot={sparse ? { r: 4, fill: color, stroke: SURFACE, strokeWidth: 2 } : false}
          activeDot={{ r: 4, stroke: SURFACE, strokeWidth: 2 }} isAnimationActive={false} />
      </AreaChart>
    </ResponsiveContainer>
  );
}

/** Stacked bars over time with a legend; 1px surface gap between segments. */
export function StackedBars<T extends Record<string, any>>({ data, x, series, height = 220, xFormat = shortDate, format }: {
  data: T[]; x: keyof T & string; series: { key: string; label: string; color: string }[]; height?: number;
  xFormat?: (v: any) => string; format?: (v: number) => string;
}) {
  return (
    <div className="space-y-2">
      <Legend items={series.map((s) => ({ label: s.label, color: s.color }))} />
      <ResponsiveContainer width="100%" height={height}>
        <BarChart data={data} margin={{ top: 8, right: 8, left: -12, bottom: 0 }} barCategoryGap="18%">
          <CartesianGrid stroke={GRID} vertical={false} />
          <XAxis dataKey={x} {...AXIS} tickFormatter={xFormat} minTickGap={28} />
          <YAxis {...AXIS} axisLine={false} width={52} allowDecimals={false} tickFormatter={(v) => (format ? format(v) : String(v))} />
          <Tooltip content={<ChartTooltip labelFormat={xFormat} format={format ? (v) => format(v) : undefined} />} />
          {series.map((s, i) => (
            <Bar key={s.key} dataKey={s.key} name={s.label} stackId="a" fill={s.color} stroke={SURFACE} strokeWidth={1}
              radius={i === series.length - 1 ? [3, 3, 0, 0] : 0} isAnimationActive={false} />
          ))}
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}

/** Horizontal bars as an accessible list (label · bar · value), one colour per entity. */
export function BarList({ items, format = (v) => String(v), empty }: {
  items: { label: string; value: number; color: string; hint?: string; icon?: ReactNode }[];
  format?: (v: number) => string; empty?: ReactNode;
}) {
  if (!items.length) return <>{empty}</>;
  const max = Math.max(...items.map((i) => i.value), 1e-9);
  return (
    <ul className="space-y-2.5">
      {items.map((i) => (
        <li key={i.label} title={i.hint ?? `${i.label}: ${format(i.value)}`}>
          <div className="flex justify-between text-xs mb-1 gap-2">
            <span className="flex items-center gap-1.5 text-white/80 truncate">{i.icon}{i.label}</span>
            <span className="font-mono text-white/70 tabular-nums">{format(i.value)}</span>
          </div>
          <div className="h-2 rounded-full bg-white/[0.05] overflow-hidden">
            <div className="h-full rounded-full transition-[width] duration-700 ease-out"
              style={{ width: `${Math.max((i.value / max) * 100, i.value > 0 ? 2 : 0)}%`, background: i.color }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Monthly NDVI with the leaf-off months shaded and the forest threshold marked. */
export function NdviChart({ points, lowMonths, height = 200 }: {
  points: { month: string; date: string; ndvi: number }[]; lowMonths: number[]; height?: number;
}) {
  const data = points.map((p) => ({ ...p, ndvi: Math.round(p.ndvi * 1000) / 1000 }));
  // Contiguous runs of leaf-off months → shaded bands
  const runs: [string, string][] = [];
  for (const p of data) {
    const low = lowMonths.includes(Number(p.month.slice(5, 7)));
    const last = runs[runs.length - 1];
    if (!low) continue;
    const prevIdx = data.indexOf(p) - 1;
    if (last && prevIdx >= 0 && last[1] === data[prevIdx].month) last[1] = p.month;
    else runs.push([p.month, p.month]);
  }
  const monthLabel = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', year: '2-digit', timeZone: 'UTC' });
  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 8, right: 12, left: -16, bottom: 0 }}>
        <CartesianGrid stroke={GRID} vertical={false} />
        {runs.map(([a, b]) => <ReferenceArea key={a} x1={a} x2={b} fill="#d28e05" fillOpacity={0.08} stroke="none" />)}
        <XAxis dataKey="month" {...AXIS} tickFormatter={monthLabel} minTickGap={20} />
        <YAxis {...AXIS} axisLine={false} width={44} domain={[0, 1]} ticks={[0, 0.25, 0.45, 0.75, 1]} />
        <ReferenceLine y={0.45} stroke="rgba(16,185,129,0.45)" strokeDasharray="4 4"
          label={{ value: 'forest', position: 'insideTopRight', fill: 'rgba(16,185,129,0.7)', fontSize: 10 }} />
        <Tooltip content={<ChartTooltip labelFormat={monthLabel} format={(v) => v.toFixed(2)} />} cursor={{ stroke: 'rgba(255,255,255,0.25)' }} />
        <Line type="monotone" dataKey="ndvi" name="Mean NDVI" stroke="#0aac23" strokeWidth={2} dot={{ r: 3, fill: '#0aac23', stroke: SURFACE, strokeWidth: 2 }}
          activeDot={{ r: 5, stroke: SURFACE, strokeWidth: 2 }} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Horizontal stacked bar of parts of a whole (≤ 5 parts), each labelled in the legend. */
export function PartsBar({ parts, label }: { parts: { label: string; value: number; color: string }[]; label: string }) {
  const total = parts.reduce((a, p) => a + p.value, 0) || 1;
  return (
    <div className="space-y-2">
      <div className="flex h-3 rounded-full overflow-hidden gap-[2px]" role="img" aria-label={label}>
        {parts.filter((p) => p.value > 0).map((p) => (
          <div key={p.label} title={`${p.label}: ${p.value}`} className="transition-[width] duration-700"
            style={{ width: `${(p.value / total) * 100}%`, background: p.color }} />
        ))}
      </div>
      <ul className="grid grid-cols-2 gap-1.5 text-xs">
        {parts.map((p) => (
          <li key={p.label} className="flex items-center justify-between gap-2">
            <span className="flex items-center gap-1.5 text-white/75"><span className="w-2 h-2 rounded-full" style={{ background: p.color }} />{p.label}</span>
            <span className="font-mono text-white/60 tabular-nums">{p.value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
