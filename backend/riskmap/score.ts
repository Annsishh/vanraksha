import { esaKind } from '../sources/landcover';
import { edt } from './grid';
import { LOW_POCKET, LOW_VALLEY, lowGround, terrainStreams } from './terrain';
import {
  ACCESS_KINDS, FLAG, NOT_SCORED, RISK_RULES, accessKindOf, canopyFromNdvi, cellPoints, reasonsText,
  type AccessKind, type CellFacts,
} from './rules';

// ---------------------------------------------------------------------------
// Turns one part's layers (fetched with a 3 km margin) into its 30 m grid:
// points (0–100, or NOT_SCORED) and the facts behind them, five bytes a cell.
// Pure (no network), so the rules can be tested on made-up landscapes.
// ---------------------------------------------------------------------------

/** Everything on the padded grid (part + margin), except `outline` (part only). */
export interface PartLayers {
  width: number;
  height: number;
  pad: number;
  innerWidth: number;
  innerHeight: number;
  /** Elevation (m) and where it's known. */
  z: Float32Array;
  demValid: Uint8Array;
  /** ESA WorldCover class per cell (0 = unknown). */
  cover: Uint8Array;
  /** Sentinel-2 NDVI and NDWI, and where the view was clear; null = no usable scene. */
  ndvi: Float32Array | null;
  ndwi: Float32Array | null;
  clear: Uint8Array | null;
  /** OpenStreetMap roads/tracks and villages drawn on the grid; null = Overpass unavailable. */
  roads: Uint8Array | null;
  villages: Uint8Array | null;
  /** 1 = inside the forest (part grid, not padded). */
  outline: Uint8Array;
}

/** One part's result, part grid only (row 0 = north). */
export interface PartGrid {
  width: number;
  height: number;
  /** 0–100, NOT_SCORED (255) outside the forest or on fields, villages, water, rock. */
  score: Uint8Array;
  flags: Uint8Array;
  /** Distance to water in 10 m steps (255 = none within 2.5 km / unknown). */
  waterDm: Uint8Array;
  /** Canopy % (255 = no clear view). */
  canopy: Uint8Array;
  /** Distance to the forest edge, a road or a village in 50 m steps (255 = none within reach). */
  accessHm: Uint8Array;
}

const UNKNOWN = 255;
const inf = (n: number) => new Float32Array(n).fill(Infinity);

export function scorePart(L: PartLayers, cellM: number = RISK_RULES.cellM): PartGrid {
  const { width: w, height: h, pad, innerWidth: W, innerHeight: H } = L;
  const n = w * h;
  const low = lowGround(L.z, L.demValid, w, h, cellM);
  const streams = terrainStreams(L.z, L.demValid, w, h, cellM);

  const openWater = new Uint8Array(n);
  if (L.ndwi && L.clear) for (let i = 0; i < n; i++) if (L.clear[i] && L.ndwi[i] > RISK_RULES.water.ndwiMin) openWater[i] = 1;
  // Fields and buildings mark the forest edge (where people walk in); rock and water don't
  const edge = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (esaKind(L.cover[i]) === 'agri_urban') edge[i] = 1;

  const dOpen = edt(openWater, w, h), dStream = edt(streams, w, h);
  const dEdge = edt(edge, w, h);
  const dRoad = L.roads ? edt(L.roads, w, h) : inf(n);
  const dVillage = L.villages ? edt(L.villages, w, h) : inf(n);

  const N = W * H;
  const g: PartGrid = {
    width: W, height: H,
    score: new Uint8Array(N).fill(NOT_SCORED), flags: new Uint8Array(N),
    waterDm: new Uint8Array(N).fill(UNKNOWN), canopy: new Uint8Array(N).fill(UNKNOWN), accessHm: new Uint8Array(N).fill(UNKNOWN),
  };
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const i = r * W + c, p = (r + pad) * w + (c + pad);
      if (!L.outline[i] || !L.demValid[p]) continue;
      const kind = esaKind(L.cover[p]);
      if (kind !== 'forest' && kind !== 'natural') continue;
      const tree = kind === 'forest';
      const clear = !!(L.clear?.[p] && L.ndvi);
      const canopyPct = clear ? canopyFromNdvi(L.ndvi![p]) : null;

      const water = Math.min(dOpen[p], dStream[p]);
      const waterM = Number.isFinite(water) ? water * cellM : null;
      const access = [dEdge[p], dRoad[p], dVillage[p]];
      let ak = -1;
      for (let k = 0; k < 3; k++) if (Number.isFinite(access[k]) && (ak < 0 || access[k] < access[ak])) ak = k;
      const accessM = ak >= 0 ? access[ak] * cellM : null;

      const facts: CellFacts = {
        lowGround: low[p] === LOW_VALLEY ? 'valley' : low[p] === LOW_POCKET ? 'pocket' : null,
        waterM, canopyPct, tree, accessM,
      };
      g.score[i] = cellPoints(facts);
      let flags = 0;
      if (facts.lowGround === 'valley') flags |= FLAG.valley;
      if (facts.lowGround === 'pocket') flags |= FLAG.pocket;
      if (waterM !== null) flags |= dOpen[p] <= dStream[p] ? FLAG.waterNdwi : FLAG.waterTerrain;
      if (tree) flags |= FLAG.tree;
      if (clear) flags |= FLAG.clear;
      if (ak >= 0) flags |= (ak + 1) << FLAG.accessShift;
      g.flags[i] = flags;
      if (waterM !== null) g.waterDm[i] = Math.min(254, Math.round(waterM / 10));
      if (canopyPct !== null) g.canopy[i] = canopyPct;
      if (accessM !== null) g.accessHm[i] = Math.min(254, Math.round(accessM / 50));
    }
  }
  return g;
}

export interface DecodedCell extends CellFacts {
  points: number;
  waterSource: 'ndwi' | 'terrain' | null;
  accessKind: AccessKind | null;
  clear: boolean;
}

/** The facts behind one stored cell (distances rounded to the stored steps). */
export function cellAt(g: PartGrid, i: number): DecodedCell | null {
  if (g.score[i] === NOT_SCORED) return null;
  const f = g.flags[i];
  return {
    points: g.score[i],
    lowGround: f & FLAG.valley ? 'valley' : f & FLAG.pocket ? 'pocket' : null,
    waterM: g.waterDm[i] === UNKNOWN ? null : g.waterDm[i] * 10,
    waterSource: f & FLAG.waterNdwi ? 'ndwi' : f & FLAG.waterTerrain ? 'terrain' : null,
    canopyPct: g.canopy[i] === UNKNOWN ? null : g.canopy[i],
    tree: !!(f & FLAG.tree),
    clear: !!(f & FLAG.clear),
    accessM: g.accessHm[i] === UNKNOWN ? null : g.accessHm[i] * 50,
    accessKind: accessKindOf(f),
  };
}

export const cellReasons = (c: DecodedCell) => reasonsText(c);

export function gridStats(g: PartGrid): { scored: number; target: number; clearShare: number } {
  let scored = 0, target = 0, clear = 0;
  for (let i = 0; i < g.score.length; i++) {
    if (g.score[i] === NOT_SCORED) continue;
    scored++;
    if (g.score[i] >= RISK_RULES.targetPoints) target++;
    if (g.flags[i] & FLAG.clear) clear++;
  }
  return { scored, target, clearShare: scored ? clear / scored : 0 };
}

export { ACCESS_KINDS };
