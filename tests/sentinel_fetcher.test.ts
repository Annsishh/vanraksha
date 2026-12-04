import { describe, it, expect, vi } from 'vitest';
import { PNG } from 'pngjs';
import {
  bboxAround, buildTimeWindows, cloudFractionFromScl, selectClearestScene,
  fetchTimeseriesImages, STAC_SEARCH_URL, type HttpClient,
  buildBaselineWindow, decodeReflectancePng, fetchBands, sclValidMask,
} from '../backend/data_fetcher/sentinel_fetcher';

/** Builds an SCL-style PNG: each pixel's grey value is an SCL class; alpha 0 = no data. */
function sclPng(classes: number[], size: number, alpha = 255): Buffer {
  const png = new PNG({ width: size, height: size, colorType: 4, inputColorType: 6 });
  for (let i = 0; i < size * size; i++) {
    const v = classes[i % classes.length];
    png.data[i * 4] = v; png.data[i * 4 + 1] = v; png.data[i * 4 + 2] = v; png.data[i * 4 + 3] = alpha;
  }
  return PNG.sync.write(png, { colorType: 4, inputColorType: 6 });
}

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const coords = { lat: 1.588814, lng: 99.779856 };

describe('bboxAround', () => {
  it('builds a square box of the requested size in km', () => {
    const b = bboxAround(coords, 1.28);
    const heightKm = (b.maxLat - b.minLat) * 111.0;
    const widthKm = (b.maxLng - b.minLng) * 111.32 * Math.cos((coords.lat * Math.PI) / 180);
    expect(heightKm).toBeCloseTo(1.28, 6);
    expect(widthKm).toBeCloseTo(1.28, 6);
    expect((b.minLng + b.maxLng) / 2).toBeCloseTo(coords.lng, 9);
    expect((b.minLat + b.maxLat) / 2).toBeCloseTo(coords.lat, 9);
  });

  it('is far larger than one Sentinel-2 pixel (regression: old box was ~30 m)', () => {
    const b = bboxAround(coords, 1.28);
    expect((b.maxLat - b.minLat) * 111_000).toBeGreaterThan(50 * 10); // > 50 px at 10 m
  });
});

describe('buildTimeWindows', () => {
  it('returns three consecutive non-overlapping 30-day windows ending now', () => {
    const now = new Date('2026-12-03T00:00:00Z');
    const [t0, t30, t60] = buildTimeWindows(now);
    expect([t0.label, t30.label, t60.label]).toEqual(['T0', 'T-30', 'T-60']);
    expect(t0.end.toISOString()).toBe(now.toISOString());
    expect(t0.start.getTime()).toBe(t30.end.getTime());
    expect(t30.start.getTime()).toBe(t60.end.getTime());
    expect((t0.end.getTime() - t60.start.getTime()) / 86_400_000).toBe(90);
  });
});

describe('cloudFractionFromScl', () => {
  it('is 0 for vegetation/bare soil', () => {
    expect(cloudFractionFromScl(sclPng([4, 5], 8))).toBe(0);
  });
  it('counts cloud, shadow and cirrus classes', () => {
    // 3=shadow, 8/9=cloud, 10=cirrus, 4=vegetation → 4 of 5 invalid
    expect(cloudFractionFromScl(sclPng([3, 8, 9, 10, 4], 10))).toBeCloseTo(0.8, 2);
  });
  it('treats transparent (outside-footprint) pixels as no data', () => {
    expect(cloudFractionFromScl(sclPng([4], 8, 0))).toBe(1);
  });
});

/** Fake Planetary Computer: STAC returns `scenes`; SCL crops return per-scene cloud PNGs. */
function fakeHttp(scenes: { id: string; cloud: number[] }[]): HttpClient & { get: any; post: any } {
  return {
    post: vi.fn(async (url: string) => {
      expect(url).toBe(STAC_SEARCH_URL);
      return { data: { features: scenes.map((s, i) => ({
        id: s.id, properties: { datetime: `2026-11-0${i + 1}T03:29:11Z`, 'eo:cloud_cover': 50 + i },
      })) } };
    }),
    get: vi.fn(async (url: string) => {
      const scene = scenes.find((s) => url.includes(encodeURIComponent(s.id)))!;
      if (url.includes('assets=SCL')) return { data: sclPng(scene.cloud, 10), headers: { 'content-type': 'image/png' } };
      return { data: JPEG, headers: { 'content-type': 'image/jpg' } };
    }),
  };
}

describe('selectClearestScene', () => {
  const window = buildTimeWindows(new Date('2026-12-03T00:00:00Z'))[0];
  const bbox = bboxAround(coords, 1.28);
  const opts = { imageSize: 512, maxCloudFraction: 0.2 };

  it('skips a cloudy crop and picks the clearer scene even if its tile is cloudier', async () => {
    const http = fakeHttp([
      { id: 'cloudy', cloud: [9, 9, 9, 4] }, // 75% cloud on the crop
      { id: 'clear', cloud: [4] },            // 0% cloud
    ]);
    const r = await selectClearestScene(coords, bbox, window, opts, http);
    expect(r.status).toBe('ok');
    expect(r.sceneId).toBe('clear');
    expect(r.cloudFraction).toBe(0);
    expect(r.imageBase64).toBe(JPEG.toString('base64'));
    expect(r.date).toBe('2026-11-02');
  });

  it('marks the window no_data (but keeps the image) when every crop is too cloudy', async () => {
    const http = fakeHttp([{ id: 'a', cloud: [9, 4] }, { id: 'b', cloud: [9, 9, 4] }]);
    const r = await selectClearestScene(coords, bbox, window, opts, http);
    expect(r.status).toBe('no_data');
    expect(r.sceneId).toBe('a');
    expect(r.cloudFraction).toBeCloseTo(0.5, 2);
    expect(r.imageBase64).not.toBeNull();
    expect(r.reason).toMatch(/50% cloud/);
  });

  it('returns no_data without fetching imagery when no scenes exist', async () => {
    const http = fakeHttp([]);
    const r = await selectClearestScene(coords, bbox, window, opts, http);
    expect(r.status).toBe('no_data');
    expect(r.imageBase64).toBeNull();
    expect(http.get).not.toHaveBeenCalled();
  });

  it('rejects a non-image response from the render API', async () => {
    const http = fakeHttp([{ id: 'clear', cloud: [4] }]);
    const origGet = http.get;
    http.get = vi.fn(async (url: string, cfg: any) =>
      url.includes('assets=visual') ? { data: Buffer.from('{}'), headers: { 'content-type': 'application/json' } } : origGet(url, cfg));
    await expect(selectClearestScene(coords, bbox, window, opts, http)).rejects.toThrow(/application\/json/);
  });
});

describe('fetchTimeseriesImages', () => {
  it('returns T0, T-30, T-60 with the km extent used for area maths', async () => {
    const http = fakeHttp([{ id: 'clear', cloud: [4] }]);
    const r = await fetchTimeseriesImages(coords, { sizeKm: 1.28, now: new Date('2026-12-03T00:00:00Z'), includeBaseline: false }, http);
    expect(r.windows.map((w) => w.label)).toEqual(['T0', 'T-30', 'T-60']);
    expect(r.extentKm).toEqual({ width: 1.28, height: 1.28 });
    expect(r.imageSize).toBe(512);
    expect(http.post).toHaveBeenCalledTimes(3);
    expect(r.baseline).toBeUndefined();
  });

  it('also fetches a same-season baseline from a year earlier by default', async () => {
    const http = fakeHttp([{ id: 'clear', cloud: [4] }]);
    const r = await fetchTimeseriesImages(coords, { sizeKm: 1.28, now: new Date('2026-12-03T00:00:00Z') }, http);
    expect(http.post).toHaveBeenCalledTimes(4);
    expect(r.baseline?.label).toBe('T-365');
    expect(r.baseline?.status).toBe('ok');
  });

  it('keeps the scan alive when only the baseline search fails', async () => {
    const http = fakeHttp([{ id: 'clear', cloud: [4] }]);
    const post = http.post;
    let calls = 0;
    http.post = vi.fn(async (url: string, body: any, cfg: any) => {
      calls++;
      if (body.datetime.startsWith('2025')) throw new Error('STAC timeout');
      return post(url, body, cfg);
    });
    const r = await fetchTimeseriesImages(coords, { now: new Date('2026-12-03T00:00:00Z') }, http);
    expect(calls).toBe(4);
    expect(r.windows.every((w) => w.status === 'ok')).toBe(true);
    expect(r.baseline?.status).toBe('no_data');
    expect(r.baseline?.reason).toMatch(/STAC timeout/);
  });
});

describe('buildBaselineWindow', () => {
  it('spans ±30 days around the same date one year earlier', () => {
    const w = buildBaselineWindow(new Date('2026-12-03T00:00:00Z'));
    expect(w.label).toBe('T-365');
    expect(w.start.toISOString().slice(0, 10)).toBe('2025-11-03');
    expect(w.end.toISOString().slice(0, 10)).toBe('2026-01-02');
  });
});

/** 3-band PNG where every pixel has the given 0–255 values. */
function rgbPng(values: [number, number, number], size = 4): Buffer {
  const png = new PNG({ width: size, height: size });
  for (let i = 0; i < size * size; i++) {
    png.data.set([...values, 255], i * 4);
  }
  return PNG.sync.write(png);
}

describe('band decoding', () => {
  it('maps 0–255 back onto reflectance 0–0.5 (DN offset handled by rescale)', () => {
    const { bands } = decodeReflectancePng(rgbPng([0, 51, 255]));
    expect(bands[0][0]).toBe(0);
    expect(bands[1][0]).toBeCloseTo(0.1, 5);
    expect(bands[2][0]).toBeCloseTo(0.5, 5);
  });

  it('sclValidMask marks clouds invalid per pixel', () => {
    const { valid } = sclValidMask(sclPng([4, 9], 2));
    expect([...valid]).toEqual([1, 0, 1, 0]);
  });

  it('fetchBands requests two 3-band crops + SCL and assembles a band stack', async () => {
    const urls: string[] = [];
    const http: HttpClient = {
      post: vi.fn(),
      get: vi.fn(async (url: string) => {
        urls.push(url);
        if (url.includes('assets=SCL')) return { data: sclPng([4], 4) };
        if (url.includes('assets=B04')) return { data: rgbPng([10, 100, 50]) };
        return { data: rgbPng([5, 8, 20]) };
      }),
    };
    const stack = await fetchBands('S2X', bboxAround(coords, 1.28), 4, http);
    expect(urls).toHaveLength(3);
    expect(urls.some((u) => u.includes('assets=B04&assets=B08&assets=B11') && u.includes('rescale=1000,6000'))).toBe(true);
    expect(stack.b08[0]).toBeCloseTo((100 / 255) * 0.5, 5);
    expect(stack.b02[0]).toBeCloseTo((5 / 255) * 0.5, 5);
    expect(stack.valid.every((v) => v === 1)).toBe(true);
  });
});
