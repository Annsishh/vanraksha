import { bytesToBase64, base64ToBytes } from '../b64';

// ---------------------------------------------------------------------------
// Forest simulator — shared world model (dependency-free: imported by the API
// and by the 3D front end).
//
// One simulated 1.28 km tile = a 128 × 128 grid of 10 m cells, the same grid
// the real pipeline analyses (BAND_SIZE_PX). The forest at any date is the
// seeded starting forest plus every cut/fire/mine event up to that date, so a
// session only has to store its events.
//
// Coordinates: x metres east of the tile's west edge, y metres south of its
// north edge; cell (col, row) = (floor(x / 10), floor(y / 10)).
// ---------------------------------------------------------------------------

export const GRID = 128;
export const CELL_M = 10;
export const TILE_KM = (GRID * CELL_M) / 1000;
/** One cell is 10 m × 10 m = 0.01 ha. */
export const CELL_HA = (CELL_M * CELL_M) / 10_000;
export const CELLS = GRID * GRID;

export const COVER = {
  FOREST: 0,
  FELLED: 1,     // trees cut, stumps and slash left (logging)
  BARE: 2,       // excavated soil / rock (mining)
  PIT_WATER: 3,  // flooded mine pit
  BURNED: 4,     // fire scar
  ROAD: 5,       // compacted road / built surface
  GRASS: 6,      // natural glade (part of the starting forest)
} as const;
export type Cover = (typeof COVER)[keyof typeof COVER];
export const COVER_NAME: Record<Cover, string> = {
  0: 'forest', 1: 'felled', 2: 'bare', 3: 'pit_water', 4: 'burned', 5: 'road', 6: 'grass',
};

export type SimTool = 'clearfell' | 'chainsaw' | 'mining' | 'fire' | 'road';
export const SIM_TOOLS: SimTool[] = ['clearfell', 'chainsaw', 'mining', 'fire', 'road'];

/** A mine pit fills with water this many days after it is dug. */
export const MINING_FLOOD_DAYS = 15;
/** Days between satellite passes in the simulation (Sentinel-2 revisit). */
export const PASS_DAYS = 5;

export interface World {
  cover: Uint8Array;
  /** Canopy density 0–255 (0 where there are no trees). */
  canopy: Uint8Array;
  /** Sim day the cell last changed; -1 = never. */
  changedDay: Int16Array;
}

export interface SimEvent { day: number; tool: SimTool; cells: Uint32Array; }
/** Wire form: cells as base64 of little-endian uint32. */
export interface SimEventWire { day: number; tool: SimTool; cells: string; }

export const cellIndex = (col: number, row: number) => row * GRID + col;
export const isForest = (w: World, i: number) => w.cover[i] === COVER.FOREST;

// ── seeded randomness ────────────────────────────────────────────────────────
export function hashSeed(seed: string | number): number {
  const s = String(seed);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** mulberry32 — small, fast, good enough for terrain and speckle. */
export function rng(seed: string | number): () => number {
  let a = hashSeed(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Smooth value noise in [0, 1] on the grid (bilinear over a coarse random lattice). */
export function valueNoise(seed: string | number, lattice: number): Float32Array {
  const r = rng(seed);
  const L = lattice + 1;
  const knots = new Float32Array(L * L).map(() => r());
  const out = new Float32Array(CELLS);
  for (let row = 0; row < GRID; row++) {
    const fy = (row / (GRID - 1)) * lattice, y0 = Math.min(lattice - 1, Math.floor(fy)), ty = fy - y0;
    for (let col = 0; col < GRID; col++) {
      const fx = (col / (GRID - 1)) * lattice, x0 = Math.min(lattice - 1, Math.floor(fx)), tx = fx - x0;
      const a = knots[y0 * L + x0], b = knots[y0 * L + x0 + 1], c = knots[(y0 + 1) * L + x0], d = knots[(y0 + 1) * L + x0 + 1];
      out[row * GRID + col] = (a * (1 - tx) + b * tx) * (1 - ty) + (c * (1 - tx) + d * tx) * ty;
    }
  }
  return out;
}

/**
 * The starting forest: dense canopy with natural variation. Without a mask it
 * gets a few grassy glades; with `forestMask` (1 = forest, from the real tile's
 * Sentinel-2 NDVI) the real forest edges, rivers and clearings are used instead.
 */
export function makeWorld0(seed: string, forestMask?: Uint8Array): World {
  const cover = new Uint8Array(CELLS).fill(COVER.FOREST);
  const canopy = new Uint8Array(CELLS);
  const changedDay = new Int16Array(CELLS).fill(-1);
  const coarse = valueNoise(`${seed}:canopy1`, 6), fine = valueNoise(`${seed}:canopy2`, 20);
  for (let i = 0; i < CELLS; i++) canopy[i] = Math.round(170 + 85 * (0.65 * coarse[i] + 0.35 * fine[i]));
  if (forestMask) {
    for (let i = 0; i < CELLS; i++) if (!forestMask[i]) { cover[i] = COVER.GRASS; canopy[i] = 0; }
    return { cover, canopy, changedDay };
  }

  // 3–4 natural glades, kept away from the middle so the demo cut lands in closed forest
  const r = rng(`${seed}:glades`);
  const glades = 3 + Math.floor(r() * 2);
  for (let g = 0; g < glades; g++) {
    let cx = 0, cy = 0;
    do { cx = 10 + r() * (GRID - 20); cy = 10 + r() * (GRID - 20); } while (Math.hypot(cx - GRID / 2, cy - GRID / 2) < 30);
    const radius = 3 + r() * 3;
    for (let row = Math.floor(cy - radius); row <= Math.ceil(cy + radius); row++) {
      for (let col = Math.floor(cx - radius); col <= Math.ceil(cx + radius); col++) {
        if (row < 0 || col < 0 || row >= GRID || col >= GRID) continue;
        if (Math.hypot(col + 0.5 - cx, row + 0.5 - cy) <= radius) {
          const i = cellIndex(col, row);
          cover[i] = COVER.GRASS;
          canopy[i] = 0;
        }
      }
    }
  }
  return { cover, canopy, changedDay };
}

/** A 0/1 cell mask as base64 bits (16 384 cells → ~2.7 KB). */
export function encodeMask(mask: Uint8Array): string {
  const bytes = new Uint8Array(Math.ceil(mask.length / 8));
  for (let i = 0; i < mask.length; i++) if (mask[i]) bytes[i >> 3] |= 1 << (i & 7);
  return bytesToBase64(bytes);
}
export function decodeMask(b64: string, n = CELLS): Uint8Array {
  const bytes = base64ToBytes(b64);
  const mask = new Uint8Array(n);
  for (let i = 0; i < n; i++) mask[i] = (bytes[i >> 3] >> (i & 7)) & 1;
  return mask;
}

/** A session's starting forest (real-tile mask when it has one). */
export const world0Of = (s: { seed: string; forestMask?: string }): World =>
  makeWorld0(s.seed, s.forestMask ? decodeMask(s.forestMask) : undefined);

export const cloneWorld = (w: World): World => ({ cover: new Uint8Array(w.cover), canopy: new Uint8Array(w.canopy), changedDay: new Int16Array(w.changedDay) });

/** What a tool turns a cell into, or null when it has no effect there. */
export function toolResult(tool: SimTool, current: Cover): Cover | null {
  switch (tool) {
    case 'clearfell':
    case 'chainsaw': return current === COVER.FOREST ? COVER.FELLED : null;
    case 'fire': return current === COVER.FOREST || current === COVER.GRASS || current === COVER.FELLED ? COVER.BURNED : null;
    case 'mining': return current === COVER.PIT_WATER ? null : COVER.BARE;
    case 'road': return current === COVER.PIT_WATER ? null : COVER.ROAD;
  }
}

/** Applies one event in place. */
export function applyEvent(w: World, ev: SimEvent): void {
  for (const i of ev.cells) {
    if (i >= CELLS) continue;
    const next = toolResult(ev.tool, w.cover[i] as Cover);
    if (next == null) continue;
    w.cover[i] = next;
    w.canopy[i] = 0;
    w.changedDay[i] = ev.day;
  }
}

/** The forest on `day`: world0 plus every event up to and including that day. */
export function worldAt(world0: World, events: SimEvent[], day: number): World {
  const w = cloneWorld(world0);
  const ordered = events.map((e, k) => ({ e, k })).filter(({ e }) => e.day <= day)
    .sort((a, b) => a.e.day - b.e.day || a.k - b.k).map(({ e }) => e);
  for (const ev of ordered) applyEvent(w, ev);
  for (const ev of ordered) {
    if (ev.tool !== 'mining' || ev.day + MINING_FLOOD_DAYS > day) continue;
    for (const i of ev.cells) {
      if (i < CELLS && w.cover[i] === COVER.BARE && w.changedDay[i] === ev.day) w.cover[i] = COVER.PIT_WATER;
    }
  }
  return w;
}

export interface LossHa { total: number; byType: { felled: number; bare: number; burned: number; road: number; water: number } }

/** Forest (in world0) that is no longer forest in `w`, in hectares, by what replaced it. */
export function lossHa(world0: World, w: World): LossHa {
  const byType = { felled: 0, bare: 0, burned: 0, road: 0, water: 0 };
  let total = 0;
  for (let i = 0; i < CELLS; i++) {
    if (world0.cover[i] !== COVER.FOREST || w.cover[i] === COVER.FOREST) continue;
    total += CELL_HA;
    const c = w.cover[i];
    if (c === COVER.FELLED) byType.felled += CELL_HA;
    else if (c === COVER.BARE) byType.bare += CELL_HA;
    else if (c === COVER.BURNED) byType.burned += CELL_HA;
    else if (c === COVER.ROAD) byType.road += CELL_HA;
    else if (c === COVER.PIT_WATER) byType.water += CELL_HA;
  }
  return { total, byType };
}

/** Cells whose centres lie within `radiusM` of (x, y) metres, plus the cell under the point. */
export function cellsInCircle(xM: number, yM: number, radiusM: number): number[] {
  const out: number[] = [];
  const r = Math.max(0, radiusM);
  const c0 = Math.max(0, Math.floor((xM - r) / CELL_M)), c1 = Math.min(GRID - 1, Math.floor((xM + r) / CELL_M));
  const r0 = Math.max(0, Math.floor((yM - r) / CELL_M)), r1 = Math.min(GRID - 1, Math.floor((yM + r) / CELL_M));
  const under = xM >= 0 && yM >= 0 && xM < GRID * CELL_M && yM < GRID * CELL_M ? cellIndex(Math.floor(xM / CELL_M), Math.floor(yM / CELL_M)) : -1;
  for (let row = r0; row <= r1; row++) {
    for (let col = c0; col <= c1; col++) {
      const dx = (col + 0.5) * CELL_M - xM, dy = (row + 0.5) * CELL_M - yM;
      const i = cellIndex(col, row);
      if (dx * dx + dy * dy <= r * r || i === under) out.push(i);
    }
  }
  return out;
}

// ── wire format ──────────────────────────────────────────────────────────────
export function encodeCells(cells: Uint32Array | number[]): string {
  const arr = cells instanceof Uint32Array ? cells : Uint32Array.from(cells);
  const bytes = new Uint8Array(arr.length * 4);
  const view = new DataView(bytes.buffer);
  arr.forEach((v, k) => view.setUint32(k * 4, v, true));
  return bytesToBase64(bytes);
}

export function decodeCells(b64: string): Uint32Array {
  const bytes = base64ToBytes(b64);
  if (bytes.length % 4) throw new Error('cells must be base64 of uint32 values');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Uint32Array(bytes.length / 4);
  for (let k = 0; k < out.length; k++) out[k] = view.getUint32(k * 4, true);
  return out;
}

export const toWireEvent = (e: SimEvent): SimEventWire => ({ day: e.day, tool: e.tool, cells: encodeCells(e.cells) });

/** Parses and validates an event from the API; throws a readable error. */
export function fromWireEvent(w: SimEventWire): SimEvent {
  if (!SIM_TOOLS.includes(w?.tool)) throw new Error(`tool must be one of ${SIM_TOOLS.join(', ')}`);
  const day = Number(w.day);
  if (!Number.isInteger(day) || day < 0 || day > 30000) throw new Error('day must be a whole number of days ≥ 0');
  const cells = decodeCells(String(w.cells ?? ''));
  if (cells.length > CELLS) throw new Error('too many cells');
  if (cells.some((c) => c >= CELLS)) throw new Error('cell index outside the 128 × 128 grid');
  return { day, tool: w.tool, cells };
}

/** Calendar date (YYYY-MM-DD, UTC) of a sim day. */
export function simDate(startDate: string, day: number): string {
  return new Date(Date.parse(`${startDate}T00:00:00Z`) + day * 86400e3).toISOString().slice(0, 10);
}

// ── API contract (shared by backend/sim/routes.ts and src/sim) ─────────────────
export interface SimProtectedArea { name: string; kind: string; strict: boolean; }

export interface SimPassSummary {
  day: number;
  date: string;
  status: 'done' | 'failed';
  error?: string;
  cloudy?: boolean;
  priority: string | null;
  priorityReasons: string[];
  drivers: { type: string; label: string; areaHa: number; confidence: string }[];
  legal: { verdict: string; headline: string } | null;
  confidence: { score: number; confirmation: string; signals: string[] } | null;
  /** What the pipeline measured. */
  lostHa: number;
  recentLostHa: number | null;
  radarLossHa: number | null;
  co2Tonnes: number | null;
  /** Ground truth from the model at the pass date (for the HUD). */
  canopyLostHa: number;
  /** Alert events raised by the scan (deliveries arrive later over the live stream). */
  alerts: { id: string; type: string; severity: string; title: string }[];
}

export interface SimSessionInfo {
  id: string;
  aoi_id: string;
  name: string;
  seed: string;
  coords: { lat: number; lng: number };
  /** Calendar date of sim day 0. */
  startDate: string;
  /** Day of the last satellite pass (cuts made now happen on clockDay + 1). */
  clockDay: number;
  events: SimEventWire[];
  protectedAreas: SimProtectedArea[];
  passes: SimPassSummary[];
  createdAt: string;
  /** Real-tile forest mask (base64 bits, 1 = forest) when seeded from Sentinel-2. */
  forestMask?: string;
  /** The real Sentinel-2 image the forest was seeded from. */
  realTile?: { date: string; sceneId: string; forestShare: number };
  /** Why the real tile wasn't used (synthetic forest instead). */
  seedNote?: string;
}

export interface SimCreateRequest { name?: string; lat?: number; lng?: number; seedFromReal?: boolean; }
export interface SimEventsRequest { tool: SimTool; cells: string; }
export interface SimPassRequest { cloudy?: boolean; }
