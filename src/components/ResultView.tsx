import { useEffect, useState } from 'react';
import {
  AlertTriangle, Download, ExternalLink, Flame, Landmark, Leaf, Mountain, RefreshCw, ShieldAlert, Pickaxe, Factory, Droplets, Sprout, Axe, Info,
} from 'lucide-react';
import type { AreaRecord, ScanSummary } from '../lib/api';
import { api } from '../lib/api';
import type { DriverType } from '../../backend/analysis/drivers';
import {
  CLASS_META, CLASS_ORDER, DRIVER_META, PRIORITY_META, TREND_META, fmtCoords, fmtHa, fmtPct, fmtTonnes, mapsLink,
} from '../lib/format';
import { downloadReport } from '../lib/pdf';
import { BeforeAfter, SatTile } from './SatTile';
import { Card, PriorityBadge, Stat } from './ui';
import { LegalCard, RadarCard, RecentCard, VerdictBadge } from './AdvancedChecks';

const DRIVER_ICON: Record<DriverType, React.ComponentType<{ size?: number; className?: string }>> = {
  mining: Pickaxe, industrial: Factory, fire: Flame, logging: Axe, flooding: Droplets, regrowth: Sprout,
};

export function ResultView({ record, onRescan, busy, onManageBoundaries }: {
  record: AreaRecord; onRescan?: () => void; busy?: boolean; onManageBoundaries?: () => void;
}) {
  const r = record;
  const t0 = r.frames?.find((f) => f.label === 'T0');
  const before = r.baseline?.status === 'ok' ? r.baseline : r.frames?.find((f) => f.label === 'T-60' && f.status === 'ok');
  const strict = (r.protectedAreas ?? []).filter((p) => p.strict);

  return (
    <div className="space-y-6">
      {/* Header */}
      <Card>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-3 flex-wrap">
              <h2 className="text-xl font-bold tracking-tight">{r.name ?? r.aoi_id}</h2>
              <PriorityBadge priority={r.priority ?? 'pending'} />
              {r.legal && r.legal.verdict !== 'no_loss' && <VerdictBadge verdict={r.legal.verdict} />}
            </div>
            <p className="text-xs text-white/50 font-mono">
              {fmtCoords(r.coords)} · {r.isro?.state ?? 'state unknown'} · scanned {new Date(r.updatedAt).toLocaleString()}
            </p>
            {r.trend && <p className="text-xs text-white/60">{TREND_META[r.trend]}</p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {onRescan && (
              <button onClick={onRescan} disabled={busy}
                className="btn-secondary"><RefreshCw size={14} className={busy ? 'animate-spin' : ''} /> Rescan now</button>
            )}
            {r.coords && (
              <a href={mapsLink(r.coords)} target="_blank" rel="noreferrer" className="btn-secondary">
                <ExternalLink size={14} /> Google Maps
              </a>
            )}
            <button onClick={() => downloadReport(r)} className="btn-primary"><Download size={14} /> PDF report</button>
          </div>
        </div>
        {r.priorityReasons?.length ? (
          <ul className="mt-4 space-y-1">
            {r.priorityReasons.map((reason, i) => (
              <li key={i} className="text-sm text-white/80 flex gap-2">
                <span className="mt-2 w-1.5 h-1.5 rounded-full shrink-0" style={{ background: PRIORITY_META[r.priority ?? 'pending'].color }} />
                {reason}
              </li>
            ))}
          </ul>
        ) : null}
      </Card>

      {/* Headline numbers */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
        <Stat label="New forest loss (1 yr)" value={fmtHa(r.lostSqKm ?? 0)}
          hint={r.landChange ? 'Spectral change, year over year' : r.radar && !r.yoloGrowthSqKm ? 'Radar (no clear optical image)' : 'YOLO growth (no spectral check)'} />
        <Stat label="Fresh loss (latest pass)" value={r.recent?.reliable ? fmtHa(r.recent.lostSqKm, 2) : '—'}
          hint={r.recent ? `${r.recent.previous.date} → ${r.recent.latest.date}` : 'No clear pass pair'} />
        <Stat label="Radar loss" value={r.radar ? fmtHa(r.radar.lossSqKm, 2) : '—'} hint={r.radar ? `Sentinel-1 · ${r.radar.latestDate}` : 'Unavailable'} />
        <Stat label="CO₂ released" value={r.carbon ? fmtTonnes(r.carbon.co2Tonnes) : '—'} hint="Upper-bound estimate" />
        <Stat label="Forest cover" value={r.landChange ? `${fmtPct(r.landChange.forestShareBefore, 0)} → ${fmtPct(r.landChange.forestShareAfter, 0)}` : '—'} hint="Share of the tile" />
        <Stat label="Flood / landslide risk" value={r.risk ? r.risk.level.toUpperCase() : '—'} hint={r.risk ? `${r.risk.score}/${r.risk.maxScore} points` : 'Unavailable'} />
      </div>

      <LegalCard record={r} onManage={onManageBoundaries} />

      {/* Causes */}
      <Card title="What is driving the change" icon={<AlertTriangle size={16} />}>
        {r.drivers?.length ? (
          <div className="grid md:grid-cols-2 gap-3">
            {r.drivers.map((d, i) => {
              const Icon = DRIVER_ICON[d.type];
              return (
                <div key={i} className="rounded-lg border border-white/10 bg-black/30 p-4 space-y-2">
                  <div className="flex items-center gap-2">
                    <span className="w-7 h-7 rounded-md flex items-center justify-center" style={{ background: `${DRIVER_META[d.type].color}26`, color: DRIVER_META[d.type].color }}>
                      <Icon size={16} />
                    </span>
                    <span className="font-semibold text-sm">{d.label}</span>
                  </div>
                  <div className="text-xs text-white/60">{fmtHa(d.area_sqkm)} · {d.confidence} confidence</div>
                  <ul className="text-xs text-white/75 space-y-1 list-disc pl-4">
                    {d.evidence.map((e, j) => <li key={j}>{e}</li>)}
                  </ul>
                </div>
              );
            })}
          </div>
        ) : (
          <p className="text-sm text-white/60">No significant logging, mining, industrial, fire or flood change found in this tile.</p>
        )}
        {r.yoloCorroborated === false && (r.trend === 'new_clearing' || r.trend === 'active_deforestation') && (
          <p className="mt-3 text-xs text-yellow-200/80 flex gap-2"><Info size={14} className="shrink-0 mt-0.5" />
            The YOLO model outlined a patch, but the year-over-year spectral check found no matching loss — treated as unverified.</p>
        )}
      </Card>

      {/* Imagery */}
      <div className="grid lg:grid-cols-5 gap-6">
        <Card className="lg:col-span-3" title="Before / after" icon={<Leaf size={16} />}>
          {before?.imageBase64 && t0?.imageBase64 ? (
            <BeforeAfter
              before={before.imageBase64}
              after={t0.imageBase64}
              beforeLabel={`${before.label === 'T-365' ? 'Year ago' : 'T-60'} · ${before.date}`}
              afterLabel={`Now · ${t0.date}`}
              overlay={r.landChange?.changeMapBase64}
              afterFrame={t0.status === 'ok' ? t0 : null}
              boundaries={r.legal?.overlayBase64}
            />
          ) : <p className="text-sm text-white/60">Not enough clear imagery to compare.</p>}
        </Card>
        <Card className="lg:col-span-2" title="Land change, year over year" icon={<Mountain size={16} />}>
          {r.landChange ? <ChangeBreakdown record={r} /> : <p className="text-sm text-white/60">Needs a clear image now and a year ago.</p>}
        </Card>
      </div>

      <div className="grid lg:grid-cols-2 gap-6">
        <RecentCard record={r} />
        <RadarCard record={r} />
      </div>

      <Card title="Time series · Sentinel-2 L2A, 10 m" icon={<Leaf size={16} />}>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <SatTile frame={r.baseline} title="Year ago" />
          <SatTile frame={r.frames?.find((f) => f.label === 'T-60')} title="T-60 days" />
          <SatTile frame={r.frames?.find((f) => f.label === 'T-30')} title="T-30 days" />
          <SatTile frame={t0} title="Now (T0)" highlight />
        </div>
        <p className="mt-3 text-[11px] text-white/45">
          Red outlines: YOLOv11 deforestation segmentation (dashed = cut off by the tile edge). The model outlines all cleared land in view,
          so new loss is measured from change, not from the outline size.
        </p>
      </Card>

      {/* Context */}
      <div className="grid md:grid-cols-2 xl:grid-cols-4 gap-4">
        <Card title="Protection status" icon={<ShieldAlert size={16} />}>
          {r.protectedAreas == null ? <Muted>{r.sourceErrors?.protectedAreas ?? 'Unavailable'}</Muted>
            : r.protectedAreas.length ? (
              <ul className="space-y-2">
                {r.protectedAreas.map((p, i) => (
                  <li key={i} className="text-sm">
                    <div className="font-medium">{p.name}</div>
                    <div className="text-xs text-white/55">{p.kind}{p.status ? ` · ${p.status}` : ''}{p.strict ? ' · legally protected' : ''}</div>
                  </li>
                ))}
              </ul>
            ) : <Muted>Not inside a registered protected area</Muted>}
          {strict.length > 0 && <p className="mt-2 text-[11px] text-red-300">Any clearing here is escalated to Critical.</p>}
          <Source>World Database on Protected Areas</Source>
        </Card>
        <Card title="ISRO land use" icon={<Landmark size={16} />}>
          {r.isro?.classes.length ? (
            <ul className="space-y-1">
              {r.isro.classes.map((c, i) => <li key={i} className="text-sm">{c.level1}{c.level2 ? <span className="text-white/55"> / {c.level2}</span> : null}</li>)}
            </ul>
          ) : <Muted>{r.isro ? 'No ISRO LULC class here' : r.sourceErrors?.isro ?? 'Unavailable'}</Muted>}
          <Source>ISRO Bhuvan · NRSC LULC 1:50K</Source>
        </Card>
        <Card title="Mapped land use nearby" icon={<Factory size={16} />}>
          {r.osm ? (r.osm.landuse.length ? (
            <ul className="space-y-1">
              {r.osm.landuse.slice(0, 6).map((l, i) => <li key={i} className="text-sm capitalize">{l.kind}<span className="text-white/55 normal-case"> · {l.name ?? l.tag}</span></li>)}
            </ul>
          ) : <Muted>No mines, quarries or industry mapped within 1.5 km</Muted>) : <Muted>{r.sourceErrors?.osm ? 'OpenStreetMap busy — retried, will refresh next scan' : 'Unavailable'}</Muted>}
          <Source>OpenStreetMap</Source>
        </Card>
        <Card title="Active fires" icon={<Flame size={16} />}>
          {r.fires?.enabled ? (r.fires.hotspots.length ? (
            <ul className="space-y-1">
              {r.fires.hotspots.slice(0, 5).map((f, i) => <li key={i} className="text-sm">{f.date} {f.time} UTC<span className="text-white/55"> · {f.distanceKm.toFixed(1)} km · conf {f.confidence}</span></li>)}
            </ul>
          ) : <Muted>No hotspots within {r.fires.radiusKm} km in {r.fires.days} days</Muted>)
            : <Muted>{r.fires?.note ?? 'Unavailable'}</Muted>}
          <Source>NASA FIRMS VIIRS</Source>
        </Card>
      </div>

      {r.risk && (
        <Card title="Flood & landslide exposure (indicative)" icon={<Droplets size={16} />}>
          <div className="grid md:grid-cols-3 gap-4 text-sm">
            <div className="md:col-span-2 space-y-1">
              {r.risk.reasons.length ? r.risk.reasons.map((x, i) => <p key={i} className="text-white/80">• {x}</p>) : <Muted>No risk factors triggered.</Muted>}
              <p className="text-[11px] text-white/45 pt-2">{r.risk.note}</p>
            </div>
            <div>
              <div className="text-xs text-white/50 mb-1">Settlements downhill within 10 km</div>
              <p className="text-sm text-white/80">{r.risk.downstreamPlaces.slice(0, 10).join(', ') || '—'}</p>
            </div>
          </div>
        </Card>
      )}

      {r.coords && <ScanHistory aoiId={r.aoi_id} updatedAt={r.updatedAt} />}

      {r.sourceErrors && Object.keys(r.sourceErrors).length > 0 && (
        <p className="text-[11px] text-white/40">
          Partial data: {Object.entries(r.sourceErrors).map(([k, v]) => `${k} (${v.slice(0, 80)})`).join(' · ')}
        </p>
      )}
    </div>
  );
}

function ChangeBreakdown({ record }: { record: AreaRecord }) {
  const lc = record.landChange!;
  const max = Math.max(...CLASS_ORDER.map((c) => lc.classes[c].area_sqkm), 0.0001);
  return (
    <div className="space-y-3">
      <p className="text-xs text-white/55">{lc.beforeDate} → {lc.afterDate} · {fmtPct(lc.validShare, 0)} of tile cloud-free in both</p>
      <div className="space-y-2.5" role="table" aria-label="Area per change class">
        {CLASS_ORDER.map((c) => {
          const v = lc.classes[c];
          return (
            <div key={c} role="row" title={`${CLASS_META[c].label}: ${fmtHa(v.area_sqkm, 2)} (${fmtPct(v.share)} of clear area) — ${CLASS_META[c].hint}`}>
              <div className="flex justify-between text-xs mb-1">
                <span className="flex items-center gap-1.5 text-white/80" role="cell">
                  <span className="w-2.5 h-2.5 rounded-sm" style={{ background: CLASS_META[c].color }} />{CLASS_META[c].label}
                </span>
                <span className="font-mono text-white/70" role="cell">{fmtHa(v.area_sqkm, 2)}</span>
              </div>
              <div className="h-2 rounded-full bg-white/5">
                <div className="h-full rounded-full" style={{ width: `${Math.max((v.area_sqkm / max) * 100, v.area_sqkm > 0 ? 1.5 : 0)}%`, background: CLASS_META[c].color }} />
              </div>
            </div>
          );
        })}
      </div>
      <p className="text-[11px] text-white/45">{lc.method}</p>
    </div>
  );
}

function ScanHistory({ aoiId, updatedAt }: { aoiId: string; updatedAt: string }) {
  const [rows, setRows] = useState<ScanSummary[] | null>(null);
  useEffect(() => { api.scanHistory(aoiId).then(setRows).catch(() => setRows([])); }, [aoiId, updatedAt]);
  if (!rows || rows.length < 1) return null;
  const ordered = [...rows].reverse();
  const max = Math.max(...ordered.map((s) => s.lostSqKm), 0.0001);
  return (
    <Card title={`Scan history · ${rows.length} scan${rows.length > 1 ? 's' : ''}`} icon={<RefreshCw size={16} />}>
      <div className="flex items-end gap-2 h-32" role="img" aria-label="New forest loss per scan">
        {ordered.map((s, i) => (
          <div key={i} className="flex-1 h-full flex flex-col justify-end items-center gap-1 group" title={`${new Date(s.at).toLocaleString()} · ${fmtHa(s.lostSqKm)} · ${s.priority ?? ''}`}>
            <span className="text-[10px] font-mono text-white/60 opacity-0 group-hover:opacity-100">{fmtHa(s.lostSqKm)}</span>
            <div className="w-full max-w-10 rounded-t" style={{ height: `${Math.max((s.lostSqKm / max) * 85, 2)}%`, background: PRIORITY_META[s.priority ?? 'pending'].color }} />
            <span className="text-[10px] text-white/45">{s.sceneDate?.slice(5) ?? '—'}</span>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-white/45 mt-2">Bar = new forest loss found by each scan; colour = priority at that scan.</p>
    </Card>
  );
}

const Muted = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-white/55">{children}</p>;
const Source = ({ children }: { children: React.ReactNode }) => <p className="mt-3 text-[10px] uppercase tracking-wider text-white/30">{children}</p>;
