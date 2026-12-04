import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { CheckCircle2, ExternalLink, RadioTower, Send, Smartphone } from 'lucide-react';
import { api, type FieldStatus, type WatchEntry } from '../lib/api';
import { PRIORITY_META } from '../lib/format';

const NAME_KEY = 'canopywatch.officer.name';
const CUSTOM = '__custom__';

/**
 * Dashboard → Field phones. Shows how many ranger phones are listening, a QR
 * code to open the phone app, and a form that sends a spot to every phone
 * (POST /api/alerts/dispatch → Kafka → notifier → Redis pub/sub → phones).
 */
export function FieldDispatch() {
  const [status, setStatus] = useState<FieldStatus | null>(null);
  const [url, setUrl] = useState<string>('');
  const [qr, setQr] = useState<string | null>(null);
  const [watches, setWatches] = useState<WatchEntry[]>([]);
  const [target, setTarget] = useState('');
  const [coords, setCoords] = useState('');
  const [severity, setSeverity] = useState('high');
  const [note, setNote] = useState('');
  const [by, setBy] = useState(() => { try { return localStorage.getItem(NAME_KEY) ?? ''; } catch { return ''; } });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const load = () => api.fieldStatus().then((s) => {
      setStatus(s);
      setUrl((u) => (u && s.urls.includes(u) ? u : s.urls[0] ?? `${location.origin}/mobile-app/`));
    }).catch(() => {});
    load();
    const t = setInterval(load, 5000);
    api.watches().then((w) => { setWatches(w); setTarget((t) => t || w[0]?.aoi_id || CUSTOM); }).catch(() => setTarget(CUSTOM));
    return () => clearInterval(t);
  }, []);

  useEffect(() => {
    if (!url) return;
    QRCode.toDataURL(url, { margin: 1, width: 180 }).then(setQr).catch(() => setQr(null));
  }, [url]);

  const send = async () => {
    setBusy(true); setResult(null);
    try { localStorage.setItem(NAME_KEY, by); } catch { /* ignore */ }
    try {
      const r = await api.dispatch({
        ...(target === CUSTOM ? { coords } : { aoi_id: target }),
        severity, note: note.trim() || undefined, by: by.trim() || undefined,
      });
      setResult({
        ok: true,
        text: r.fieldClients
          ? `Sent “${r.alert.title}” — ${r.fieldClients} phone${r.fieldClients > 1 ? 's' : ''} will buzz now.`
          : `Sent “${r.alert.title}”. No phone is connected right now; it appears as soon as one opens the app.`,
      });
      setNote('');
    } catch (e) {
      const msg = (e as Error).message;
      setResult({ ok: false, text: /sign-in/i.test(msg) ? `${msg} — use “Officer sign-in” at the top right.` : msg });
    } finally { setBusy(false); }
  };

  const n = status?.fieldClients ?? 0;
  const secure = url.startsWith('https://');

  return (
    <div className="grid gap-5 md:grid-cols-[auto,1fr]">
      <div className="space-y-2 text-center md:w-[200px]">
        <div className="inline-flex items-center gap-1.5 text-xs">
          <Smartphone size={13} className={n ? 'text-emerald-400' : 'text-white/40'} />
          <span className={n ? 'text-emerald-300 font-semibold' : 'text-white/55'}>{n} phone{n === 1 ? '' : 's'} connected</span>
        </div>
        {qr ? <img src={qr} alt={`QR code for ${url}`} className="mx-auto rounded-lg bg-white p-1.5 w-[180px] h-[180px]" /> : <div className="mx-auto w-[180px] h-[180px] rounded-lg bg-white/5" />}
        {status && status.urls.length > 1 ? (
          <select className="input py-1.5 text-[11px]" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Phone app address">
            {status.urls.map((u) => <option key={u} value={u}>{u}</option>)}
          </select>
        ) : <p className="text-[11px] text-white/60 break-all">{url}</p>}
        <a href={url} target="_blank" rel="noreferrer" className="btn-ghost justify-center w-full"><ExternalLink size={12} />Open phone app here</a>
        <p className="text-[10px] text-white/40 leading-snug">
          {secure ? 'HTTPS: install, GPS and notifications work.' : 'Same Wi-Fi only. For GPS, install and notifications set PUBLIC_URL to an https:// tunnel.'}
        </p>
      </div>

      <div className="space-y-2.5">
        <label className="block text-[11px] text-white/50">Spot
          <select className="input mt-1 py-2 text-sm" value={target} onChange={(e) => setTarget(e.target.value)}>
            {watches.map((w) => <option key={w.aoi_id} value={w.aoi_id}>{w.name}{w.lastPriority ? ` · ${w.lastPriority}` : ''}</option>)}
            <option value={CUSTOM}>Custom coordinates…</option>
          </select>
        </label>
        {target === CUSTOM && (
          <input className="input py-2 text-sm" placeholder="lat, lng  e.g. 15.0942, 76.5464" value={coords} onChange={(e) => setCoords(e.target.value)} />
        )}
        <div className="flex gap-1.5" role="group" aria-label="Severity">
          {(status?.severities ?? ['critical', 'high', 'medium', 'low']).map((s) => {
            const m = PRIORITY_META[s as keyof typeof PRIORITY_META];
            return (
              <button key={s} onClick={() => setSeverity(s)}
                className="flex-1 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors"
                style={{ borderColor: severity === s ? m.color : 'rgba(255,255,255,0.1)', color: severity === s ? m.color : 'rgba(255,255,255,0.6)', background: severity === s ? `${m.color}1f` : 'transparent' }}>
                {m.label}
              </button>
            );
          })}
        </div>
        <textarea className="input py-2 text-sm min-h-[64px]" maxLength={300} value={note} onChange={(e) => setNote(e.target.value)}
          placeholder="Instruction for the ranger, e.g. “Villagers report a JCB near the eastern ridge since morning”" />
        <input className="input py-2 text-sm" placeholder="Your name (shown on the phone)" value={by} onChange={(e) => setBy(e.target.value)} maxLength={60} />
        <button className="btn-primary w-full justify-center" onClick={send} disabled={busy || (target === CUSTOM && !coords.trim())}>
          {busy ? <RadioTower size={15} className="animate-pulse" /> : <Send size={15} />} Send to field phones
        </button>
        {result && (
          <p className={`text-xs flex items-start gap-1.5 ${result.ok ? 'text-emerald-300' : 'text-red-300'}`}>
            {result.ok && <CheckCircle2 size={13} className="mt-0.5 shrink-0" />}{result.text}
          </p>
        )}
        <p className="text-[10px] text-white/35">Goes through Kafka and the notifier like a detected alert: deduplicated in Redis, sent to Telegram/SMS if configured, and pushed live to every phone.</p>
      </div>
    </div>
  );
}
