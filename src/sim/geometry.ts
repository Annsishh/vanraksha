import { CELL_M, CELLS, COVER, GRID, hashSeed, type Cover, type World } from '../../backend/sim/model';

// ---------------------------------------------------------------------------
// Pure scene maths for the 3D simulator (no three.js here, so it is testable
// in Node). One scene unit = 1 metre; the 1.28 km tile is centred on the
// origin with +x east and +z south, so model cell (col, row) sits at
//   x = (col + 0.5) · 10 − 640,  z = (row + 0.5) · 10 − 640.
// ---------------------------------------------------------------------------

export const HALF_M = (GRID * CELL_M) / 2;
/** Height of the gentle hills (m). */
export const RELIEF_M = 18;

export function cellCenter(i: number): { x: number; z: number } {
  const col = i % GRID, row = Math.floor(i / GRID);
  return { x: (col + 0.5) * CELL_M - HALF_M, z: (row + 0.5) * CELL_M - HALF_M };
}

/** Scene position → model metres (x east of the west edge, y south of the north edge). */
export const sceneToModel = (x: number, z: number) => ({ xM: x + HALF_M, yM: z + HALF_M });
export const modelToScene = (xM: number, yM: number) => ({ x: xM - HALF_M, z: yM - HALF_M });

/** Cell under a scene position, or -1 off the tile. */
export function cellAtScene(x: number, z: number): number {
  const col = Math.floor((x + HALF_M) / CELL_M), row = Math.floor((z + HALF_M) / CELL_M);
  return col < 0 || row < 0 || col >= GRID || row >= GRID ? -1 : row * GRID + col;
}

/** Ground height (m): a few long, low waves — rolling Western Ghats foothills. */
export function heightAt(x: number, z: number): number {
  return RELIEF_M * (
    0.5 * Math.sin(x / 180 + 0.7) * Math.cos(z / 220 - 0.3)
    + 0.3 * Math.sin((x + z) / 130)
    + 0.2 * Math.cos((x - 2 * z) / 260)
  );
}

/** Integer hash → [0, 1). Cheap and stable, so each tree keeps its shape between renders. */
export function hash01(n: number): number {
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  n = Math.imul(n ^ (n >>> 16), 0x45d9f3b);
  n ^= n >>> 16;
  return (n >>> 0) / 4294967296;
}

export interface TreeSpot {
  cell: number;
  x: number; y: number; z: number;
  /** Size relative to a typical tree (canopy density and a little randomness). */
  scale: number;
  rotation: number;
  /** 0–1: pointed crown, 2: round crown. */
  variant: number;
}

/** One tree per forest cell of `world`, jittered inside its cell and standing on the ground. */
export function treeLayout(world: World, seed: string): TreeSpot[] {
  const s = hashSeed(seed);
  const out: TreeSpot[] = [];
  for (let i = 0; i < CELLS; i++) {
    if (world.cover[i] !== COVER.FOREST) continue;
    const h = (k: number) => hash01(s ^ (i * 8 + k) * 2654435761);
    const c = cellCenter(i);
    const x = c.x + (h(1) - 0.5) * CELL_M * 0.7;
    const z = c.z + (h(2) - 0.5) * CELL_M * 0.7;
    out.push({
      cell: i, x, z, y: heightAt(x, z),
      scale: 0.7 + 0.5 * (world.canopy[i] / 255) * (0.8 + 0.4 * h(3)),
      rotation: h(4) * Math.PI * 2,
      variant: Math.floor(h(5) * 3),
    });
  }
  return out;
}

/** Ground colour under the trees, per cover type. */
export const GROUND_RGB: Record<Cover, [number, number, number]> = {
  [COVER.FOREST]: [36, 62, 30],
  [COVER.FELLED]: [118, 92, 58],
  [COVER.BARE]: [176, 132, 92],
  [COVER.PIT_WATER]: [44, 78, 98],
  [COVER.BURNED]: [42, 36, 31],
  [COVER.ROAD]: [186, 176, 160],
  [COVER.GRASS]: [150, 142, 92],
};

/** RGBA pixels (one per cell, row 0 = north) for the ground texture. */
export function groundPixels(world: World): Uint8ClampedArray {
  const px = new Uint8ClampedArray(CELLS * 4);
  for (let i = 0; i < CELLS; i++) {
    const [r, g, b] = GROUND_RGB[world.cover[i] as Cover] ?? GROUND_RGB[COVER.FOREST];
    px[i * 4] = r; px[i * 4 + 1] = g; px[i * 4 + 2] = b; px[i * 4 + 3] = 255;
  }
  return px;
}
