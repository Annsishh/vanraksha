import { useEffect, useState } from 'react';
import exifr from 'exifr';
import { Camera, MapPin, Send, CheckCircle2, Download, UserRound } from 'lucide-react';
import { useCitizen } from '../lib/citizen';
import { downloadReceipt } from '../lib/pdf';
import { api, fieldUrls, type CitizenReport } from '../lib/api';
import { MapView } from './MapView';
import { OUTSIDE_INDIA, inIndia } from '../lib/india';
import { LocateButton } from './LocateButton';
import type { Fix } from '../lib/geolocate';
import { Card } from './ui';

const CATEGORIES = [
  { id: 'logging', label: 'Tree felling / logging' },
  { id: 'mining', label: 'Mining / quarrying' },
  { id: 'fire', label: 'Forest fire' },
  { id: 'encroachment', label: 'Encroachment' },
  { id: 'construction', label: 'Construction / roads' },
  { id: 'other', label: 'Other' },
];

type Loc = { lat: number; lng: number; source: 'exif' | 'device' | 'map' };

/** `showRecent`: list everyone's recent reports (officer app). The citizen portal hides it — citizens see only their own. */
export function ReportView({ onMyReports, showRecent = true }: { onMyReports?: () => void; showRecent?: boolean } = {}) {
  const citizen = useCitizen();
  const [receiptBusy, setReceiptBusy] = useState(false);
  const [category, setCategory] = useState('logging');
  const [note, setNote] = useState('');
  const [photo, setPhoto] = useState<File | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [loc, setLoc] = useState<Loc | null>(null);
  const [you, setYou] = useState<Fix | null>(null);
  const [status, setStatus] = useState<{ kind: 'idle' | 'sending' | 'ok' | 'error'; msg?: string; report?: CitizenReport }>({ kind: 'idle' });
  const [recent, setRecent] = useState<CitizenReport[]>([]);

  useEffect(() => { if (showRecent) api.reports().then(setRecent).catch(() => {}); }, [status.kind, showRecent]);
  useEffect(() => () => { if (preview) URL.revokeObjectURL(preview); }, [preview]);

  const onPhoto = async (file: File | null) => {
    setPhoto(file);
    setPreview(file ? URL.createObjectURL(file) : null);
    if (!file) return;
    // Read the GPS tag in the browser so the reporter sees where it will land
    const gps = await exifr.gps(file).catch(() => null);
    if (gps?.latitude != null && gps?.longitude != null) setLoc({ lat: gps.latitude, lng: gps.longitude, source: 'exif' });
  };

  const useDevice = (f: Fix) => { setYou(f); setLoc({ lat: f.lat, lng: f.lng, source: 'device' }); };
  // A photo's GPS tag or the device can be anywhere; reports are for places in India
  const outside = loc !== null && !inIndia(loc.lat, loc.lng);

  const submit = async () => {
    if (!loc) { setStatus({ kind: 'error', msg: 'Add a location: a geotagged photo, your device location, or click the map.' }); return; }
    if (outside) { setStatus({ kind: 'error', msg: OUTSIDE_INDIA }); return; }
    const form = new FormData();
    form.append('category', category);
    form.append('note', note);
    form.append('lat', String(loc.lat));
    form.append('lng', String(loc.lng));
    form.append('locationSource', loc.source);
    if (photo) { form.append('photo', photo); form.append('hasPhoto', 'true'); }
    setStatus({ kind: 'sending' });
    try {
      const report = await api.submitReport(form);
      setStatus({ kind: 'ok', report });
      setNote(''); setPhoto(null); setPreview(null);
    } catch (e) {
      setStatus({ kind: 'error', msg: (e as Error).message });
    }
  };

  return (
    <div className="grid lg:grid-cols-5 gap-6">
      <Card className="lg:col-span-2" title="Report a sighting" icon={<Camera size={16} />}>
        <div className="space-y-4">
          <p className="text-sm text-white/65">Seen trees being cut, a new quarry or a fire? Send a photo. It goes straight to the rangers' channel; reports near a watched area are attached to it for officials to verify.</p>
          <div className="flex items-center gap-2 rounded-lg border border-white/10 bg-black/25 px-3 py-2 text-xs">
            <UserRound size={14} className={citizen ? 'text-emerald-400' : 'text-white/45'} />
            {citizen
              ? <span className="text-white/70">Filing as <b className="text-white">{citizen.user.name}</b> — you can follow it under <button className="text-emerald-300 underline" onClick={onMyReports}>My reports</button>.</span>
              : <span className="text-white/55">Filing anonymously. <button className="text-emerald-300 underline" onClick={onMyReports}>Sign in</button> to track what happens to your report and get a receipt.</span>}
          </div>
          <label className="block space-y-1.5">
            <span className="text-[11px] uppercase tracking-wider text-white/50">What did you see?</span>
            <select value={category} onChange={(e) => setCategory(e.target.value)} className="input">
              {CATEGORIES.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-[11px] uppercase tracking-wider text-white/50">Photo (JPEG/PNG/WebP, ≤ 8 MB)</span>
            <input type="file" accept="image/jpeg,image/png,image/webp" onChange={(e) => onPhoto(e.target.files?.[0] ?? null)}
              className="block w-full text-sm text-white/70 file:mr-3 file:rounded-md file:border-0 file:bg-emerald-500 file:px-3 file:py-1.5 file:text-black file:font-semibold" />
          </label>
          {preview && <img src={preview} alt="Selected" className="rounded-lg max-h-48 object-cover" />}
          <label className="block space-y-1.5">
            <span className="text-[11px] uppercase tracking-wider text-white/50">Notes</span>
            <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={3} maxLength={1000} className="input" placeholder="Trucks at night, sound of chainsaws, approx. number of trees…" />
          </label>
          <div className="flex items-center gap-2 text-sm">
            <MapPin size={14} className="text-emerald-400" />
            {loc ? <span className="font-mono text-white/80">{loc.lat.toFixed(5)}, {loc.lng.toFixed(5)} <span className="text-white/45 font-sans">({loc.source === 'exif' ? 'from photo GPS' : loc.source === 'device' ? 'from your device' : 'picked on map'})</span></span>
              : <span className="text-white/50">No location yet</span>}
          </div>
          {outside && <p className="text-[11px] text-amber-300">{OUTSIDE_INDIA}</p>}
          <LocateButton onFix={useDevice} />
          <div className="flex gap-2">
            <button onClick={submit} disabled={status.kind === 'sending'} className="btn-primary flex-1 justify-center"><Send size={14} /> {status.kind === 'sending' ? 'Sending…' : 'Submit report'}</button>
          </div>
          {status.kind === 'ok' && (
            <div className="space-y-2">
              <p className="text-sm text-emerald-300 flex gap-2"><CheckCircle2 size={16} className="shrink-0" />
                Report saved{status.report?.nearbyAois.length ? ` and linked to ${status.report.nearbyAois.length} watched area(s)` : ''}. Thank you.</p>
              {status.report && (
                <div className="flex flex-wrap gap-2">
                  <button className="btn-secondary py-1.5 text-xs" disabled={receiptBusy} onClick={async () => {
                    setReceiptBusy(true);
                    try { await downloadReceipt(status.report!, { issue: api.issueEvidence, reporterName: citizen?.user.name ?? null, fieldUrls }); } finally { setReceiptBusy(false); }
                  }}><Download size={13} /> {receiptBusy ? 'Preparing…' : 'Download receipt'}</button>
                  {citizen && <button className="btn-ghost border border-white/10" onClick={onMyReports}>Track it in My reports</button>}
                </div>
              )}
            </div>
          )}
          {status.kind === 'error' && <p className="text-sm text-red-300">{status.msg}</p>}
        </div>
      </Card>
      <div className="lg:col-span-3 space-y-4">
        <MapView you={you} height={420} selected={loc} onPick={(lat, lng) => setLoc({ lat, lng, source: 'map' })} initialZoom={5}
          points={recent.map((r) => ({ id: r.id, lat: r.coords.lat, lng: r.coords.lng, radius: 6, color: '#efefef', label: `${r.category} · ${new Date(r.createdAt).toLocaleDateString()}` }))} />
        {showRecent ? <Card title={`Recent reports · ${recent.length}`}>
          {recent.length ? (
            <ul className="grid sm:grid-cols-2 gap-3">
              {recent.slice(0, 8).map((r) => (
                <li key={r.id} className="flex gap-3 rounded-lg bg-black/30 border border-white/10 p-2">
                  {r.photoMime ? <img src={`/api/reports/${r.id}/photo`} alt="" className="w-16 h-16 object-cover rounded" /> : <div className="w-16 h-16 rounded bg-white/5" />}
                  <div className="min-w-0">
                    <div className="text-sm font-medium capitalize">{r.category}</div>
                    <div className="text-[11px] text-white/50">{new Date(r.createdAt).toLocaleString()}</div>
                    <div className="text-xs text-white/65 truncate">{r.note || '—'}</div>
                  </div>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-white/55">No reports yet.</p>}
        </Card> : (
          <p className="text-xs text-white/55 px-1">Tap the map to mark the exact spot, or use your phone's location. Your name and number are never shown publicly.</p>
        )}
      </div>
    </div>
  );
}
