import { deflateSync, inflateSync } from 'zlib';
import { PNG } from 'pngjs';
import { NOT_SCORED } from './rules';
import type { PartGrid } from './score';

// ---------------------------------------------------------------------------
// A part's grid as stored in Redis (deflated, ~5 bytes a cell before
// compression; never archived in Postgres: it is recomputed from satellite
// data) and as the heat-map picture the dashboard lays over the map.
// ---------------------------------------------------------------------------

const VERSION = 1;

export function encodeGrid(g: PartGrid): string {
  const n = g.width * g.height;
  const buf = Buffer.alloc(5 + 5 * n);
  buf.writeUInt8(VERSION, 0);
  buf.writeUInt16LE(g.width, 1);
  buf.writeUInt16LE(g.height, 3);
  let o = 5;
  for (const a of [g.score, g.flags, g.waterDm, g.canopy, g.accessHm]) { buf.set(a, o); o += n; }
  return deflateSync(buf).toString('base64');
}

export function decodeGrid(b64: string): PartGrid {
  const buf = inflateSync(Buffer.from(b64, 'base64'));
  if (buf.readUInt8(0) !== VERSION) throw new Error('Unknown risk grid version');
  const width = buf.readUInt16LE(1), height = buf.readUInt16LE(3);
  const n = width * height;
  if (buf.length !== 5 + 5 * n) throw new Error('Risk grid is truncated');
  const take = (k: number) => new Uint8Array(buf.subarray(5 + k * n, 5 + (k + 1) * n));
  return { width, height, score: take(0), flags: take(1), waterDm: take(2), canopy: take(3), accessHm: take(4) };
}

/** Colour for each points value (RGBA): faint green for 0 up to deep red for 100. */
const PALETTE: [number, [number, number, number, number]][] = [
  [100, [153, 27, 27, 235]],
  [80, [220, 38, 38, 210]],
  [70, [239, 68, 68, 175]],
  [60, [249, 115, 22, 150]],
  [50, [249, 115, 22, 120]],
  [40, [234, 179, 8, 100]],
  [30, [234, 179, 8, 80]],
  [20, [132, 204, 22, 55]],
  [0, [34, 197, 94, 28]],
];

export function colourFor(points: number): [number, number, number, number] {
  for (const [min, rgba] of PALETTE) if (points >= min) return rgba;
  return PALETTE[PALETTE.length - 1][1];
}

/** PNG of a part's points; cells not scored are transparent. `top` (optional) outlines the top-1 % cells in white. */
export function renderHeatmap(g: PartGrid, top?: Uint8Array | null): Buffer {
  const png = new PNG({ width: g.width, height: g.height });
  for (let i = 0; i < g.score.length; i++) {
    const s = g.score[i];
    const o = i * 4;
    if (s === NOT_SCORED) { png.data[o + 3] = 0; continue; }
    const [r, gg, b, a] = top?.[i] ? [255, 255, 255, 235] as const : colourFor(s);
    png.data[o] = r; png.data[o + 1] = gg; png.data[o + 2] = b; png.data[o + 3] = a;
  }
  return PNG.sync.write(png);
}
