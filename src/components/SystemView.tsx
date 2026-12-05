import { Clock, Cpu, Database, Gauge, Layers, Radio, Server, Timer, Zap } from 'lucide-react';
import { api, type SystemInfo, type TopicLag } from '../lib/api';
import { useLiveConnected, useLiveData } from '../lib/live';
import { Card, Empty, LiveBadge, Skeleton, Stat } from './ui';
import { BarList, StackedBars, TrendArea } from './charts';

const STAGE_LABEL: Record<string, string> = {
  imagery: 'Sentinel-2 imagery', yolo: 'YOLOv11 segmentation', landChange: 'Spectral change + filters',
  recentAndRadar: 'Pass-to-pass + radar', context: 'Context, legal, scoring',
};
const CACHE_LABEL: Record<string, string> = {
  imagery: 'Satellite crops', yolo: 'YOLO results', osm: 'OpenStreetMap', exposure: 'Settlements/rivers', wdpa: 'Protected areas',
  wdpab: 'PA boundaries', isro: 'ISRO Bhuvan', terrain: 'Terrain', rain: 'Rainfall', elev: 'Elevations', biomass: 'Biomass',
  cover: 'Land cover (point)', lcitem: 'Land-cover items', state: 'State lookup',
};
const sec = (ms: number | null | undefined) => (ms == null ? '—' : `${(ms / 1000).toFixed(1)} s`);

export function SystemView() {
  const connected = useLiveConnected();
  const { data, error, updatedAt } = useLiveData<SystemInfo>(() => api.system(), ['scan', 'alert', 'region'], 10000);
  if (error && !data) return <p className="text-sm text-red-300">{error}</p>;
  if (!data) return <div className="grid md:grid-cols-4 gap-3">{Array.from({ length: 8 }, (_, i) => <Skeleton key={i} className="h-24" />)}</div>;

  const m = data.metrics;
  const lag = Array.isArray(data.kafka?.lag) ? data.kafka!.lag as TopicLag[] : null;
  const totalLag = lag?.reduce((a, t) => a + t.lag, 0) ?? null;
  const cache = Object.entries(data.cache ?? {}).filter(([, v]) => v.hits + v.misses > 0);
  const c = data.counters;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">System</h1>
          <p className="text-sm text-white/50">Kafka fan-out, Redis state and cache, and how fast scans run — measured, not estimated.</p>
        </div>
        <LiveBadge connected={connected} updatedAt={updatedAt} />
      </div>

      <div className="grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-3">
        <Stat label="Median scan" icon={<Timer size={14} />} value={sec(m.p50Ms)} hint={`p95 ${sec(m.p95Ms)}`} />
        <Stat label="Scans · 24 h" icon={<Zap size={14} />} value={m.scans24h} spark={m.throughput.map((h) => h.done + h.failed)} accent="#338ced" />
        <Stat label="Failure rate" icon={<Gauge size={14} />} value={m.failureRate == null ? '—' : `${(m.failureRate * 100).toFixed(1)}%`} hint={`${m.failures24h} failed · 24 h`} />
        <Stat label="Kafka backlog" icon={<Radio size={14} />} value={totalLag ?? '—'} hint={lag ? 'messages not yet processed' : (data.kafka?.lag as any)?.error ?? 'unavailable'} />
        <Stat label="Duplicates skipped" icon={<Layers size={14} />} value={c.duplicates_skipped ?? 0} hint="Redelivered jobs (Redis SET NX)" />
        <Stat label="Live browsers" icon={<Radio size={14} />} value={data.sseClients} hint="Server-Sent Event streams" />
        <Stat label="Redis" icon={<Database size={14} />} value={data.redis ? 'Up' : 'Down'} hint={`${c.alert_events ?? 0} alert events`} />
        <Stat label="Process" icon={<Cpu size={14} />} value={`${data.process.rssMb} MB`} hint={`up ${Math.round(data.process.uptimeSec / 60)} min`} />
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <Card title="Throughput · last 24 h" icon={<Zap size={16} />} subtitle="Scans finished per hour">
          {m.scans24h ? (
            <StackedBars data={m.throughput} x="hour" xFormat={(h) => new Date(h).toLocaleTimeString([], { hour: '2-digit' })}
              series={[{ key: 'done', label: 'Done', color: '#0aac23' }, { key: 'failed', label: 'Failed', color: '#dc3c3d' }]} />
          ) : <Empty icon={<Zap size={24} />} title="No scans in the last 24 h" />}
        </Card>
        <Card title="Scan duration" icon={<Clock size={16} />} subtitle="Most recent scans, oldest → newest">
          {m.recentDurations.length > 1 ? (
            <TrendArea data={m.recentDurations.map((d, i) => ({ i: String(i + 1), s: Math.round(d.ms / 100) / 10 }))} x="i" y="s" name="Duration"
              color="#338ced" xFormat={(v) => `#${v}`} format={(v) => `${v} s`} />
          ) : <Empty icon={<Clock size={24} />} title="Run a couple of scans to see durations" />}
        </Card>
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        <Card title="Where scan time goes" icon={<Timer size={16} />} subtitle="Mean per pipeline stage (recent scans)">
          <BarList items={m.stageMs.map((x) => ({ label: STAGE_LABEL[x.stage] ?? x.stage, value: x.ms, color: '#338ced' }))} format={sec}
            empty={<Empty title="No timings yet" />} />
        </Card>
        <Card title="Kafka consumer lag" icon={<Radio size={16} />} subtitle="Per topic · consumer group">
          {lag ? (
            <ul className="space-y-3 text-xs">
              {lag.map((t) => (
                <li key={`${t.groupId}-${t.topic}`}>
                  <div className="flex justify-between gap-2"><span className="font-mono text-white/80 truncate">{t.topic}</span>
                    <span className={`font-mono ${t.lag ? 'text-amber-300' : 'text-emerald-300'}`}>{t.lag} pending</span></div>
                  <div className="text-white/40">{t.groupId} · {t.partitions.length} partition(s) · {t.produced} produced</div>
                  <div className="flex gap-1 mt-1">
                    {t.partitions.map((p) => (
                      <div key={p.partition} className="flex-1 h-1.5 rounded-full" title={`p${p.partition}: lag ${p.lag}`}
                        style={{ background: p.lag ? '#fbb315' : 'rgba(10,172,35,0.6)' }} />
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          ) : <Empty icon={<Radio size={24} />} title="Kafka lag unavailable">{(data.kafka?.lag as any)?.error}</Empty>}
        </Card>
        <Card title="Shared cache hit rate" icon={<Database size={16} />} subtitle="Redis cache since this server started">
          <BarList items={cache.map(([k, v]) => ({ label: CACHE_LABEL[k] ?? k, value: v.hits / (v.hits + v.misses), color: '#0aac23', hint: `${v.hits} hits / ${v.hits + v.misses} lookups` }))}
            format={(v) => `${Math.round(v * 100)}%`} empty={<Empty icon={<Server size={24} />} title="No cache traffic yet" />} />
        </Card>
      </div>
    </div>
  );
}
