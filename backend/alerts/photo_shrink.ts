import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';

// ---------------------------------------------------------------------------
// Citizen photos are full phone pictures (often 1–5 MB, sometimes PNG). On a
// slow uplink a 1.8 MB upload to Telegram took ~40 s and timed out. Telegram
// shows photos at ≤1280 px anyway, so we send a 1280 px JPEG (~100–300 KB)
// that looks the same in the chat. The original stays on the server.
// ---------------------------------------------------------------------------

export const TELEGRAM_PHOTO_MAX_PX = 1280;
const JPEG_QUALITY = 80;

export interface ShrunkPhoto { data: Buffer; mime: string; width: number; height: number }

function decode(buf: Buffer, mime: string): { data: Uint8Array; width: number; height: number } | null {
  try {
    if (mime === 'image/jpeg' || mime === 'image/jpg') {
      const img = jpeg.decode(buf, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 1024 });
      return { data: img.data, width: img.width, height: img.height };
    }
    if (mime === 'image/png') {
      const img = PNG.sync.read(buf);
      return { data: img.data, width: img.width, height: img.height };
    }
  } catch { /* unreadable → send the original */ }
  return null; // WebP and anything else: send as-is
}

/** Box-filter downscale of RGBA pixels; transparent areas are flattened onto white. */
function resize(src: Uint8Array, sw: number, sh: number, dw: number, dh: number): Buffer {
  const out = Buffer.alloc(dw * dh * 4);
  const xr = sw / dw, yr = sh / dh;
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * yr), y1 = Math.max(y0 + 1, Math.floor((y + 1) * yr));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * xr), x1 = Math.max(x0 + 1, Math.floor((x + 1) * xr));
      let r = 0, g = 0, b = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        let i = (yy * sw + x0) * 4;
        for (let xx = x0; xx < x1; xx++, i += 4) {
          const a = src[i + 3] / 255;
          r += src[i] * a + 255 * (1 - a);
          g += src[i + 1] * a + 255 * (1 - a);
          b += src[i + 2] * a + 255 * (1 - a);
          n++;
        }
      }
      const o = (y * dw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
    }
  }
  return out;
}

/**
 * A JPEG no larger than `maxPx` on its longest side, for sending to Telegram.
 * Returns the original when it can't be decoded or re-encoding wouldn't help.
 */
export function shrinkPhoto(buf: Buffer, mime: string, maxPx = TELEGRAM_PHOTO_MAX_PX): ShrunkPhoto | { data: Buffer; mime: string } {
  const img = decode(buf, mime);
  if (!img) return { data: buf, mime };
  const scale = Math.min(1, maxPx / Math.max(img.width, img.height));
  const width = Math.max(1, Math.round(img.width * scale)), height = Math.max(1, Math.round(img.height * scale));
  const pixels = scale < 1 ? resize(img.data, img.width, img.height, width, height) : resize(img.data, img.width, img.height, img.width, img.height);
  const data = jpeg.encode({ data: pixels, width, height }, JPEG_QUALITY).data;
  return data.length < buf.length ? { data, mime: 'image/jpeg', width, height } : { data: buf, mime };
}
