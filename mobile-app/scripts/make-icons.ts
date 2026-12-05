// Generates the PWA icons (a tree on dark green) into mobile-app/public/.
// Run: npx tsx mobile-app/scripts/make-icons.ts
import { PNG } from 'pngjs';
import { writeFileSync } from 'fs';
import path from 'path';

const OUT = path.join(process.cwd(), 'mobile-app', 'public');
const BG: [number, number, number] = [7, 10, 8];
const PANEL: [number, number, number] = [6, 46, 32];
const LEAF: [number, number, number] = [16, 185, 129];
const TRUNK: [number, number, number] = [180, 140, 90];

function icon(size: number, maskable: boolean) {
  const png = new PNG({ width: size, height: size });
  // Maskable icons get cropped to a circle by Android: keep the tree inside the middle 80 %
  const scale = maskable ? 0.72 : 0.9;
  const s = size * scale, ox = (size - s) / 2, oy = (size - s) / 2;
  const r = size * 0.22; // corner radius (non-maskable)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let c: [number, number, number] | null = maskable ? PANEL : null;
      if (!maskable) {
        const dx = Math.max(r - x, 0, x - (size - 1 - r)), dy = Math.max(r - y, 0, y - (size - 1 - r));
        if (dx * dx + dy * dy <= r * r) c = PANEL;
      }
      // tree in unit coordinates of the inner square
      const u = (x - ox) / s, v = (y - oy) / s;
      const inCircle = (cx: number, cy: number, rad: number) => (u - cx) ** 2 + (v - cy) ** 2 <= rad * rad;
      if (c && u > 0.45 && u < 0.55 && v > 0.55 && v < 0.85) c = TRUNK;
      if (c && (inCircle(0.5, 0.36, 0.2) || inCircle(0.34, 0.5, 0.15) || inCircle(0.66, 0.5, 0.15))) c = LEAF;
      const i = (y * size + x) * 4;
      const [R, G, B] = c ?? BG;
      png.data[i] = R; png.data[i + 1] = G; png.data[i + 2] = B; png.data[i + 3] = c ? 255 : 0;
    }
  }
  return PNG.sync.write(png);
}

writeFileSync(path.join(OUT, 'icon-192.png'), icon(192, false));
writeFileSync(path.join(OUT, 'icon-512.png'), icon(512, false));
writeFileSync(path.join(OUT, 'icon-512-maskable.png'), icon(512, true));
writeFileSync(path.join(OUT, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <rect width="100" height="100" rx="22" fill="rgb(${PANEL})"/>
  <rect x="45.5" y="54.5" width="9" height="27" fill="rgb(${TRUNK})"/>
  <g fill="rgb(${LEAF})"><circle cx="50" cy="37.4" r="18"/><circle cx="35.6" cy="50" r="13.5"/><circle cx="64.4" cy="50" r="13.5"/></g>
</svg>
`);
console.log('Icons written to', OUT);
