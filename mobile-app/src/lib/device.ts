import { useEffect, useState } from 'react';
import { headingFromOrientation } from './geo';

// GPS and compass. GPS works with no mobile signal (it listens to
// satellites); the first fix is just slower without data. Both need a secure
// context (HTTPS or localhost) — over plain LAN HTTP the browser refuses.

export interface Fix { lat: number; lng: number; accuracy: number; at: number }

export function useGeolocation(enabled: boolean) {
  const [fix, setFix] = useState<Fix | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!enabled) return;
    if (!window.isSecureContext) { setError('GPS needs HTTPS — open the app through the https:// link'); return; }
    if (!('geolocation' in navigator)) { setError('This browser has no GPS access'); return; }
    const id = navigator.geolocation.watchPosition(
      (p) => { setFix({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy, at: p.timestamp }); setError(null); },
      (e) => setError(e.code === e.PERMISSION_DENIED ? 'Location permission denied' : 'Waiting for GPS fix…'),
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 60000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [enabled]);

  return { fix, error };
}

/** iOS asks for compass permission, and only from a tap. Call this from a button. */
export async function requestCompass(): Promise<boolean> {
  const D = (window as any).DeviceOrientationEvent;
  if (D && typeof D.requestPermission === 'function') {
    try { return (await D.requestPermission()) === 'granted'; } catch { return false; }
  }
  return true;
}

/** Phone heading in degrees from north, or null when the device has no compass. */
export function useHeading(enabled: boolean) {
  const [heading, setHeading] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;
    const on = (e: DeviceOrientationEvent) => {
      const h = headingFromOrientation(e as any);
      if (h != null) setHeading(h);
    };
    // Android Chrome: absolute event gives true north; iOS: webkitCompassHeading on the normal event
    const type = 'ondeviceorientationabsolute' in window ? 'deviceorientationabsolute' : 'deviceorientation';
    window.addEventListener(type, on as EventListener);
    return () => window.removeEventListener(type, on as EventListener);
  }, [enabled]);
  return heading;
}
