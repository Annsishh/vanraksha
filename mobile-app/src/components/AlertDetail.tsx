import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowUp, Camera, CheckCircle2, Copy, ExternalLink, HelpCircle, Map as MapIcon, MapPin, Plane, QrCode, RadioTower, Send, XCircle } from 'lucide-react';
import { ago, SEVERITY_COLOR, TYPE_LABEL, type FieldAlert } from '../lib/alerts';
import { bearingDeg, compassPoint, distanceM, formatCoords, formatDistance, mapsLinks, relativeBearing } from '../lib/geo';
import type { FieldState } from '../lib/useField';
import type { Fix } from '../lib/device';
import { requestCompass } from '../lib/device';
import type { AlertImages } from '../lib/api';
import type { Verdict } from '../lib/outbox';
import type { Envelope } from '../lib/transfer';
import { alertEnvelope, checkEnvelope, deviceLabel, NAME_KEY } from '../lib/relay';
import { QrPass, type QrExtra } from './QrPass';
import { QR_TRANSFER } from '../lib/features';
import { CHECK_PHOTO_CHARS, shrinkToJpeg, THUMB_CHARS, THUMB_PX } from '../lib/image';

type Passing = { env: Envelope; title: string; subtitle?: string; extra?: QrExtra };

interface Props {
  alert: FieldAlert; field: FieldState; fix: Fix | null; gpsError: string | null; heading: number | null;
  onBack: () => void; needSignIn: boolean; onSignIn: () => void;
}

export function AlertDetail({ alert: a, field, fix, gpsError, heading, onBack, needSignIn, onSignIn }: Props) {
  const color = SEVERITY_COLOR[a.severity] ?? '#9c9c9c';
  /** Airplane-mode transfer: the packet being shown as an animated QR code. */
  const [passing, setPassing] = useState<Passing | null>(null);
  /**
   * The alert as a packet: the text alone first (a few frames, under a second a loop);
   * small before/after thumbnails on request (about 40 frames).
   */
  const passAlert = () => setPassing({
    env: alertEnvelope(a, deviceLabel()), title: 'Pass on this alert', subtitle: a.title,
    extra: {
      label: 'Add the satellite pictures (slower)',
      make: async () => {
        const imgs = await Promise.race([field.getImages(a.id), new Promise<null>((r) => setTimeout(() => r(null), 2500))]);
        if (!imgs?.before && !imgs?.after) return 'This phone has no satellite pictures for this alert.';
        const shrink = (s?: string | null) => (s ? shrinkToJpeg(s, THUMB_PX, THUMB_CHARS).catch(() => null) : Promise.resolve(null));
        const [before, after] = await Promise.all([shrink(imgs.before), shrink(imgs.after)]);
        if (!before && !after) return 'Could not make the pictures small enough.';
        return { envelope: alertEnvelope(a, deviceLabel(), new Date(), { before, after }), subtitle: `${a.title} · with satellite pictures` };
      },
    },
  });
  return (
    <div className="space-y-4 pb-6">
      <button onClick={onBack} className="flex items-center gap-1.5 text-sm text-white/60 -ml-1 py-1"><ArrowLeft size={16} />All alerts</button>

      <section className="space-y-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="rounded-full px-2 py-0.5 font-bold text-black" style={{ background: color }}>{a.severity.toUpperCase()}</span>
          <span className="text-white/55 flex items-center gap-1">{a.type === 'field_check' && <RadioTower size={12} />}{TYPE_LABEL[a.type] ?? a.type}</span>
          <span className="text-white/35 ml-auto">{ago(a.createdAt)}</span>
        </div>
        <h1 className="text-xl font-bold leading-snug">{a.title}</h1>
        {a.dispatch?.note
          ? <blockquote className="rounded-xl border-l-4 bg-white/[0.04] px-3 py-2.5 text-[15px]" style={{ borderColor: color }}>
              “{a.dispatch.note}”{a.dispatch.by && <span className="block text-xs text-white/45 mt-1">— {a.dispatch.by}, control room</span>}
            </blockquote>
          : <p className="text-sm text-white/70 leading-relaxed">{a.message}</p>}
        {QR_TRANSFER && (
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button className="btn-outline py-1.5 px-3 text-xs" onClick={passAlert}>
              <QrCode size={14} />Pass on (QR) — no signal needed
            </button>
            {field.via.has(a.id) && <span className="chip"><Plane size={11} />via airplane transfer</span>}
          </div>
        )}
      </section>

      <Navigator alert={a} fix={fix} gpsError={gpsError} heading={heading} />
      <SatelliteImages alert={a} field={field} />
      <FieldCheck alert={a} field={field} fix={fix} needSignIn={needSignIn} onSignIn={onSignIn} onPass={setPassing} />
      {QR_TRANSFER && passing && <QrPass envelope={passing.env} title={passing.title} subtitle={passing.subtitle} extra={passing.extra} onClose={() => setPassing(null)} />}
    </div>
  );
}

// ── Navigation ────────────────────────────────────────────────────────────
function Navigator({ alert: a, fix, gpsError, heading }: { alert: FieldAlert; fix: Fix | null; gpsError: string | null; heading: number | null }) {
  const [copied, setCopied] = useState(false);
  const links = mapsLinks(a.coords, a.name);
  const dist = fix ? distanceM(fix, a.coords) : null;
  const bearing = fix ? bearingDeg(fix, a.coords) : null;
  const arrived = dist != null && dist <= Math.max(30, fix!.accuracy);
  // With a compass the arrow points where to walk; without, it shows the bearing on a north-up dial
  const arrow = bearing == null ? 0 : heading != null ? relativeBearing(bearing, heading) : bearing;
  const iosCompass = typeof (window as any).DeviceOrientationEvent?.requestPermission === 'function';

  const copy = async () => {
    try { await navigator.clipboard.writeText(`${a.coords.lat.toFixed(6)}, ${a.coords.lng.toFixed(6)}`); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* blocked */ }
  };

  return (
    <section className="card p-4">
      <div className="flex items-center gap-4">
        <div className="relative h-24 w-24 shrink-0 rounded-full border border-white/10 bg-black/40 grid place-items-center">
          {heading == null && <span className="absolute top-1 text-[10px] font-bold text-white/50">N</span>}
          {bearing != null
            ? <ArrowUp size={44} strokeWidth={2.5} className={arrived ? 'text-emerald-400' : 'text-white'}
                style={{ transform: `rotate(${arrow}deg)`, transition: 'transform 0.3s ease-out' }} />
            : <MapPin size={30} className="text-white/30" />}
        </div>
        <div className="flex-1 min-w-0">
          {dist != null ? (
            <>
              <p className={`text-3xl font-bold tabular-nums ${arrived ? 'text-emerald-400' : ''}`}>{arrived ? 'You are here' : formatDistance(dist)}</p>
              <p className="text-xs text-white/55 mt-0.5">
                {compassPoint(bearing!)} · {Math.round(bearing!)}° · GPS ±{Math.round(fix!.accuracy)} m
                {heading == null && ' · no compass, arrow is north-up'}
              </p>
            </>
          ) : (
            <p className="text-sm text-white/55">{gpsError ?? 'Getting your GPS position…'}</p>
          )}
          <button onClick={copy} className="mt-1.5 text-xs text-white/60 flex items-center gap-1"><Copy size={11} />{copied ? 'Copied' : formatCoords(a.coords)}</button>
        </div>
      </div>
      {iosCompass && heading == null && fix && (
        <button className="btn-outline w-full mt-3 py-2" onClick={() => void requestCompass()}>Enable compass arrow</button>
      )}
      <div className="grid grid-cols-2 gap-2 mt-3">
        <a className="btn-primary" href={links.google} target="_blank" rel="noreferrer"><MapIcon size={16} />Google Maps</a>
        <a className="btn-outline" href={links.geo}><ExternalLink size={16} />Other map app</a>
      </div>
      <p className="text-[11px] text-white/35 mt-2">“Other map app” opens Organic Maps or OsmAnd, which work offline in the forest.</p>
    </section>
  );
}

// ── Satellite images (saved for offline) ──────────────────────────────────
function SatelliteImages({ alert: a, field }: { alert: FieldAlert; field: FieldState }) {
  const [images, setImages] = useState<AlertImages | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    setImages(undefined);
    field.getImages(a.id).then((i) => { if (live) setImages(i); });
    return () => { live = false; };
  }, [a.id, field.online]);

  if (images === undefined) return <section className="card p-4 text-sm text-white/45">Loading satellite images…</section>;
  if (!images || (!images.before && !images.after)) {
    return (
      <section className="card p-4 text-sm text-white/50">
        {images === null ? 'Satellite pictures load when online.' : 'No satellite scan for this spot yet.'}
      </section>
    );
  }
  return (
    <section className="card p-3 space-y-2">
      <p className="text-xs text-white/50 px-1">Sentinel-2 satellite view of the 1.3 km tile, saved for offline use</p>
      <div className="grid grid-cols-2 gap-2">
        {([['before', images.beforeLabel ?? 'Before'], ['after', images.afterLabel ?? 'Now']] as const).map(([k, label]) => (
          <figure key={k} className="space-y-1">
            {images[k]
              ? <img src={`data:image/jpeg;base64,${images[k]}`} alt={`${label} satellite image`} className="aspect-square w-full rounded-lg object-cover" />
              : <div className="aspect-square w-full rounded-lg bg-white/5 grid place-items-center text-xs text-white/35">No image</div>}
            <figcaption className="text-[11px] text-white/55 text-center">{label}</figcaption>
          </figure>
        ))}
      </div>
    </section>
  );
}

// ── Field check (offline outbox) ──────────────────────────────────────────
const VERDICTS: { v: Verdict; label: string; color: string; icon: typeof CheckCircle2 }[] = [
  { v: 'confirmed', label: 'Clearing is real', color: '#0aac23', icon: CheckCircle2 },
  { v: 'false_alarm', label: 'False alarm', color: '#f18a59', icon: XCircle },
  { v: 'unsure', label: 'Could not tell', color: '#9c9c9c', icon: HelpCircle },
];
function FieldCheck({ alert: a, field, fix, needSignIn, onSignIn, onPass }: {
  alert: FieldAlert; field: FieldState; fix: Fix | null; needSignIn: boolean; onSignIn: () => void; onPass: (p: Passing) => void;
}) {
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [note, setNote] = useState('');
  const [name, setName] = useState(() => { try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; } });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [editing, setEditing] = useState(false);
  /** One small photo from the spot (base64 JPEG), shrunk on the phone so it also fits a QR pass. */
  const [photo, setPhoto] = useState<string | null>(null);
  const [photoMsg, setPhotoMsg] = useState<string | null>(null);
  const waiting = field.pending.find((p) => p.alertId === a.id);
  /** Checks other phones passed to this one by QR, not uploaded yet. */
  const relayed = field.relays.filter((r) => r.envelope.payload.alertId === a.id);
  /** ...and the ones the control room refused. */
  const refused = field.relayFailed.filter((r) => r.envelope.payload.alertId === a.id);
  const v = a.verification;

  if (v && !editing && !waiting) {
    const m = VERDICTS.find((x) => x.v === v.verdict)!;
    return (
      <section className="card p-4 space-y-1.5">
        <p className="text-sm font-semibold flex items-center gap-2" style={{ color: m.color }}><m.icon size={16} />{m.label}</p>
        <p className="text-xs text-white/50">
          Checked {ago(v.at)}{v.by ? ` by ${v.by}` : ''}{v.distanceM != null ? ` · ${formatDistance(v.distanceM)} from the spot` : ''}
        </p>
        {v.note && <p className="text-sm text-white/75">“{v.note}”</p>}
        {v.photo && <img src={`data:image/jpeg;base64,${v.photo}`} alt="Photo from the spot" className="mt-1 w-40 rounded-lg" />}
        {v.relay && <p className="text-xs text-white/50 flex items-center gap-1"><Plane size={11} />Relayed by QR from {v.relay.from} · {v.relay.hops} hop{v.relay.hops === 1 ? '' : 's'} · arrived intact{v.relay.device ? ' · signed ✓' : ' · unsigned'}</p>}
        <button className="text-xs text-white/50 underline" onClick={() => setEditing(true)}>Update this check</button>
      </section>
    );
  }

  const submit = async () => {
    if (!verdict) return;
    setBusy(true); setResult(null);
    try { localStorage.setItem(NAME_KEY, name); } catch { /* ignore */ }
    try {
      const r = await field.submitCheck({
        alertId: a.id, verdict, note: note.trim() || undefined, by: name.trim() || undefined,
        ...(fix ? { location: { lat: fix.lat, lng: fix.lng }, accuracyM: fix.accuracy } : {}),
        ...(photo ? { photo } : {}),
      });
      const mine = r?.remaining.find((c) => c.alertId === a.id);
      if (r?.dropped.some((c) => c.alertId === a.id)) setResult({ ok: false, text: `Server rejected it: ${r.dropped.find((c) => c.alertId === a.id)!.lastError}` });
      else if (mine) setResult({ ok: true, text: mine.lastError?.includes('sign-in') ? 'Saved on this phone. Sign in to send it.' : 'Saved on this phone. It will be sent automatically when you have signal.' });
      else { setResult({ ok: true, text: 'Sent to the control room ✓' }); setEditing(false); }
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally { setBusy(false); }
  };

  const spotDist = fix ? distanceM(fix, a.coords) : null;

  return (
    <section className="card p-4 space-y-3">
      <h2 className="text-sm font-semibold">Field check</h2>
      {waiting && (
        <div className="rounded-lg bg-amber-400/10 border border-amber-400/20 px-3 py-2 text-xs text-amber-200 space-y-2">
          <p>A check is saved on this phone and waiting for signal{waiting.lastError ? ` (${waiting.lastError})` : ''}. Submitting again replaces it.</p>
          {QR_TRANSFER && (
            <button className="btn-outline w-full py-1.5 text-xs text-white"
              onClick={async () => onPass({ env: await field.signPacket(checkEnvelope(waiting, deviceLabel())), title: 'Pass this check on', subtitle: 'The phone that reaches signal first uploads it' })}>
              <QrCode size={14} />Pass this check on (QR) to a phone that may get signal sooner
            </button>
          )}
        </div>
      )}
      {QR_TRANSFER && refused.map((r) => (
        <p key={`x-${r.envelope.id}`} className="rounded-lg bg-red-500/10 border border-red-400/30 px-3 py-2 text-xs text-red-100 flex gap-1.5">
          <XCircle size={12} className="shrink-0 mt-0.5" />
          <span>Rejected ✗ — the check from {r.envelope.payload.by ?? r.envelope.from} received by QR was refused: {r.lastError}</span>
        </p>
      ))}
      {QR_TRANSFER && relayed.map((r) => (
        <p key={r.envelope.id} className="rounded-lg bg-sky-400/10 border border-sky-400/20 px-3 py-2 text-xs text-sky-100 flex gap-1.5">
          <Plane size={12} className="shrink-0 mt-0.5" />
          <span>Check from {r.envelope.payload.by ?? r.envelope.from} ({r.envelope.payload.verdict.replace('_', ' ')}) received by QR — uploads as soon as this phone has signal{r.lastError ? ` (${r.lastError})` : ''}.</span>
        </p>
      ))}
      <div className="grid gap-2">
        {VERDICTS.map((x) => (
          <button key={x.v} onClick={() => setVerdict(x.v)}
            className="flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left text-[15px] font-medium transition-colors"
            style={{ borderColor: verdict === x.v ? x.color : 'rgba(255,255,255,0.1)', background: verdict === x.v ? `${x.color}22` : 'transparent' }}>
            <x.icon size={20} style={{ color: x.color }} />{x.label}
          </button>
        ))}
      </div>
      <textarea className="field min-h-20" placeholder="What did you see? (trees cut, machines, people, tracks…)" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} />
      <input className="field" placeholder="Your name" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
      <div className="space-y-2">
        <label className="btn-outline w-full py-2 text-sm cursor-pointer">
          <Camera size={16} />{photo ? 'Retake the photo' : 'Add a photo of the spot (optional)'}
          <input type="file" accept="image/*" capture="environment" className="hidden" onChange={async (e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (!f) return;
            setPhotoMsg('Making the photo small…');
            try {
              const b64 = await shrinkToJpeg(f, 320, CHECK_PHOTO_CHARS);
              if (b64) { setPhoto(b64); setPhotoMsg(null); } else setPhotoMsg('Could not make this photo small enough. Try another.');
            } catch (err) { setPhotoMsg((err as Error).message); }
          }} />
        </label>
        {photo && (
          <div className="flex items-center gap-3">
            <img src={`data:image/jpeg;base64,${photo}`} alt="Your photo of the spot" className="h-16 w-16 rounded-lg object-cover" />
            <p className="text-xs text-white/50 flex-1">{Math.round((photo.length * 3) / 4 / 1024)} KB. Sent with the check, and by QR too.</p>
            <button className="text-xs text-white/50 underline" onClick={() => setPhoto(null)}>Remove</button>
          </div>
        )}
        {photoMsg && <p className="text-xs text-white/50">{photoMsg}</p>}
      </div>
      <p className="text-xs text-white/50 flex items-center gap-1.5">
        <MapPin size={12} />
        {fix ? `Your GPS position is attached (±${Math.round(fix.accuracy)} m, ${formatDistance(spotDist!)} from the spot)` : 'No GPS fix — the check is sent without your position'}
      </p>
      {needSignIn && <button className="text-xs text-emerald-300 underline" onClick={onSignIn}>Officer sign-in needed to send checks</button>}
      <button className="btn-primary w-full" disabled={!verdict || busy} onClick={submit}><Send size={16} />{busy ? 'Saving…' : 'Submit check'}</button>
      {result && <p className={`text-sm ${result.ok ? 'text-emerald-300' : 'text-red-300'}`}>{result.text}</p>}
    </section>
  );
}
