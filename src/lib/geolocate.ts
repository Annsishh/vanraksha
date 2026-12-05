// Accurate device location.
//
// getCurrentPosition() returns the FIRST fix, which on phones and laptops is
// often a coarse Wi-Fi/cell estimate (±100 m–2 km). GPS then sharpens over a
// few seconds. So we watch positions, keep the most accurate one, and stop as
// soon as it is good enough (or the time runs out).

export interface Fix { lat: number; lng: number; accuracyM: number; at: number; }

export interface LocateOptions {
  /** Stop as soon as a fix is at least this accurate (metres). */
  targetAccuracyM?: number;
  /** Give up waiting for a better fix after this long and return the best so far. */
  maxWaitMs?: number;
  /** Called with every improved fix (to show progress). */
  onProgress?: (fix: Fix) => void;
}

export const DEFAULT_TARGET_M = 20;
export const DEFAULT_MAX_WAIT_MS = 15000;

type Geo = Pick<Geolocation, 'watchPosition' | 'clearWatch'>;

/** Readable message for a GeolocationPositionError code. */
export function locationErrorMessage(code: number | undefined): string {
  if (code === 1) return 'Location permission was denied. Allow location for this site in your browser settings, then try again.';
  if (code === 2) return 'Your device could not determine its location. Turn on location services / GPS and try again.';
  if (code === 3) return 'Timed out waiting for a location. Move to open sky or near a window and try again.';
  return 'Could not get your location.';
}

export function locate(
  opts: LocateOptions = {},
  env: { geolocation?: Geo | null; isSecureContext?: boolean } = {
    geolocation: typeof navigator !== 'undefined' ? navigator.geolocation : null,
    isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
  }
): Promise<Fix> {
  const target = opts.targetAccuracyM ?? DEFAULT_TARGET_M;
  const maxWait = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;

  return new Promise((resolve, reject) => {
    if (env.isSecureContext === false) {
      reject(new Error('Browsers only share location over HTTPS (or on localhost). Open the app via https:// to use this.'));
      return;
    }
    const geo = env.geolocation;
    if (!geo) { reject(new Error('This browser does not support location.')); return; }

    let best: Fix | null = null;
    let done = false;
    let id: number | null = null;
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (id != null) geo.clearWatch(id);
      fn();
    };
    const timer = setTimeout(() => finish(() => (best ? resolve(best) : reject(new Error(locationErrorMessage(3))))), maxWait);

    id = geo.watchPosition(
      (p) => {
        const fix: Fix = { lat: p.coords.latitude, lng: p.coords.longitude, accuracyM: p.coords.accuracy, at: p.timestamp };
        if (!best || fix.accuracyM < best.accuracyM) {
          best = fix;
          opts.onProgress?.(fix);
        }
        if (fix.accuracyM <= target) finish(() => resolve(best!));
      },
      (err) => {
        // Keep a fix we already have; a later error (e.g. GPS lost) shouldn't discard it
        if (err.code === 1 || !best) finish(() => reject(new Error(locationErrorMessage(err.code))));
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: maxWait }
    );
  });
}

export const fmtAccuracy = (m: number) => (m >= 1000 ? `±${(m / 1000).toFixed(1)} km` : `±${Math.round(m)} m`);

/** Bounds of a square `km` wide around a point, for map fitting. */
export function boundsAround(lat: number, lng: number, km = 2): [[number, number], [number, number]] {
  const dLat = km / 2 / 111, dLng = km / 2 / (111.32 * Math.cos((lat * Math.PI) / 180));
  return [[lat - dLat, lng - dLng], [lat + dLat, lng + dLng]];
}
