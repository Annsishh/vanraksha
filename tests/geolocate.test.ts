import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { locate, locationErrorMessage, fmtAccuracy, boundsAround } from '../src/lib/geolocate';

/** Fake Geolocation: the test pushes fixes/errors into the active watch. */
function fakeGeo() {
  let success: PositionCallback | null = null;
  let failure: PositionErrorCallback | null = null;
  const geo = {
    watchPosition: vi.fn((s: PositionCallback, f?: PositionErrorCallback | null, _o?: PositionOptions) => { success = s; failure = f ?? null; return 7; }),
    clearWatch: vi.fn(),
  };
  const fix = (accuracy: number, lat = 15.05, lng = 76.62) =>
    success!({ coords: { latitude: lat, longitude: lng, accuracy } as GeolocationCoordinates, timestamp: Date.now() } as GeolocationPosition);
  const fail = (code: number) => failure!({ code, message: 'x' } as GeolocationPositionError);
  return { geo, fix, fail };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('locate', () => {
  it('asks for high accuracy with no cached position', async () => {
    const g = fakeGeo();
    const p = locate({}, { geolocation: g.geo, isSecureContext: true });
    g.fix(5);
    await p;
    expect(g.geo.watchPosition.mock.calls[0][2]).toMatchObject({ enableHighAccuracy: true, maximumAge: 0 });
  });

  it('keeps refining past a coarse network fix and stops at the target accuracy', async () => {
    const g = fakeGeo();
    const progress: number[] = [];
    const p = locate({ targetAccuracyM: 20, onProgress: (f) => progress.push(f.accuracyM) }, { geolocation: g.geo, isSecureContext: true });
    g.fix(1500);          // Wi-Fi estimate
    g.fix(80);            // GPS warming up
    g.fix(120);           // a worse fix is ignored
    g.fix(12, 15.0583, 76.6271);
    const fix = await p;
    expect(fix).toMatchObject({ lat: 15.0583, lng: 76.6271, accuracyM: 12 });
    expect(progress).toEqual([1500, 80, 12]);
    expect(g.geo.clearWatch).toHaveBeenCalledWith(7);
  });

  it('returns the best fix so far when time runs out', async () => {
    const g = fakeGeo();
    const p = locate({ targetAccuracyM: 10, maxWaitMs: 5000 }, { geolocation: g.geo, isSecureContext: true });
    g.fix(300);
    g.fix(45);
    vi.advanceTimersByTime(5000);
    expect((await p).accuracyM).toBe(45);
    expect(g.geo.clearWatch).toHaveBeenCalled();
  });

  it('keeps an existing fix when GPS later drops out, but fails on permission denial', async () => {
    const g = fakeGeo();
    const p = locate({ maxWaitMs: 5000 }, { geolocation: g.geo, isSecureContext: true });
    g.fix(60);
    g.fail(2);            // position unavailable — ignored, we already have a fix
    vi.advanceTimersByTime(5000);
    expect((await p).accuracyM).toBe(60);

    const g2 = fakeGeo();
    const denied = locate({}, { geolocation: g2.geo, isSecureContext: true });
    g2.fail(1);
    await expect(denied).rejects.toThrow(/permission was denied/);
  });

  it('times out with a helpful message when no fix ever arrives', async () => {
    const g = fakeGeo();
    const p = locate({ maxWaitMs: 3000 }, { geolocation: g.geo, isSecureContext: true });
    vi.advanceTimersByTime(3000);
    await expect(p).rejects.toThrow(/Timed out/);
  });

  it('explains that location needs HTTPS, and handles browsers without it', async () => {
    await expect(locate({}, { geolocation: fakeGeo().geo, isSecureContext: false })).rejects.toThrow(/HTTPS/);
    await expect(locate({}, { geolocation: null, isSecureContext: true })).rejects.toThrow(/does not support/);
  });
});

describe('helpers', () => {
  it('formats accuracy and builds bounds around a point', () => {
    expect(fmtAccuracy(12.4)).toBe('±12 m');
    expect(fmtAccuracy(2400)).toBe('±2.4 km');
    expect(locationErrorMessage(3)).toMatch(/open sky/);
    const [[s, w], [n, e]] = boundsAround(15, 76, 2);
    expect((n - s) * 111).toBeCloseTo(2, 5);
    expect(w).toBeLessThan(76);
    expect(e).toBeGreaterThan(76);
  });
});
