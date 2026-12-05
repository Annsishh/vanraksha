import { Fragment, useEffect, useState } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, FileSearch, History, ShieldX } from 'lucide-react';
import { api, type EvidenceCheck } from '../lib/api';
import { Logo } from './Logo';
import { ForestBackdrop } from '../components/ForestBackdrop';

// Public page behind the QR code on every PDF: is this printed report genuine?

const STATUS = {
  genuine: { icon: CheckCircle2, color: '#0aac23', title: 'Genuine report', text: 'The data stored by VanRakshak still matches the fingerprint printed on this report. It has not been altered.' },
  superseded: { icon: History, color: '#fbb315', title: 'Genuine, but superseded', text: 'This report was issued by VanRakshak, but the area has been rescanned since. Download a fresh report for the latest figures.' },
  altered: { icon: ShieldX, color: '#dc3c3d', title: 'Does not match', text: 'The stored record no longer hashes to the printed fingerprint. Treat the printed figures with caution and contact the issuing office.' },
  missing: { icon: AlertTriangle, color: '#f18a59', title: 'Source record removed', text: 'The reference was issued, but the underlying scan or report is no longer stored.' },
} as const;

export function EvidencePage({ refId, navigate }: { refId: string; navigate: (hash: string) => void }) {
  const [data, setData] = useState<EvidenceCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { api.checkEvidence(refId).then(setData).catch((e) => setError(e.message)); }, [refId]);
  const s = data ? STATUS[data.status] : null;
  const Icon = s?.icon ?? FileSearch;

  return (
    <div className="min-h-screen text-white">
      <div className="app-bg" aria-hidden><ForestBackdrop variant="app" /></div>
      <header className="border-b border-white/[0.07]">
        <div className="max-w-3xl mx-auto px-4 h-16 flex items-center gap-3">
          <button onClick={() => navigate('#/')} className="flex items-center gap-2 text-white/60 hover:text-white"><ArrowLeft size={16} /><Logo small /></button>
          <span className="ml-auto text-xs text-white/45">Report authenticity check</span>
        </div>
      </header>
      <main className="on-forest max-w-3xl mx-auto px-4 py-10 space-y-6">
        <div className="glass p-6 space-y-4">
          <div className="flex items-center gap-3">
            <Icon size={34} style={{ color: s?.color ?? '#9c9c9c' }} />
            <div>
              <div className="text-xs uppercase tracking-wider text-white/45">Reference</div>
              <div className="font-mono text-lg">{refId}</div>
            </div>
          </div>
          {error && <p className="text-red-300">{error}</p>}
          {!data && !error && <p className="text-white/55">Checking…</p>}
          {data && s && (
            <>
              <div className="rounded-xl border p-4" style={{ borderColor: `${s.color}66`, background: `${s.color}12` }}>
                <div className="font-semibold text-lg" style={{ color: s.color }}>{s.title}</div>
                <p className="text-sm text-white/75 mt-1">{s.text}</p>
              </div>
              <dl className="grid sm:grid-cols-[10rem_1fr] gap-x-4 gap-y-2 text-sm">
                <dt className="text-white/50">Type</dt><dd>{data.kind === 'area' ? 'Forest-change evidence report' : 'Citizen report receipt'}</dd>
                <dt className="text-white/50">Issued</dt><dd>{new Date(data.issuedAt).toLocaleString()}</dd>
                <dt className="text-white/50">Fingerprint (SHA-256)</dt><dd className="font-mono text-xs break-all">{data.hash}</dd>
                {Object.entries(data.facts).filter(([k, v]) => k !== 'images' && v != null && typeof v !== 'object').slice(0, 10).map(([k, v]) => (
                  <Fragment key={k}><dt className="text-white/50">{k.replace(/([A-Z])/g, ' $1').toLowerCase()}</dt><dd>{String(v)}</dd></Fragment>
                ))}
              </dl>
              {data.kind === 'area' && (
                <button className="btn-secondary" onClick={() => navigate(`#/app/area/${data.targetId}`)}>Open the latest scan of this area</button>
              )}
            </>
          )}
        </div>
        <p className="text-xs text-white/40">
          Every VanRakshak PDF carries a SHA-256 fingerprint of the facts and satellite images it contains, registered when it was issued.
          This page recomputes the fingerprint from the stored data.
        </p>
      </main>
    </div>
  );
}
