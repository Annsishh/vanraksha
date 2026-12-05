import { HALF_M, hash01, heightAt, type TreeSpot } from './geometry';

// ---------------------------------------------------------------------------
// Pure maths for the land around the simulated tile (no three.js, testable in
// Node): which species each tree is, the Western Ghats ridges on the horizon,
// and the decorative forest that continues past the tile's edge.
// ---------------------------------------------------------------------------

/** How far the landscape reaches from the tile's centre (m). */
export const WORLD_HALF_M = 7040;
/** Grid step of the outer terrain: 640 = 8 × 80, so grid lines fall exactly on the tile's edges. */
export const OUTER_STEP_M = 80;
/** The decorative forest band ends here (m from the centre, square distance). */
export const FAR_FOREST_M = 1500;

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
export const smoothstep = (a: number, b: number, x: number) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

/** 0 = round broadleaf crown, 1 = narrow layered crown, 2 = emergent giant above the canopy. */
export type Species = 0 | 1 | 2;

/** Species of a tree: mostly round evergreen crowns, a third narrow ones, about 7 % emergent giants. */
export function speciesOf(t: Pick<TreeSpot, 'cell' | 'variant'>): Species {
  if (hash01(t.cell * 2246822519 + 3) < 0.07) return 2;
  return t.variant === 0 ? 1 : 0;
}

/**
 * Leaf colour of one tree, as a multiplier on its species' base green: most trees vary
 * in shade and hue; a few carry the red-bronze new leaves of Western Ghats evergreens.
 */
export function leafTint(cell: number): [number, number, number] {
  const h = hash01(cell * 7919 + 13), b = 0.78 + 0.34 * hash01(cell * 31 + 7);
  if (h < 0.035) return [1.6 * b, 0.82 * b, 0.55 * b]; // flush of new leaves
  const tints: [number, number, number][] = [[1, 1, 1], [1.13, 1.08, 0.8], [0.84, 0.97, 1.08], [0.9, 0.92, 0.86], [1.04, 1.13, 0.9]];
  const [r, g, bl] = tints[Math.floor(hash01(cell * 104729 + 5) * tints.length)];
  return [r * b, g * b, bl * b];
}

/** Distance beyond the tile's edge (0 on and inside the edge). */
export const beyondTile = (x: number, z: number) => Math.max(0, Math.max(Math.abs(x), Math.abs(z)) - HALF_M);

/** Hill ridges of the Western Ghats around the valley (m above the valley floor). */
export function ridgeHeight(x: number, z: number): number {
  const a = 1 - Math.abs(Math.sin(x / 1150 + Math.sin(z / 1700) * 1.3));
  const b = 1 - Math.abs(Math.sin(z / 930 - Math.cos(x / 1300) * 1.1));
  const c = 0.5 + 0.5 * Math.sin((x + z) / 610) * Math.cos((x - z) / 870);
  return 560 * (0.5 * a * a + 0.35 * b * b + 0.15 * c);
}

/**
 * Height of the land around the tile: on the tile's edge it is exactly the tile's own
 * ground, and it rises into the ridges a few kilometres out.
 */
export function outerHeightAt(x: number, z: number): number {
  return heightAt(x, z) + smoothstep(150, 2800, beyondTile(x, z)) * ridgeHeight(x, z);
}

export interface FarTree { x: number; y: number; z: number; radius: number; height: number; cell: number }

/**
 * Trees in a band around the tile, so the forest does not stop at the edge. Decoration only:
 * none stand inside the tile (its trees are the simulated ones that can be cut).
 * The band thins out towards its outer edge so it fades into the hills instead of ending in a line.
 */
export function farForestLayout(step = 15): FarTree[] {
  const out: FarTree[] = [];
  const n = Math.ceil(FAR_FOREST_M / step);
  for (let gz = -n; gz <= n; gz++) {
    for (let gx = -n; gx <= n; gx++) {
      const id = (gz + n) * (2 * n + 1) + (gx + n);
      const h = (k: number) => hash01(id * 16 + k + 0x5f3759df);
      const x = gx * step + (h(1) - 0.5) * step * 0.8;
      const z = gz * step + (h(2) - 0.5) * step * 0.8;
      const reach = Math.max(Math.abs(x), Math.abs(z));
      if (reach < HALF_M + 5 || reach > FAR_FOREST_M) continue;
      if (h(3) < smoothstep(FAR_FOREST_M - 350, FAR_FOREST_M, reach)) continue; // ragged outer edge
      out.push({ x, z, y: outerHeightAt(x, z), radius: 5.2 + 2.6 * h(4), height: 13 + 7 * h(5), cell: id });
    }
  }
  return out;
}

/** Valley mist banks around the tile: centre, size and drift speed. */
export interface MistBank { x: number; y: number; z: number; size: number; speed: number; phase: number }
export function mistBanks(count = 14): MistBank[] {
  return Array.from({ length: count }, (_, k) => {
    const h = (i: number) => hash01(k * 97 + i * 13 + 4242);
    const angle = (k / count) * Math.PI * 2 + h(1) * 0.4;
    const dist = 1100 + h(2) * 2400;
    const x = Math.cos(angle) * dist, z = Math.sin(angle) * dist;
    return { x, z, y: outerHeightAt(x, z) + 40 + h(3) * 90, size: 520 + h(4) * 620, speed: 2 + h(5) * 4, phase: h(6) * Math.PI * 2 };
  });
}
