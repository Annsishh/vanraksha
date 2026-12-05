// ---------------------------------------------------------------------------
// Procedural forest canopy for the page backdrop: branches that reach in from
// a corner, covered in layered leaves, rendered as one SVG string per cluster.
// Deterministic (seeded) so the forest looks the same on every visit, and
// drawn once as an <img> so the browser rasterises it a single time.
// ---------------------------------------------------------------------------

/** Small fast seeded PRNG (mulberry32). */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface CanopyOptions {
  seed: number;
  /** Square canvas size in SVG units; branches start at the top-left corner. */
  size?: number;
  branches?: number;
  /** Leaves per 100 units of branch. */
  density?: number;
  /** 0 = dark, far layer; 1 = bright, near layer. */
  depth?: number;
  /** Angle range the branches fan across, degrees (0 = along the top edge, 90 = straight down). */
  spread?: [number, number];
  /** Branch length as a share of the canvas. */
  reach?: [number, number];
}

// Leaf colours, dark → light. Near leaves use the brighter end.
const GREENS = ['#0b2a14', '#0f3a1b', '#145024', '#1b632c', '#237a35', '#2f8f3f', '#3fa34a', '#5cb85c'];
const ACCENT = ['#7cc35a', '#9bd46a', '#4fb06a'];

const f = (n: number) => Math.round(n * 10) / 10;

function leafPath(len: number, wid: number) {
  // Pointed, slightly asymmetric leaf along +x
  return `M0 0C${f(len * 0.25)} ${f(-wid)} ${f(len * 0.7)} ${f(-wid * 0.95)} ${f(len)} 0C${f(len * 0.7)} ${f(wid * 0.8)} ${f(len * 0.25)} ${f(wid * 0.9)} 0 0Z`;
}

/** One corner cluster as a standalone SVG document. */
export function canopySvg(o: CanopyOptions): string {
  const size = o.size ?? 700;
  const r = rng(o.seed);
  const depth = o.depth ?? 1;
  const [a0, a1] = o.spread ?? [8, 78];
  const [r0, r1] = o.reach ?? [0.55, 0.95];
  const nBranches = o.branches ?? 5;
  const density = o.density ?? 9;
  // Shift the palette window with depth: far leaves dark, near leaves bright
  const lo = Math.round(depth * 3), hi = Math.min(GREENS.length - 1, lo + 4);
  const pick = () => GREENS[lo + Math.floor(r() * (hi - lo + 1))];

  const defs: string[] = [];
  const grads = new Map<string, string>();
  const gradFor = (c: string) => {
    if (!grads.has(c)) {
      const id = `g${grads.size}`;
      grads.set(c, id);
      // Lit edge → shaded edge across the leaf
      defs.push(`<linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c}"/><stop offset="1" stop-color="${c}" stop-opacity="0.78"/></linearGradient>`);
    }
    return grads.get(c)!;
  };

  const branches: string[] = [];
  const leaves: { z: number; svg: string }[] = [];

  for (let b = 0; b < nBranches; b++) {
    const ang = ((a0 + (a1 - a0) * ((b + r() * 0.8) / nBranches)) * Math.PI) / 180;
    const len = size * (r0 + (r1 - r0) * r());
    const sx = -30 + r() * 20, sy = -30 + r() * 20;
    const ex = sx + Math.cos(ang) * len, ey = sy + Math.sin(ang) * len;
    // Branches droop: control point pulled down/outward
    const bend = (r() - 0.35) * len * 0.35;
    const cx = (sx + ex) / 2 - Math.sin(ang) * bend, cy = (sy + ey) / 2 + Math.cos(ang) * bend;
    const width = 3 + depth * 4 + r() * 3;
    branches.push(`<path d="M${f(sx)} ${f(sy)}Q${f(cx)} ${f(cy)} ${f(ex)} ${f(ey)}" fill="none" stroke="#1a2a17" stroke-width="${f(width)}" stroke-linecap="round" opacity="${f(0.75 + depth * 0.25)}"/>`);

    const count = Math.round((len / 100) * density);
    for (let i = 0; i < count; i++) {
      const t = 0.12 + 0.88 * (i / count) + (r() - 0.5) * 0.04;
      // Point and tangent on the quadratic curve
      const x = (1 - t) ** 2 * sx + 2 * (1 - t) * t * cx + t * t * ex;
      const y = (1 - t) ** 2 * sy + 2 * (1 - t) * t * cy + t * t * ey;
      const tx = 2 * (1 - t) * (cx - sx) + 2 * t * (ex - cx), ty = 2 * (1 - t) * (cy - sy) + 2 * t * (ey - cy);
      const dir = Math.atan2(ty, tx);
      // Leaves grow bigger toward the branch tip, alternating sides, drooping
      const side = i % 2 ? 1 : -1;
      const spreadA = dir + side * (0.6 + r() * 0.9) + 0.25;
      const L = (26 + r() * 30) * (0.7 + t * 0.6) * (0.85 + depth * 0.3);
      const W = L * (0.28 + r() * 0.12);
      const col = r() < 0.06 + depth * 0.06 ? ACCENT[Math.floor(r() * ACCENT.length)] : pick();
      const id = gradFor(col);
      const deg = f((spreadA * 180) / Math.PI);
      const op = f(0.82 + r() * 0.18);
      leaves.push({
        z: r(),
        svg: `<g transform="translate(${f(x)} ${f(y)}) rotate(${deg})" opacity="${op}"><path d="${leafPath(L, W)}" fill="url(#${id})"/><path d="M1 0L${f(L * 0.92)} 0" stroke="#ffffff" stroke-opacity="${f(0.06 + depth * 0.08)}" stroke-width="0.9"/></g>`,
      });
      // Small twig tufts
      if (r() < 0.28) {
        for (let k = 0; k < 3; k++) {
          const a = spreadA + (k - 1) * 0.55;
          const l = L * (0.55 + r() * 0.25);
          const c2 = pick();
          leaves.push({ z: r(), svg: `<g transform="translate(${f(x + Math.cos(spreadA) * L * 0.5)} ${f(y + Math.sin(spreadA) * L * 0.5)}) rotate(${f((a * 180) / Math.PI)})"><path d="${leafPath(l, l * 0.3)}" fill="url(#${gradFor(c2)})"/></g>` });
        }
      }
    }
  }
  leaves.sort((p, q) => p.z - q.z);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" width="${size}" height="${size}"><defs>${defs.join('')}</defs>${branches.join('')}${leaves.map((l) => l.svg).join('')}</svg>`;
}

export const svgDataUrl = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

export interface Firefly {
  x: number; y: number; size: number; color: string;
  dx: number; dy: number; drift: number; glow: number; delay: number; bokeh: boolean;
}

/**
 * Firefly positions (percent of the viewport). `edgeBias` 0..1 pushes them
 * toward the left/right edges so busy work screens keep a calm centre.
 */
export function fireflies(n: number, seed: number, opts: { edgeBias?: number; bokeh?: number } = {}): Firefly[] {
  const r = rng(seed);
  const colors = ['#5eead4', '#67e8f9', '#22d3ee', '#a5f3fc', '#bef264'];
  const out: Firefly[] = [];
  const bias = opts.edgeBias ?? 0;
  for (let i = 0; i < n + (opts.bokeh ?? 0); i++) {
    const bokeh = i >= n;
    let x = r() * 100;
    if (r() < bias) x = r() < 0.5 ? r() * 16 : 84 + r() * 16;
    out.push({
      x, y: r() * 100,
      size: bokeh ? 26 + r() * 44 : 3 + r() * 6,
      color: colors[Math.floor(r() * (bokeh ? 3 : colors.length))],
      dx: (r() - 0.5) * 90, dy: (r() - 0.5) * 70,
      drift: 9 + r() * 14, glow: 2.5 + r() * 4, delay: -r() * 20, bokeh,
    });
  }
  return out;
}
