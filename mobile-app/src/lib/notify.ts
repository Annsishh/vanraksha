import type { FieldAlert } from './alerts';

// Getting a ranger's attention. Browsers only allow sound and vibration after
// the user has tapped the page, so "Start shift" calls unlock(). System
// notifications need HTTPS (a secure context) and a service worker on Android.

let audio: AudioContext | null = null;

/** Call from a tap handler. */
export function unlockAudio() {
  try {
    const Ctx = window.AudioContext ?? (window as any).webkitAudioContext;
    if (!Ctx) return;
    audio ??= new Ctx();
    void audio.resume();
  } catch { /* no audio */ }
}

/** Short alarm: three rising tones for critical/high, one for the rest. */
export function beep(severity: string) {
  if (!audio || audio.state !== 'running') return;
  const tones = severity === 'critical' || severity === 'high' ? [880, 988, 1175] : [880];
  tones.forEach((f, i) => {
    const t = audio!.currentTime + i * 0.22;
    const osc = audio!.createOscillator();
    const gain = audio!.createGain();
    osc.type = 'square';
    osc.frequency.value = f;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.25, t + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    osc.connect(gain).connect(audio!.destination);
    osc.start(t);
    osc.stop(t + 0.2);
  });
}

export function vibrate(severity: string) {
  try { navigator.vibrate?.(severity === 'critical' || severity === 'high' ? [300, 120, 300, 120, 600] : [250]); } catch { /* unsupported */ }
}

export const notificationsSupported = () =>
  typeof window !== 'undefined' && window.isSecureContext && 'Notification' in window && 'serviceWorker' in navigator;

export async function requestNotifications(): Promise<NotificationPermission | 'unsupported'> {
  if (!notificationsSupported()) return 'unsupported';
  try { return await Notification.requestPermission(); } catch { return 'denied'; }
}

/** System notification (shows over other apps / lock screen). Tapping it opens the alert. */
export async function systemNotify(a: FieldAlert) {
  if (!notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const reg = await navigator.serviceWorker.ready;
    await reg.showNotification(`${a.severity.toUpperCase()} · ${a.title}`, {
      body: a.dispatch?.note ?? a.message,
      tag: a.id,
      icon: '/mobile-app/icon-192.png',
      badge: '/mobile-app/icon-192.png',
      data: { id: a.id },
      requireInteraction: a.severity === 'critical',
    } as NotificationOptions);
  } catch { /* no service worker yet (plain HTTP) */ }
}

/** Everything at once: in-app sound + vibration, plus a system notification when the app is in the background. */
export function alertRanger(a: FieldAlert) {
  beep(a.severity);
  vibrate(a.severity);
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') void systemNotify(a);
}
