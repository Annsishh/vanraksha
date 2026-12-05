import { useEffect, useState } from 'react';
import { PhoneCall, Send } from 'lucide-react';
import { api, type AlertLanguages, type Delivery } from '../lib/api';

const CHANNEL_LABEL: Record<string, string> = { telegram: 'Telegram', whatsapp: 'WhatsApp', sms: 'SMS', voice: 'Voice call' };

/**
 * Sends a sample alert (labelled TEST) to every configured channel, optionally
 * in a chosen language. Lets you hear the Kannada/Hindi voice call on stage.
 */
export function TestAlert() {
  const [langs, setLangs] = useState<AlertLanguages | null>(null);
  const [lang, setLang] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ deliveries?: Delivery[]; error?: string } | null>(null);

  useEffect(() => { api.alertLanguages().then(setLangs).catch(() => setLangs(null)); }, []);

  const name = (code: string) => langs?.available.find((l) => l.code === code)?.name ?? code;
  const channels = Object.entries(langs?.channels ?? {});

  const send = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.testAlert(lang || undefined);
      setResult({ deliveries: r.deliveries });
    } catch (err) {
      setResult({ error: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 pt-4 border-t border-white/10 space-y-2">
      <div className="flex items-center gap-2 flex-wrap">
        <select
          value={lang}
          onChange={(e) => setLang(e.target.value)}
          aria-label="Alert language"
          className="bg-black/40 border border-white/15 rounded-lg px-2 py-1.5 text-xs"
        >
          <option value="">Each channel's own language</option>
          {(langs?.available ?? []).map((l) => <option key={l.code} value={l.code}>{l.name}</option>)}
        </select>
        <button
          onClick={send}
          disabled={busy || !channels.length}
          className="flex items-center gap-1.5 rounded-lg bg-emerald-500 text-black px-3 py-1.5 text-xs font-semibold disabled:opacity-40"
        >
          {busy ? <PhoneCall size={13} className="animate-pulse" /> : <Send size={13} />}
          Send test alert
        </button>
      </div>
      <p className="text-[11px] text-white/45">
        {channels.length
          ? <>Channels: {channels.map(([c, l]) => `${CHANNEL_LABEL[c] ?? c} (${name(l)})`).join(' · ')}</>
          : 'No alert channel configured. Add Telegram or Twilio keys to .env (see .env.example).'}
      </p>
      {result?.error && <p className="text-xs text-red-400">{result.error}</p>}
      {result?.deliveries && (
        <ul className="text-xs space-y-0.5">
          {result.deliveries.map((d) => (
            <li key={d.channel} className={d.ok ? 'text-emerald-300' : 'text-red-400'}>
              {CHANNEL_LABEL[d.channel] ?? d.channel}: {d.ok ? (d.detail ?? 'sent') : d.detail ?? 'failed'}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
