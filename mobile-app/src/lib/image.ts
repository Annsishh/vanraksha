import { MAX_PHOTO_CHARS } from '../../../backend/field_photo';

// Shrinks a photo (camera file or a saved base64 JPEG) to a small JPEG that can
// travel inside QR packets: tries a few sizes/qualities until it fits.

/** A photo in a field check (~7.5 KB): small enough for a quick QR pass. */
export const CHECK_PHOTO_CHARS = 10_000;
/** Each before/after satellite thumbnail in a passed-on alert (~3.5 KB). */
export const THUMB_CHARS = 5_000;
/** Sentinel-2 is 10 m/pixel, so a 1.28 km tile holds 128 px of real detail: a bigger thumbnail adds nothing. */
export const THUMB_PX = 128;

const load = (src: Blob | string) => new Promise<HTMLImageElement>((resolve, reject) => {
  const img = new Image();
  const url = typeof src === 'string'
    ? `data:image/${src.startsWith('iVBOR') ? 'png' : 'jpeg'};base64,${src}`
    : URL.createObjectURL(src);
  const done = () => { if (typeof src !== 'string') URL.revokeObjectURL(url); };
  img.onload = () => { done(); resolve(img); };
  img.onerror = () => { done(); reject(new Error('Could not read the image')); };
  img.src = url;
});

/** Base64 JPEG (no data: prefix) of at most `maxChars`, or null if even the smallest try is too big. */
export async function shrinkToJpeg(src: Blob | string, maxPx = 320, maxChars = MAX_PHOTO_CHARS): Promise<string | null> {
  const img = await load(src);
  const tries: [number, number][] = [[maxPx, 0.7], [maxPx, 0.55], [Math.round(maxPx * 0.75), 0.5], [Math.round(maxPx * 0.6), 0.45], [Math.round(maxPx * 0.45), 0.4]];
  for (const [px, q] of tries) {
    const scale = Math.min(1, px / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    c.getContext('2d')!.drawImage(img, 0, 0, c.width, c.height);
    const b64 = c.toDataURL('image/jpeg', q).split(',')[1] ?? '';
    if (b64.length <= maxChars) return b64;
  }
  return null;
}
