import { Gavel, Radar, Timer, ShieldX, ShieldCheck, ShieldQuestion, CloudOff } from 'lucide-react';
import type { AreaRecord } from '../lib/api';
import { BOUNDARY_GROUP, CLASS_META, CLASS_ORDER, VERDICT_META, fmtHa, fmtPct } from '../lib/format';
import { BeforeAfter } from './SatTile';
import { Card } from './ui';
import type { LegalVerdict } from '../../backend/legal/assess';

const VERDICT_ICON: Record<LegalVerdict, React.ComponentType<{ size?: number }>> = {
  likely_illegal: ShieldX, unverified: ShieldQuestion, permitted: ShieldCheck, no_loss: ShieldCheck,
};

export function VerdictBadge({ verdict, small }: { verdict: LegalVerdict; small?: boolean }) {
  const m = VERDICT_META[verdict];
  const Icon = VERDICT_ICON[verdict];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border font-semibold uppercase tracking-wider ${small ? 'px-2 py-0.5 text-[10px]' : 'px-3 py-1 text-[11px]'}`}
      style={{ borderColor: `${m.color}80`, background: `${m.color}1f`, color: m.color }} title={m.blurb}>
      <Icon size={small ? 11 : 13} />{m.label}
    </span>
  );
}

/** "Is this clearing allowed?" — loss split by permitted / restricted / unknown land. */
export function LegalCard({ record, onManage }: { record: AreaRecord; onManage?: () => void }) {
  const legal = record.legal;
  if (!legal) {
    return (
      <Card title="Legal check" icon={<Gavel size={16} />}>
        <p className="text-sm text-white/60">Needs a clear optical image to place the clearing against lease and forest boundaries.</p>
      </Card>
    );
  }
  const rows = [
    { label: 'Inside restricted zones', value: legal.insideRestrictedSqKm, color: '#e24d8b' },
    { label: 'Beyond a lease boundary (≤ 300 m)', value: legal.beyondPermittedSqKm, color: '#dc3c3d' },
    { label: 'Inside lease / approved diversion', value: legal.insidePermittedSqKm, color: '#338ced' },
    { label: 'Outside every boundary on file', value: legal.unknownSqKm, color: '#9c9c9c' },
  ];
  const max = Math.max(...rows.map((r) => r.value), 0.0001);
  return (
    <Card title="Legal check · is this clearing allowed?" icon={<Gavel size={16} />}
      action={onManage && <button onClick={onManage} className="text-[11px] text-emerald-300 hover:underline">Manage boundaries</button>}>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <VerdictBadge verdict={legal.verdict} />
          <span className="text-sm text-white/85">{legal.headline}</span>
        </div>
        {legal.verdict !== 'no_loss' && (
          <div className="space-y-2" role="table" aria-label="Cleared area by legal status">
            {rows.map((r) => (
              <div key={r.label} role="row" title={`${r.label}: ${fmtHa(r.value, 2)}`}>
                <div className="flex justify-between text-xs mb-1">
                  <span className="flex items-center gap-1.5 text-white/75" role="cell">
                    <span className="w-2.5 h-2.5 rounded-sm" style={{ background: r.color }} />{r.label}
                  </span>
                  <span className="font-mono text-white/70" role="cell">{fmtHa(r.value, 2)}</span>
                </div>
                <div className="h-1.5 rounded-full bg-white/5">
                  <div className="h-full rounded-full" style={{ width: `${Math.max((r.value / max) * 100, r.value > 0 ? 1.5 : 0)}%`, background: r.color }} />
                </div>
              </div>
            ))}
          </div>
        )}
        {legal.boundaries.length > 0 && (
          <div>
            <div className="text-[11px] uppercase tracking-wider text-white/45 mb-1.5">Boundaries in this tile</div>
            <ul className="space-y-1">
              {legal.boundaries.map((b) => (
                <li key={b.id} className="text-xs flex items-center gap-2">
                  <span className="w-3 h-0.5 shrink-0" style={{ background: BOUNDARY_GROUP[b.kind].color }} />
                  <span className="text-white/85">{b.name}</span>
                  <span className="text-white/45">{BOUNDARY_GROUP[b.kind].label}{b.detail ? ` · ${b.detail}` : ''} · {b.source === 'wdpa' ? 'WDPA' : 'uploaded'} · covers {fmtPct(b.coverShare, 0)}</span>
                  {b.lossSqKm > 0 && <span className="ml-auto font-mono text-white/65">{fmtHa(b.lossSqKm, 2)} cleared</span>}
                </li>
              ))}
            </ul>
          </div>
        )}
        {legal.reasons.length > 0 && (
          <ul className="text-xs text-white/70 space-y-1 list-disc pl-4">{legal.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
        )}
        <p className="text-[11px] text-white/40">{legal.note}</p>
      </div>
    </Card>
  );
}

/** Newest clear pass vs the one before it — the earliest optical warning. */
export function RecentCard({ record }: { record: AreaRecord }) {
  const r = record.recent;
  return (
    <Card title="Pass-to-pass · latest Sentinel-2 images" icon={<Timer size={16} />}>
      {!r ? (
        <Empty>{record.sourceErrors?.recentPair ?? 'Fewer than two clear passes in the last 60 days (cloud). Radar covers this case.'}</Empty>
      ) : (
        <div className="space-y-3">
          {r.previous.imageBase64 && r.latest.imageBase64 && (
            <BeforeAfter before={r.previous.imageBase64} after={r.latest.imageBase64}
              beforeLabel={`Previous · ${r.previous.date}`} afterLabel={`Latest · ${r.latest.date}`}
              overlay={r.reliable ? r.change?.changeMapBase64 : null} overlayLabel="New change since previous pass" />
          )}
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <span><span className="text-white/50">Gap </span><b>{r.gapDays} days</b></span>
            <span><span className="text-white/50">Fresh loss </span><b className="tabular-nums">{r.reliable ? fmtHa(r.lostSqKm, 2) : '—'}</b></span>
            {r.change && <span><span className="text-white/50">Clear in both </span><b>{fmtPct(r.change.validShare, 0)}</b></span>}
          </div>
          {r.reliable && r.change && (
            <div className="flex flex-wrap gap-3 text-[11px] text-white/65">
              {CLASS_ORDER.filter((c) => r.change!.classes[c].area_sqkm > 0).map((c) => (
                <span key={c} className="flex items-center gap-1"><span className="w-2 h-2 rounded-sm" style={{ background: CLASS_META[c].color }} />{CLASS_META[c].label} {fmtHa(r.change!.classes[c].area_sqkm, 2)}</span>
              ))}
            </div>
          )}
          {r.note && <p className="text-xs text-yellow-200/80">{r.note}</p>}
          <p className="text-[11px] text-white/40">
            Catches clearing done in days: any canopy gone between two consecutive clear passes (typically 5–15 days apart). Isolated pixels are ignored.
          </p>
        </div>
      )}
    </Card>
  );
}

/** Sentinel-1 radar — sees through cloud. */
export function RadarCard({ record }: { record: AreaRecord }) {
  const r = record.radar;
  return (
    <Card title="Radar · Sentinel-1 (sees through cloud)" icon={<Radar size={16} />}>
      {!r ? (
        <Empty>{record.sourceErrors?.radar ?? record.sourceErrors?.radarChange ?? 'No Sentinel-1 pass with a same-orbit reference in the last 75 days.'}</Empty>
      ) : (
        <div className="space-y-3">
          <BeforeAfter before={r.referenceImageBase64} after={r.latestImageBase64} mime="image/png"
            beforeLabel={`Reference · ${r.referenceDates.length} pass${r.referenceDates.length > 1 ? 'es' : ''}`} afterLabel={`Latest · ${r.latestDate}`}
            overlay={r.changeMapBase64} overlayLabel="Backscatter drop ≥ 3 dB" />
          <div className="flex flex-wrap gap-x-6 gap-y-1 text-sm">
            <span><span className="text-white/50">Radar loss </span><b className="tabular-nums">{fmtHa(r.lossSqKm, 2)}</b></span>
            <span><span className="text-white/50">Canopy-like </span><b>{fmtPct(r.canopyShare, 0)}</b></span>
            <span><span className="text-white/50">Mean VH </span><b className="tabular-nums">{r.meanVhDbReference?.toFixed(1)} → {r.meanVhDbLatest?.toFixed(1)} dB</b></span>
          </div>
          <p className="text-[11px] text-white/45">Compared with {r.referenceDates.join(', ')} · {r.orbit}. Bright = strong return (canopy), dark = smooth ground or water.</p>
          <p className="text-[11px] text-white/40">{r.method}</p>
        </div>
      )}
    </Card>
  );
}

const Empty = ({ children }: { children: React.ReactNode }) => (
  <p className="text-sm text-white/60 flex gap-2"><CloudOff size={16} className="shrink-0 mt-0.5 text-white/40" />{children}</p>
);
