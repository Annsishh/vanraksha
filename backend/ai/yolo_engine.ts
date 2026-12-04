import axios from 'axios';

const MODEL_ENDPOINT = 'https://detect.roboflow.com/deforestation-3-i45zc/1';
const PLACEHOLDER_KEY = 'your_roboflow_api_key_here';
/** Minimum confidence (0–1) for a detection to count. */
export const DEFAULT_MIN_CONFIDENCE = Number(process.env.YOLO_MIN_CONFIDENCE) || 0.4;

export interface Point { x: number; y: number; }

export interface DetectionResult {
  class: string;
  area_sqkm: number;
  confidence: number;
  bbox: { x: number; y: number; width: number; height: number };
  /** Segmentation outline in image pixels (the model is a segmentation model). */
  points?: Point[];
}

export interface ImageGeometry {
  /** Ground extent of the image in km. */
  widthKm: number;
  heightKm: number;
  /** Image dimensions in pixels. */
  widthPx: number;
  heightPx: number;
}

type HttpPost = (config: any) => Promise<{ data: any }>;

/** Returns the key, or throws if it's missing or still the .env.example placeholder. */
export function getRoboflowApiKey(env: NodeJS.ProcessEnv = process.env): string {
  const key = env.ROBOFLOW_API_KEY?.trim();
  if (!key || key === PLACEHOLDER_KEY) {
    throw new Error(
      'ROBOFLOW_API_KEY is missing or still the placeholder. ' +
      'Set a real key in .env (app.roboflow.com → Settings → API Keys).'
    );
  }
  return key;
}

/** Shoelace formula — polygon area in square pixels. */
export function polygonAreaPx(points: Point[]): number {
  if (points.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

/** Converts a raw Roboflow prediction to a DetectionResult with ground area. */
export function toDetection(pred: any, geom: ImageGeometry): DetectionResult {
  const pixelAreaSqKm = (geom.widthKm / geom.widthPx) * (geom.heightKm / geom.heightPx);
  const points: Point[] | undefined = Array.isArray(pred.points) && pred.points.length >= 3
    ? pred.points.map((p: any) => ({ x: p.x, y: p.y }))
    : undefined;
  // Prefer the segmentation polygon; a bounding box overstates irregular clearings.
  const areaPx = points ? polygonAreaPx(points) : pred.width * pred.height;
  return {
    class: pred.class,
    confidence: pred.confidence,
    area_sqkm: areaPx * pixelAreaSqKm,
    bbox: { x: pred.x, y: pred.y, width: pred.width, height: pred.height },
    ...(points ? { points } : {}),
  };
}

/**
 * Runs the Roboflow deforestation model on a base64-encoded image and returns
 * detections with their ground area in km².
 */
export async function detectDeforestationSegments(
  imageBase64: string,
  geom: ImageGeometry,
  opts: { minConfidence?: number; apiKey?: string } = {},
  post: HttpPost = axios
): Promise<DetectionResult[]> {
  const apiKey = opts.apiKey ?? getRoboflowApiKey();
  const minConfidence = opts.minConfidence ?? DEFAULT_MIN_CONFIDENCE;

  const response = await post({
    method: 'POST',
    url: MODEL_ENDPOINT,
    // Roboflow's hosted API takes confidence as a 0–100 percentage
    params: { api_key: apiKey, confidence: Math.round(minConfidence * 100) },
    data: imageBase64,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 30000,
  });

  const predictions: any[] = response.data?.predictions ?? [];
  return predictions
    .filter((p) => p.confidence >= minConfidence)
    .map((p) => toDetection(p, geom));
}
