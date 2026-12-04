import { useState } from 'react';
import { Bell, Check, Compass, Download, Leaf, MapPin, Volume2, WifiOff, X } from 'lucide-react';
import { unlockAudio, requestNotifications, notificationsSupported, beep, vibrate } from '../lib/notify';
import { requestCompass } from '../lib/device';

/**
 * "Start shift": the one tap browsers require before an app may play sound,
 * vibrate, ask for notifications or (on iPhone) read the compass.
 */
export function StartScreen({ onStart }: { onStart: () => void }) {
  const [busy, setBusy] = useState(false);
  const secure = typeof window !== 'undefined' && window.isSecureContext;
  const sw = secure && 'serviceWorker' in navigator;

  const start = async () => {
    setBusy(true);
    unlockAudio();
    vibrate('low');
    setTimeout(() => beep('low'), 50);
    await requestNotifications();
    await requestCompass();
    setBusy(false);
    onStart();
  };

  const rows: { icon: typeof Bell; label: string; ok: boolean; hint?: string }[] = [
    { icon: Bell, label: 'Live alerts from the control room', ok: true },
    { icon: Volume2, label: 'Alarm sound + vibration', ok: true },
    { icon: WifiOff, label: 'Saved alerts & field checks without signal', ok: true },
    { icon: Download, label: 'Opens with no signal (install)', ok: sw, hint: 'needs the https:// link' },
    { icon: Bell, label: 'Notifications when the app is in the background', ok: notificationsSupported(), hint: 'needs the https:// link' },
    { icon: MapPin, label: 'GPS distance to the spot', ok: secure, hint: 'needs the https:// link' },
    { icon: Compass, label: 'Compass arrow', ok: secure, hint: 'needs the https:// link' },
  ];

  return (
    <div className="min-h-dvh max-w-xl mx-auto px-5 py-10 flex flex-col">
      <div className="flex-1">
        <div className="h-14 w-14 rounded-2xl bg-[#0d2418] ring-1 ring-emerald-400/25 grid place-items-center"><Leaf size={28} className="text-emerald-400" /></div>
        <h1 className="text-3xl font-bold tracking-tight mt-5">VanRakshak Field</h1>
        <p className="text-white/60 mt-2 text-[15px] leading-relaxed">
          Forest-loss alerts from satellite scans and the control room, straight to your phone. Navigate to the spot and record what you find, even without signal.
        </p>

        <ul className="mt-7 space-y-2.5">
          {rows.map((r) => (
            <li key={r.label} className="flex items-center gap-3 text-sm">
              <r.icon size={16} className="text-white/40 shrink-0" />
              <span className={`flex-1 ${r.ok ? 'text-white/85' : 'text-white/40'}`}>{r.label}</span>
              {r.ok ? <Check size={16} className="text-emerald-400" /> : <span className="text-[11px] text-amber-300/80 flex items-center gap-1"><X size={12} />{r.hint}</span>}
            </li>
          ))}
        </ul>
        {!secure && (
          <p className="mt-5 text-xs text-white/45 leading-relaxed">
            You opened the app over plain HTTP. Live alerts work. For GPS, background notifications and installing to the home screen, open the <b>https://</b> link from Dashboard → Field phones.
          </p>
        )}
      </div>

      <button className="btn-primary w-full py-4 text-base mt-8" onClick={start} disabled={busy}>
        {busy ? 'Starting…' : 'Start shift'}
      </button>
      <p className="text-[11px] text-white/35 text-center mt-3">Keep this app open during your shift. Add it to your home screen from the browser menu.</p>
    </div>
  );
}
