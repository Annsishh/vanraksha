import { describe, it, expect, vi } from 'vitest';
import { PNG } from 'pngjs';
import { analyzeLandChange, analyzeLandChangeDetailed, sceneShifted, CHANGE_CLASSES, type PixelBands } from '../backend/analysis/land_change';
import { findRecentClearPair, STAC_SEARCH_URL, type BandStack, type HttpClient } from '../backend/data_fetcher/sentinel_fetcher';
import { parseNpy, pickRadarScenes, fetchBackscatter, fetchRadarStack, type S1Scene, type RadarStack } from '../backend/data_fetcher/sentinel1_fetcher';
import { analyzeRadarChange, boxcar } from '../backend/analysis/radar_change';

const FOREST: PixelBands = { b02: 0.02, b03: 0.04, b04: 0.03, b08: 0.30, b11: 0.15, b12: 0.07 };
const CLEARED: PixelBands = { b02: 0.04, b03: 0.07, b04: 0.09, b08: 0.20, b11: 0.20, b12: 0.13 };
const HAZY_FOREST: PixelBands = { b02: 0.10, b03: 0.11, b04: 0.11, b08: 0.25, b11: 0.17, b12: 0.10 };

/** size×size stack, `at(x, y)` decides each pixel. */
function grid(size: number, at: (x: number, y: number) => PixelBands): BandStack {
  const n = size * size;
  const s: BandStack = { width: size, height: size, b02: new Float32Array(n), b03: new Float32Array(n), b04: new Float32Array(n),
    b08: new Float32Array(n), b11: new Float32Array(n), b12: new Float32Array(n), valid: new Uint8Array(n).fill(1) };
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const p = at(x, y), i = y * size + x;
    s.b02[i] = p.b02; s.b03[i] = p.b03; s.b04[i] = p.b04; s.b08[i] = p.b08; s.b11[i] = p.b11; s.b12[i] = p.b12;
  }
  return s;
}

const EXTENT = { width: 0.32, height: 0.32 }; // 32 px of 10 m

describe('pass-to-pass change (a clearing made in two days)', () => {
  const before = grid(32, () => FOREST);
  // 6×6 px clearing (0.36 ha) plus one stray changed pixel elsewhere
  const after = grid(32, (x, y) => ((x >= 10 && x < 16 && y >= 10 && y < 16) || (x === 28 && y === 3) ? CLEARED : FOREST));

  it('finds the 0.36 ha patch and drops isolated speckle with minNeighbours', () => {
    const raw = analyzeLandChange(before, after, EXTENT);
    expect(raw.classes.vegetation_loss.pixels).toBe(37);
    const filtered = analyzeLandChange(before, after, EXTENT, { before: 'a', after: 'b' }, { minNeighbours: 2 });
    expect(filtered.classes.vegetation_loss.pixels).toBe(36);
    expect(filtered.classes.vegetation_loss.area_sqkm * 100).toBeCloseTo(0.36, 5); // hectares
  });

  it('returns per-pixel labels for the legal overlay', () => {
    const d = analyzeLandChangeDetailed(before, after, EXTENT, undefined, { minNeighbours: 2 });
    expect(d.labels[12 * 32 + 12]).toBe(CHANGE_CLASSES.indexOf('vegetation_loss') + 1);
    expect(d.labels[3 * 32 + 28]).toBe(0);
    expect(d.result.ndviShift).toBeCloseTo(0, 5); // most forest unchanged
    expect(sceneShifted(d.result)).toBe(false);
  });

  it('flags a tile-wide haze shift so it is not mistaken for clearing', () => {
    const hazy = analyzeLandChange(before, grid(32, () => HAZY_FOREST), EXTENT);
    expect(hazy.ndviShift!).toBeLessThan(-0.1);
    expect(sceneShifted(hazy)).toBe(true);
  });
});

// ── findRecentClearPair ──────────────────────────────────────────────────────

function sclPng(cls: number): Buffer {
  const png = new PNG({ width: 4, height: 4 });
  for (let i = 0; i < 16; i++) { png.data[i * 4] = cls; png.data[i * 4 + 1] = cls; png.data[i * 4 + 2] = cls; png.data[i * 4 + 3] = 255; }
  return PNG.sync.write(png);
}

function fakeS2(scenes: { id: string; date: string; scl: number }[]): HttpClient & { get: any; post: any } {
  return {
    post: vi.fn(async (url: string, body: any) => {
      expect(url).toBe(STAC_SEARCH_URL);
      expect(body.sortby[0]).toEqual({ field: 'datetime', direction: 'desc' });
      return { data: { features: scenes.map((s) => ({ id: s.id, properties: { datetime: `${s.date}T05:20:00Z`, 'eo:cloud_cover': 10 } })) } };
    }),
    get: vi.fn(async (url: string) => {
      const s = scenes.find((x) => url.includes(encodeURIComponent(x.id)))!;
      return url.includes('assets=SCL') ? { data: sclPng(s.scl) } : { data: Buffer.from([0xff, 0xd8]), headers: { 'content-type': 'image/jpeg' } };
    }),
  };
}

describe('findRecentClearPair', () => {
  const coords = { lat: 15.05, lng: 76.62 };
  const now = new Date('2026-12-04T00:00:00Z');

  it('returns the newest two clear passes, skipping cloudy ones and same-day duplicates', async () => {
    const http = fakeS2([
      { id: 'cloudy', date: '2026-12-03', scl: 9 },
      { id: 'newest', date: '2026-12-01', scl: 4 },
      { id: 'dup', date: '2026-12-01', scl: 4 },       // same overpass, other tile
      { id: 'older', date: '2026-11-21', scl: 4 },
      { id: 'oldest', date: '2026-11-11', scl: 4 },
    ]);
    const pair = await findRecentClearPair(coords, { now }, http);
    expect(pair!.latest.sceneId).toBe('newest');
    expect(pair!.previous.sceneId).toBe('older');
    expect(pair!.gapDays).toBe(10);
    expect(pair!.latest.label).toBe('LATEST');
    expect(pair!.previous.imageBase64).toBeTruthy();
  });

  it('returns null when fewer than two clear passes exist (monsoon)', async () => {
    const http = fakeS2([{ id: 'S2_CLEAR', date: '2026-12-01', scl: 4 }, { id: 'S2_CLOUDY', date: '2026-11-21', scl: 8 }]);
    expect(await findRecentClearPair(coords, { now }, http)).toBeNull();
  });
});

// ── Sentinel-1 ───────────────────────────────────────────────────────────────

function npy(shape: number[], values: number[]): Buffer {
  let header = `{'descr': '<f4', 'fortran_order': False, 'shape': (${shape.join(', ')}), }`;
  const pad = 64 - ((10 + header.length + 1) % 64);
  header = header + ' '.repeat(pad) + '\n';
  const head = Buffer.alloc(10);
  head.write('\x93NUMPY', 0, 'latin1'); head[6] = 1; head[7] = 0; head.writeUInt16LE(header.length, 8);
  const body = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => body.writeFloatLE(v, i * 4));
  return Buffer.concat([head, Buffer.from(header, 'latin1'), body]);
}

describe('parseNpy', () => {
  it('reads a float32 (bands, h, w) array', () => {
    const { shape, data } = parseNpy(npy([2, 1, 2], [0.1, 0.2, 0.3, 0.4]));
    expect(shape).toEqual([2, 1, 2]);
    expect(Array.from(data).map((v) => +v.toFixed(3))).toEqual([0.1, 0.2, 0.3, 0.4]);
  });
  it('rejects non-npy payloads (e.g. a JSON error)', () => {
    expect(() => parseNpy(Buffer.from('{"detail":"Not found"}'))).toThrow(/npy/);
  });
});

const s1 = (id: string, date: string, orbit = 63, state = 'descending'): S1Scene => ({ id, datetime: `${date}T00:47:00Z`, orbitState: state, relativeOrbit: orbit });

describe('pickRadarScenes', () => {
  it('uses only earlier passes from the same orbit, at least 9 days older', () => {
    const pick = pickRadarScenes([
      s1('old2', '2026-10-14'), s1('latest', '2026-11-19'), s1('other-orbit', '2026-11-12', 136, 'ascending'),
      s1('old1', '2026-11-07'), s1('too-close', '2026-11-15'), s1('old3', '2026-10-02'), s1('old4', '2026-09-20'),
    ]);
    expect(pick!.latest.id).toBe('latest');
    expect(pick!.references.map((r) => r.id)).toEqual(['old1', 'old2', 'old3']);
  });
  it('returns null without a usable reference', () => {
    expect(pickRadarScenes([s1('only', '2026-11-19')])).toBeNull();
    expect(pickRadarScenes([])).toBeNull();
  });
});

describe('fetchBackscatter / fetchRadarStack', () => {
  it('decodes VH, VV and the mask from the data API', async () => {
    const http: HttpClient = {
      post: vi.fn(),
      get: vi.fn(async (url: string) => {
        expect(url).toMatch(/\.npy\?collection=sentinel-1-rtc&item=S1&assets=vh&assets=vv/);
        return { data: npy([3, 1, 2], [0.03, 0.0, 0.15, 0.1, 255, 255]) };
      }),
    };
    const b = await fetchBackscatter('S1', { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 }, 2, http);
    expect([b.width, b.height]).toEqual([2, 1]);
    expect(Array.from(b.valid)).toEqual([1, 0]); // VH = 0 → no data
  });

  it('searches, picks same-orbit scenes and loads each once', async () => {
    const http: HttpClient = {
      post: vi.fn(async () => ({ data: { features: [
        { id: 'L', properties: { datetime: '2026-11-19T00:47:00Z', 'sat:orbit_state': 'descending', 'sat:relative_orbit': 63 } },
        { id: 'R', properties: { datetime: '2026-11-07T00:47:00Z', 'sat:orbit_state': 'descending', 'sat:relative_orbit': 63 } },
      ] } })),
      get: vi.fn(async () => ({ data: npy([3, 2, 2], [...Array(4).fill(0.03), ...Array(4).fill(0.15), ...Array(4).fill(255)]) })),
    };
    const st = await fetchRadarStack({ lat: 15, lng: 76 }, { now: new Date('2026-12-04T00:00:00Z'), size: 2 }, http);
    expect(st!.latest.scene.id).toBe('L');
    expect(st!.references.map((r) => r.scene.id)).toEqual(['R']);
    expect(http.get).toHaveBeenCalledTimes(2);
  });
});

describe('analyzeRadarChange', () => {
  const db = (v: number) => 10 ** (v / 10);
  const image = (size: number, at: (x: number, y: number) => number) => {
    const n = size * size;
    const vh = new Float32Array(n), vv = new Float32Array(n);
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) { vh[y * size + x] = db(at(x, y)); vv[y * size + x] = db(at(x, y) + 7); }
    return { width: size, height: size, vh, vv, valid: new Uint8Array(n).fill(1) };
  };
  const scene = (date: string) => s1(date, date);
  // 16×16 tile: left half forest canopy (−13 dB), right half bare ground (−21 dB)
  const before = image(16, (x) => (x < 8 ? -13 : -21));
  // Latest: a 5×5 block of the forest falls to −20 dB; bare ground gets drier (−24 dB); one speckle pixel drops
  const after = image(16, (x, y) => (x >= 1 && x < 6 && y >= 5 && y < 10 ? -20 : x >= 8 ? -24 : x === 3 && y === 14 ? -20 : -13));
  const stack: RadarStack = { latest: { scene: scene('2026-11-19'), data: after }, references: [{ scene: scene('2026-11-07'), data: before }] };
  const extent = { width: 0.32, height: 0.32 }; // 20 m pixels

  it('counts canopy pixels whose VH fell ≥ 3 dB, not bare ground drying out or single-pixel speckle', () => {
    const r = analyzeRadarChange(stack, extent);
    // the 3×3 boxcar shrinks the hard-edged 5×5 block to its 3×3 core at full depth
    expect(r.lossSqKm).toBeGreaterThan(0.002);
    expect(r.lossSqKm).toBeLessThan(0.011);
    expect(r.canopyShare).toBeGreaterThan(0.45); // left half, plus one blurred edge column
    expect(r.canopyShare).toBeLessThan(0.6);
    expect(r.latestDate).toBe('2026-11-19');
    expect(r.referenceDates).toEqual(['2026-11-07']);
    const map = PNG.sync.read(Buffer.from(r.changeMapBase64, 'base64'));
    expect(map.data[(14 * 16 + 3) * 4 + 3]).toBe(0);  // speckle pixel not painted
    expect(map.data[(12 * 16 + 12) * 4 + 3]).toBe(0); // bare ground not painted
    expect(map.data[(7 * 16 + 3) * 4 + 3]).toBeGreaterThan(0); // centre of the felled block
  });

  it('reports nothing when the forest is unchanged', () => {
    const r = analyzeRadarChange({ latest: { scene: scene('2026-11-19'), data: before }, references: [{ scene: scene('2026-11-07'), data: before }] }, extent);
    expect(r.lossSqKm).toBe(0);
  });

  it('boxcar averages only valid neighbours', () => {
    const out = boxcar(Float32Array.from([1, 3, 100, 5]), Uint8Array.from([1, 1, 0, 1]), 2, 2);
    expect(out[0]).toBeCloseTo(3); // (1 + 3 + 5) / 3
  });
});
