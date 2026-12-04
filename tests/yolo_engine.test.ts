import { describe, it, expect, vi } from 'vitest';
import {
  getRoboflowApiKey, polygonAreaPx, toDetection, detectDeforestationSegments,
} from '../backend/ai/yolo_engine';

const geom = { widthKm: 1.28, heightKm: 1.28, widthPx: 512, heightPx: 512 }; // 2.5 m/px
const PX_KM2 = (1.28 / 512) ** 2;

describe('getRoboflowApiKey', () => {
  it('rejects a missing key', () => {
    expect(() => getRoboflowApiKey({})).toThrow(/missing or still the placeholder/);
  });
  it('rejects the .env.example placeholder (regression: caused endless 401s)', () => {
    expect(() => getRoboflowApiKey({ ROBOFLOW_API_KEY: 'your_roboflow_api_key_here' })).toThrow();
  });
  it('returns a real key trimmed', () => {
    expect(getRoboflowApiKey({ ROBOFLOW_API_KEY: '  abc123 ' })).toBe('abc123');
  });
});

describe('polygonAreaPx', () => {
  it('computes a square', () => {
    expect(polygonAreaPx([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }])).toBe(100);
  });
  it('computes a triangle regardless of winding', () => {
    expect(polygonAreaPx([{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 0 }])).toBe(50);
  });
  it('is 0 for degenerate input', () => {
    expect(polygonAreaPx([{ x: 0, y: 0 }, { x: 1, y: 1 }])).toBe(0);
  });
});

describe('toDetection', () => {
  it('uses the segmentation polygon area, not the bounding box', () => {
    const pred = { class: 'Deforestation', confidence: 0.6, x: 5, y: 5, width: 10, height: 10,
      points: [{ x: 0, y: 0 }, { x: 0, y: 10 }, { x: 10, y: 0 }] };
    const d = toDetection(pred, geom);
    expect(d.area_sqkm).toBeCloseTo(50 * PX_KM2, 12);
    expect(d.points).toHaveLength(3);
  });
  it('falls back to bbox area when there is no polygon', () => {
    const d = toDetection({ class: 'Deforestation', confidence: 0.6, x: 5, y: 5, width: 10, height: 20 }, geom);
    expect(d.area_sqkm).toBeCloseTo(200 * PX_KM2, 12);
    expect(d.points).toBeUndefined();
  });
  it('a full-frame detection equals the tile area', () => {
    const d = toDetection({ class: 'x', confidence: 1, x: 256, y: 256, width: 512, height: 512 }, geom);
    expect(d.area_sqkm).toBeCloseTo(1.28 * 1.28, 9);
  });
});

describe('detectDeforestationSegments', () => {
  it('sends key + confidence % to Roboflow and filters low-confidence predictions', async () => {
    const post = vi.fn(async () => ({ data: { predictions: [
      { class: 'Deforestation', confidence: 0.6, x: 5, y: 5, width: 10, height: 10 },
      { class: 'Deforestation', confidence: 0.1, x: 5, y: 5, width: 10, height: 10 },
    ] } }));
    const dets = await detectDeforestationSegments('BASE64', geom, { apiKey: 'k', minConfidence: 0.4 }, post);
    expect(dets).toHaveLength(1);
    const cfg = (post.mock.calls[0] as any[])[0];
    expect(cfg.url).toBe('https://detect.roboflow.com/deforestation-3-i45zc/1');
    expect(cfg.params).toEqual({ api_key: 'k', confidence: 40 });
    expect(cfg.data).toBe('BASE64');
  });
  it('returns [] when the model finds nothing', async () => {
    const post = vi.fn(async () => ({ data: { predictions: [] } }));
    expect(await detectDeforestationSegments('B', geom, { apiKey: 'k' }, post)).toEqual([]);
  });
});
