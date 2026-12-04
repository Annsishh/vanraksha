import { useEffect, useState } from 'react';
import {
  AlertTriangle, Download, ExternalLink, Flame, Landmark, Leaf, Mountain, RefreshCw, ShieldAlert, Pickaxe, Factory, Droplets, Sprout, Axe, Info,
  Gauge, Activity, Filter, Timer, CheckCircle2, MinusCircle,
} from 'lucide-react';
import type { AreaRecord, ScanSummary } from '../lib/api';
import { api, fieldUrls } from '../lib/api';
import type { DriverType } from '../../backend/analysis/drivers';
import {
  CLASS_META, CLASS_ORDER, DRIVER_META, PRIORITY_META, TREND_META, fmtCoords, fmtHa, fmtPct, fmtTonnes, mapsLink,
} from '../lib/format';
import { buildOfficialReport, downloadReport, reportFileName } from '../lib/pdf';
import { BeforeAfter, SatTile } from './SatTile';
import { Card, PriorityBadge, ScoreGauge, Stat } from './ui';
import { NdviChart, TrendArea } from './charts';
import { LegalCard, RadarCard, RecentCard, VerdictBadge } from './AdvancedChecks';

/**
 * Officer-grade PDF: registers a SHA-256 fingerprint (+ QR to check it) and
 * includes the latest field verdict on this area's alerts. Falls back to the
 * plain offline report if anything fails.
 */
function PdfButton({ record }: { record: AreaRecord }) {
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true);
    try {
      const alerts = await api.alerts().catch(() => []);
      const verification = alerts.find((a) => a.aoi_id === record.aoi_id && a.verification)?.verification ?? null;
      const doc = await buildOfficialReport(record, { issue: api.issueEvidence, verification, fieldUrls });
      doc.save(reportFileName(record));
    } catch {
      downloadReport(record);
    } finally { setBusy(false); }
  };
  return (
    <button onClick={go} disabled={busy} className="btn-primary" title="Evidence report with legal provisions, sign-off block and a tamper-check QR code">
      <Download size={14} className={busy ? 'animate-pulse' : ''} /> {busy ? 'Preparing…' : 'PDF report'}
    </button>
  );
}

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
            {r.confidence && (
              <p className="text-xs text-white/70 flex items-center gap-1.5">
                <Gauge size={12} className="text-emerald-400" />
                Evidence score <b className="tabular-nums">{r.confidence.score}/100</b> ·
                {r.confidence.subject === 'loss'
                  ? <span className={r.confidence.confirmation === 'confirmed' ? 'text-emerald-300' : 'text-amber-200'}>{r.confidence.confirmation === 'confirmed' ? `confirmed by ${r.confidence.signals.length} independent signals` : 'single signal — suspected'}</span>
                  : <span>no loss signal from any instrument</span>}
              </p>
            )}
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
            <PdfButton record={r} />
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
        <Stat label="CO₂ released" value={r.carbon ? fmtTonnes(r.carbon.co2Tonnes) : '—'}
          hint={r.carbon?.basis === 'local' && r.biomass ? `${r.biomass.totalTcPerHa.toFixed(0)} t C/ha measured here` : 'Upper bound (India average)'} />
        <Stat label="Forest cover" value={r.landChange ? `${fmtPct(r.landChange.forestShareBefore, 0)} → ${fmtPct(r.landChange.forestShareAfter, 0)}` : '—'} hint="Share of the tile" />
        <Stat label="Flood / landslide risk" value={r.risk ? r.risk.level.toUpperCase() : '—'} hint={r.risk ? `${r.risk.score}/${r.risk.maxScore} points` : 'Unavailable'} />
      </div>

      <div className="grid lg:grid-cols-3 gap-6">
        <ConfidenceCard record={r} />
        <SeasonalCard record={r} />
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

      {r.timings?.total != null && (
        <p className="text-[11px] text-white/40 flex items-center gap-1.5 flex-wrap">
          <Timer size={12} /> Scanned in {(r.timings.total / 1000).toFixed(1)} s ·
          {Object.entries(r.timings).filter(([k]) => k !== 'total').map(([k, v]) => `${k} ${(v / 1000).toFixed(1)} s`).join(' · ')}
        </p>
      )}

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
      {lc.excluded?.length ? (
        <div className="rounded-lg border border-emerald-400/20 bg-emerald-400/5 p-2.5 space-y-1">
          <div className="text-[11px] font-semibold text-emerald-200 flex items-center gap-1.5"><Filter size={12} /> Removed by accuracy filters</div>
          {lc.excluded.map((e, i) => <p key={i} className="text-[11px] text-white/65"><b className="font-mono">{fmtHa(e.sqKm, 2)}</b> · {e.reason}</p>)}
        </div>
      ) : null}
      {record.landcover && (
        <p className="text-[11px] text-white/45">
          Reference land cover: {record.landcover.sources.join(' + ')} · {fmtPct(record.landcover.forestShare, 0)} forest, {fmtPct(record.landcover.agriUrbanShare, 0)} cropland/built-up (excluded)
        </p>
      )}
      <p className="text-[11px] text-white/45">{lc.method}</p>
    </div>
  );
}

function ScanHistory({ aoiId, updatedAt }: { aoiId: string; updatedAt: string }) {
  const [rows, setRows] = useState<ScanSummary[] | null>(null);
  useEffect(() => { api.scanHistory(aoiId).then(setRows).catch(() => setRows([])); }, [aoiId, updatedAt]);
  if (!rows || rows.length < 1) return null;
  const ordered = [...rows].reverse().map((s) => ({ at: s.at, lossHa: Math.round(s.lostSqKm * 10000) / 100, confidence: s.confidence ?? null, priority: s.priority }));
  return (
    <Card title={`Scan history · ${rows.length} scan${rows.length > 1 ? 's' : ''}`} icon={<RefreshCw size={16} />}
      subtitle="New forest loss found by each scan of this area">
      {ordered.length > 1
        ? <TrendArea data={ordered} x="at" y="lossHa" name="New loss" color="#d28e05" format={(v) => `${v} ha`} height={180} />
        : <p className="text-sm text-white/55">First scan: {fmtHa(rows[0].lostSqKm)}. The trend appears after the next rescan.</p>}
      <div className="flex flex-wrap gap-1.5 mt-3">
        {ordered.slice(-12).map((s, i) => (
          <span key={i} className="chip" title={new Date(s.at).toLocaleString()}>
            <span className="w-1.5 h-1.5 rounded-full" style={{ background: PRIORITY_META[s.priority ?? 'pending'].color }} />
            {new Date(s.at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}{s.confidence != null ? ` · ${s.confidence}` : ''}
          </span>
        ))}
      </div>
    </Card>
  );
}

const Muted = ({ children }: { children: React.ReactNode }) => <p className="text-sm text-white/55">{children}</p>;
const Source = ({ children }: { children: React.ReactNode }) => <p className="mt-3 text-[10px] uppercase tracking-wider text-white/30">{children}</p>;

/** Why the verdict can be trusted: independent signals, data quality, and every factor in the score. */
function ConfidenceCard({ record }: { record: AreaRecord }) {
  const c = record.confidence;
  if (!c) return <Card title="Confidence" icon={<Gauge size={16} />}><Muted>Scored on the next scan.</Muted></Card>;
  const ALL = ['Sentinel-2 year-over-year change', 'Sentinel-2 pass-to-pass change', 'Sentinel-1 radar backscatter drop', 'YOLOv11 segmentation growth', 'NASA FIRMS fire hotspot', 'Seen again on the previous scan'];
  return (
    <Card title="Confidence" icon={<Gauge size={16} />} subtitle={c.subject === 'loss' ? 'How strongly the evidence supports loss' : 'How reliable the “no change” verdict is'}>
      <div className="flex items-start gap-4">
        <ScoreGauge score={c.score} label={c.subject === 'loss' ? (c.confirmation === 'confirmed' ? 'Confirmed' : 'Suspected') : 'No loss'} sub={`${c.level} confidence`} />
        <ul className="text-xs space-y-1 flex-1 pt-1">
          {ALL.map((sig) => {
            const on = c.signals.includes(sig);
            return (
              <li key={sig} className={`flex items-center gap-1.5 ${on ? 'text-white/85' : 'text-white/35'}`}>
                {on ? <CheckCircle2 size={12} className="text-emerald-400 shrink-0" /> : <MinusCircle size={12} className="shrink-0" />}{sig}
              </li>
            );
          })}
        </ul>
      </div>
      <ul className="mt-4 space-y-1 border-t border-white/5 pt-3">
        {c.factors.map((f, i) => (
          <li key={i} className="flex justify-between gap-3 text-[11px]">
            <span className="text-white/65">{f.label}</span>
            <span className={`font-mono tabular-nums ${f.points >= 0 ? 'text-emerald-300' : 'text-orange-300'}`}>{f.points > 0 ? '+' : ''}{f.points}</span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-[10px] text-white/35">An evidence score from transparent rules (capped at 95). Measured field precision is on the Accuracy tab.</p>
    </Card>
  );
}

/** 13-month vegetation history: tells leaf-drop seasons from real clearing. */
function SeasonalCard({ record }: { record: AreaRecord }) {
  const s = record.seasonal;
  return (
    <Card className="lg:col-span-2" title="Vegetation over 13 months" icon={<Activity size={16} />}
      subtitle={s ? s.note : 'Monthly mean NDVI of the tile from the clearest Sentinel-2 pass each month'}>
      {s && s.points.length >= 2 ? (
        <>
          <NdviChart points={s.points} lowMonths={s.lowMonths} />
          <div className="flex flex-wrap gap-2 mt-2 text-[11px]">
            {s.deciduous && <span className="chip"><span className="w-2 h-2 rounded-sm" style={{ background: '#d28e05', opacity: 0.6 }} /> Shaded: leaf-off season</span>}
            {s.anomaly != null && <span className="chip">vs same month last year: {s.anomaly >= 0 ? '+' : ''}{s.anomaly.toFixed(2)} NDVI{s.zScore != null ? ` (${s.zScore.toFixed(1)}σ)` : ''}</span>}
            {s.amplitude != null && <span className="chip">seasonal swing {s.amplitude.toFixed(2)}</span>}
          </div>
        </>
      ) : <Muted>{record.sourceErrors?.ndviSeries ? `Unavailable: ${record.sourceErrors.ndviSeries}` : 'Not enough clear months yet.'}</Muted>}
    </Card>
  );
}
