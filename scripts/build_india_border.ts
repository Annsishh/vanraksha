// Builds src/lib/india_border.ts: India's outline for the dashboard maps (the "India only" mask
// and the "is this place in India?" check in src/lib/india.ts).
//
//   npx tsx scripts/build_india_border.ts                                   # downloads (~13 MB)
//   npx tsx scripts/build_india_border.ts --in ./ne_10m_admin_0_countries_ind.geojson
//
// Source (credited in the README): Natural Earth 1:10m admin-0 countries, India's point of view,
// v5.1.2 (public domain). It draws India's borders as India claims them: all of Jammu & Kashmir
// and Ladakh, including Gilgit-Baltistan and Aksai Chin. Each ring is simplified with
// Douglas–Peucker to ~1 km (0.01°) and rounded to 3 decimals (~110 m): right for a country-scale
// map, not for deciding anything at the border itself.
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { featureRings } from '../backend/autopilot/districts';

const SOURCE = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_admin_0_countries_ind.geojson';
const TOLERANCE_DEG = 0.01;
const DIGITS = 3;

type Pt = [number, number];

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};

/** Distance from p to segment a–b in degrees of latitude (longitude scaled by cos(lat)). */
function segmentDistance(p: Pt, a: Pt, b: Pt): number {
  const k = Math.cos((p[1] * Math.PI) / 180);
  const ax = (a[0] - p[0]) * k, ay = a[1] - p[1], bx = (b[0] - p[0]) * k, by = b[1] - p[1];
  const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
  const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
  return Math.hypot(ax + t * dx, ay + t * dy);
}

/** Douglas–Peucker on an open line; keeps both ends. */
function simplifyLine(pts: Pt[], tol: number): Pt[] {
  if (pts.length <= 2) return pts.slice();
  const keep = new Uint8Array(pts.length);
  keep[0] = keep[pts.length - 1] = 1;
  const stack: Array<[number, number]> = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop()!;
    let far = -1, best = tol;
    for (let i = a + 1; i < b; i++) {
      const d = segmentDistance(pts[i], pts[a], pts[b]);
      if (d > best) { best = d; far = i; }
    }
    if (far >= 0) { keep[far] = 1; stack.push([a, far], [far, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

/** A closed ring → a simplified OPEN ring (the last point joins the first). Tiny islands that would
 *  collapse below a triangle keep their original points. */
function simplifyRing(ring: Pt[], tol: number): Pt[] {
  const last = ring[ring.length - 1];
  const open = ring[0][0] === last[0] && ring[0][1] === last[1] ? ring.slice(0, -1) : ring.slice();
  if (open.length <= 4) return open;
  // Split at the point farthest from the first, so both halves are ordinary lines
  const k = Math.cos((open[0][1] * Math.PI) / 180);
  let far = 1, best = -1;
  open.forEach(([x, y], i) => {
    const d = Math.hypot((x - open[0][0]) * k, y - open[0][1]);
    if (d > best) { best = d; far = i; }
  });
  const first = simplifyLine(open.slice(0, far + 1), tol);
  const second = simplifyLine([...open.slice(far), open[0]], tol);
  const out = [...first, ...second.slice(1, -1)];
  return out.length >= 3 ? out : open;
}

/** Rounded to `digits` decimals, repeated points removed, still open. */
function roundOpenRing(ring: Pt[], digits: number): Pt[] {
  const f = 10 ** digits;
  const out: Pt[] = [];
  for (const [x, y] of ring) {
    const p: Pt = [Math.round(x * f) / f, Math.round(y * f) / f];
    const prev = out[out.length - 1];
    if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) out.push(p);
  }
  while (out.length > 1 && out[0][0] === out[out.length - 1][0] && out[0][1] === out[out.length - 1][1]) out.pop();
  return out;
}

async function main() {
  const input = arg('in') ?? SOURCE;
  const out = arg('out') ?? path.join(process.cwd(), 'src', 'lib', 'india_border.ts');
  let geo: any;
  if (/^https?:\/\//.test(input)) {
    console.log(`Downloading ${input}`);
    const res = await fetch(input);
    if (!res.ok) throw new Error(`${input}: HTTP ${res.status}`);
    geo = await res.json();
  } else {
    geo = JSON.parse(readFileSync(input, 'utf8'));
  }
  const india = (geo.features ?? []).find((f: any) => f?.properties?.ADM0_A3 === 'IND');
  if (!india) throw new Error('No India (ADM0_A3 = IND) feature in the file');

  const source = featureRings(india.geometry) as Pt[][];
  const rings = source
    .map((r) => {
      const simple = roundOpenRing(simplifyRing(r, TOLERANCE_DEG), DIGITS);
      return simple.length >= 3 ? simple : roundOpenRing(r, DIGITS);
    })
    .filter((r) => r.length >= 3)
    // Biggest first (the mainland), so a reader of the file sees it at the top
    .sort((a, b) => b.length - a.length);

  const points = rings.reduce((n, r) => n + r.length, 0);
  const lats = rings.flat().map((p) => p[1]), lngs = rings.flat().map((p) => p[0]);
  const body = rings.map((ring) => {
    const pairs = ring.map(([x, y]) => `[${x},${y}]`);
    const lines: string[] = [];
    for (let i = 0; i < pairs.length; i += 10) lines.push(pairs.slice(i, i + 10).join(','));
    return `  [\n    ${lines.join(',\n    ')},\n  ],`;
  }).join('\n');

  writeFileSync(out, `// GENERATED by scripts/build_india_border.ts — don't edit by hand; re-run the script instead.
//
// India's outline as India claims it (all of Jammu & Kashmir and Ladakh), from Natural Earth
// 1:10m admin-0 countries, India's point of view, v5.1.2 (public domain).
// Simplified to ~1 km (Douglas–Peucker, ${TOLERANCE_DEG}°) and rounded to ${DIGITS} decimals.
// ${rings.length} rings (the mainland and islands), ${points} points, [lng, lat], open (the last point joins the first).
// Extent: ${Math.min(...lats)}–${Math.max(...lats)}° N, ${Math.min(...lngs)}–${Math.max(...lngs)}° E.
export const INDIA_BORDER: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
${body}
];
`);
  const sourcePoints = source.reduce((n, r) => n + r.length, 0);
  console.log(`Wrote ${out}: ${rings.length} rings, ${points} points (from ${sourcePoints})`);
}

main().catch((e) => { console.error(e); process.exit(1); });
