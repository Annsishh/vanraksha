import type { Store } from '../store';
import { components8 } from './grid';
import { decodeGrid } from './codec';
import { cellAt, cellReasons, type PartGrid } from './score';
import { cellCentre, cellCoords } from './plan';
import { NOT_SCORED, RISK_RULES } from './rules';
import {
  metresBetween, type LatLng, type RiskForest, type RiskPartPlan, type RiskPartState, type RiskRanking, type RiskSpot, type RiskTrigger,
} from './model';

// ---------------------------------------------------------------------------
// Tonight's list: the top 1 % of a forest's scored cells ("top 1 % always":
// even when some of them have fewer than 80 points), grouped into spots of
// touching cells. Each forest is ranked on its own, so a big forest never
// crowds a small one out of the evening list.
//
// Points come in steps of 10, so many cells tie at the cut-off. Ties go to
// cells within 500 m of a night-fire or radar trigger (last 7 days), then to
// the ranges of the blueprint's step 1: water 100–500 m away (camps sit near
// water, not in the stream bed), then 2–5 km from where people enter (the
// usual walking radius), then denser canopy.
// ---------------------------------------------------------------------------

export const TRIGGER_TIE_M = 500;
export const TRIGGER_TIE_DAYS = 7;
export const CELL_HA = (RISK_RULES.cellM * RISK_RULES.cellM) / 10_000;

export const gridKey = (partId: string) => `grid:${partId}`;
export const rankingKey = (forestId: string) => `ranking:${forestId}`;
export const briefKey = (date: string, forestId: string) => `brief:${date}:${forestId}`;

export interface LoadedPart { plan: RiskPartPlan; grid: PartGrid }
export interface RankResult { ranking: RiskRanking; masks: Map<string, Uint8Array> }

/** Blueprint step 1: camps are 100–500 m from water, 2–5 km from where poachers entered the forest. */
export const CAMP_WATER_M: [number, number] = [100, 500];
export const WALK_ACCESS_M: [number, number] = [2000, 5000];

interface Cand { part: number; i: number; score: number; trig: number; camp: number; walk: number; canopy: number }

/** Better first: points, near a trigger, camp distance from water, walking distance from access, denser canopy, then a fixed order. */
const order = (a: Cand, b: Cand) =>
  b.score - a.score || b.trig - a.trig || b.camp - a.camp || b.walk - a.walk || b.canopy - a.canopy || a.part - b.part || a.i - b.i;

const within = (v: number, [lo, hi]: [number, number]) => (v >= lo && v <= hi ? 1 : 0);

export function rankForest(
  forest: Pick<RiskForest, 'id' | 'parts' | 'spotLimit' | 'spotLevels'>,
  parts: LoadedPart[],
  triggers: RiskTrigger[],
  opts: { topShare: number; now: Date },
): RankResult {
  const cellM = RISK_RULES.cellM;
  const since = opts.now.getTime() - TRIGGER_TIE_DAYS * 86400e3;
  const recent = triggers.filter((t) => t.forestId === forest.id && Date.parse(t.at) >= since);
  const trigCells = parts.map((p) => recent.map((t) => cellCoords(p.plan, t.coords)));
  const nearTrigger = (pi: number, i: number) => {
    const w = parts[pi].plan.width, col = i % w, row = (i - col) / w;
    for (const t of trigCells[pi]) if (Math.hypot(col + 0.5 - t.col, row + 0.5 - t.row) * cellM <= TRIGGER_TIE_M) return 1;
    return 0;
  };
  const cand = (pi: number, i: number): Cand => {
    const g = parts[pi].grid;
    return {
      part: pi, i, score: g.score[i], trig: nearTrigger(pi, i),
      camp: g.waterDm[i] === 255 ? 0 : within(g.waterDm[i] * 10, CAMP_WATER_M),
      walk: g.accessHm[i] === 255 ? 0 : within(g.accessHm[i] * 50, WALK_ACCESS_M),
      canopy: g.canopy[i] === 255 ? -1 : g.canopy[i],
    };
  };

  // How many cells, and the lowest points that still make the top share
  const hist = new Array<number>(101).fill(0);
  let scored = 0, target = 0;
  for (const { grid } of parts) {
    for (let i = 0; i < grid.score.length; i++) {
      const s = grid.score[i];
      if (s === NOT_SCORED) continue;
      hist[s]++; scored++;
      if (s >= RISK_RULES.targetPoints) target++;
    }
  }
  const top = scored ? Math.max(1, Math.ceil(scored * opts.topShare)) : 0;
  let cutoff = 0, above = 0;
  for (let s = 100, cum = 0; top && s >= 0; s--) {
    if (cum + hist[s] >= top) { cutoff = s; above = cum; break; }
    cum += hist[s];
  }

  const masks = new Map<string, Uint8Array>(parts.map((p) => [p.plan.id, new Uint8Array(p.plan.width * p.plan.height)]));
  const atCutoff: Cand[] = [];
  parts.forEach((p, pi) => {
    const mask = masks.get(p.plan.id)!;
    for (let i = 0; i < p.grid.score.length; i++) {
      const s = p.grid.score[i];
      if (s === NOT_SCORED || !top) continue;
      if (s > cutoff) mask[i] = 1;
      else if (s === cutoff) atCutoff.push(cand(pi, i));
    }
  });
  atCutoff.sort(order);
  for (const c of atCutoff.slice(0, Math.max(0, top - above))) masks.get(parts[c.part].plan.id)![c.i] = 1;

  // Spots: touching chosen cells, one coordinate each (their best cell, so always inside the spot)
  const spots: { spot: RiskSpot; best: Cand }[] = [];
  parts.forEach((p, pi) => {
    const { width: w, height: h } = p.plan;
    const { labels, count } = components8(masks.get(p.plan.id)!, w, h);
    if (!count) return;
    const best: (Cand | null)[] = new Array(count + 1).fill(null);
    const cells = new Array<number>(count + 1).fill(0);
    const ext = Array.from({ length: count + 1 }, () => ({ c0: Infinity, c1: -Infinity, r0: Infinity, r1: -Infinity }));
    for (let i = 0; i < labels.length; i++) {
      const l = labels[i];
      if (!l) continue;
      cells[l]++;
      const col = i % w, row = (i - col) / w, e = ext[l];
      if (col < e.c0) e.c0 = col; if (col > e.c1) e.c1 = col; if (row < e.r0) e.r0 = row; if (row > e.r1) e.r1 = row;
      const c = cand(pi, i);
      if (!best[l] || order(c, best[l]!) < 0) best[l] = c;
    }
    const dLng = (p.plan.bbox.maxLng - p.plan.bbox.minLng) / w, dLat = (p.plan.bbox.maxLat - p.plan.bbox.minLat) / h;
    for (let l = 1; l <= count; l++) {
      const b = best[l]!;
      const facts = cellAt(p.grid, b.i)!;
      const at = cellCentre(p.plan, b.i);
      const e = ext[l];
      const box = {
        minLng: p.plan.bbox.minLng + e.c0 * dLng, maxLng: p.plan.bbox.minLng + (e.c1 + 1) * dLng,
        maxLat: p.plan.bbox.maxLat - e.r0 * dLat, minLat: p.plan.bbox.maxLat - (e.r1 + 1) * dLat,
      };
      const triggerIds = recent.filter((t) => {
        const q = { lat: Math.min(box.maxLat, Math.max(box.minLat, t.coords.lat)), lng: Math.min(box.maxLng, Math.max(box.minLng, t.coords.lng)) };
        return metresBetween(t.coords, q) <= TRIGGER_TIE_M;
      }).map((t) => t.id);
      spots.push({
        best: b,
        spot: {
          id: `${p.plan.id}_${b.i}`, rank: 0, forestId: forest.id, partId: p.plan.id,
          lat: Number(at.lat.toFixed(6)), lng: Number(at.lng.toFixed(6)),
          points: facts.points, target: facts.points >= RISK_RULES.targetPoints,
          cells: cells[l], areaHa: Number((cells[l] * CELL_HA).toFixed(2)),
          lowGround: facts.lowGround, waterM: facts.waterM, waterSource: facts.waterSource,
          canopyPct: facts.canopyPct, tree: facts.tree, accessM: facts.accessM, accessKind: facts.accessKind,
          reasons: cellReasons(facts), triggerIds,
        },
      });
    }
  });
  spots.sort((a, b) => b.best.score - a.best.score || b.best.trig - a.best.trig || b.spot.cells - a.spot.cells || order(a.best, b.best));
  spots.forEach((s, k) => { s.spot.rank = k + 1; });
  if (forest.spotLimit && forest.spotLimit > 0) spots.splice(forest.spotLimit);
  if (forest.spotLevels && forest.spotLevels > 0) {
    spots.splice(0, spots.length, ...levelSpots(forest.id, parts, cand, forest.spotLevels));
  }

  return {
    masks,
    ranking: {
      forestId: forest.id, at: opts.now.toISOString(),
      scored, top, cutoff, target, partsReady: parts.length, partsTotal: forest.parts.length,
      spots: spots.map((s) => s.spot),
    },
  };
}

/** The nearest top-1 % cell within `maxM` of a point, or null. */
export function nearestTopCell(parts: LoadedPart[], masks: Map<string, Uint8Array>, p: LatLng, maxM: number):
  { lat: number; lng: number; distanceM: number; points: number } | null {
  let best: { lat: number; lng: number; distanceM: number; points: number } | null = null;
  const r = Math.ceil(maxM / RISK_RULES.cellM) + 1;
  for (const part of parts) {
    const mask = masks.get(part.plan.id);
    if (!mask) continue;
    const { width: w, height: h } = part.plan;
    const { col, row } = cellCoords(part.plan, p);
    if (col < -r || row < -r || col > w + r || row > h + r) continue;
    const c0 = Math.floor(col), r0 = Math.floor(row);
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        const x = c0 + dx, y = r0 + dy;
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = y * w + x;
        if (!mask[i]) continue;
        const c = cellCentre(part.plan, i);
        const d = metresBetween(p, c);
        if (d <= maxM && (!best || d < best.distanceM)) best = { lat: c.lat, lng: c.lng, distanceM: Math.round(d), points: part.grid.score[i] };
      }
    }
  }
  return best;
}

/** Every mapped part of a forest with its grid (a part being re-mapped keeps its last grid). */
export async function loadForestParts(store: Store, forest: RiskForest): Promise<{ parts: LoadedPart[]; states: Map<string, RiskPartState> }> {
  const states = new Map((await store.listRiskParts()).filter((s) => s.forestId === forest.id).map((s) => [s.id, s]));
  const parts: LoadedPart[] = [];
  for (const plan of forest.parts) {
    const b64 = await store.getRiskBlob(gridKey(plan.id));
    if (!b64) continue;
    try {
      const grid = decodeGrid(b64);
      if (grid.width === plan.width && grid.height === plan.height) parts.push({ plan, grid });
    } catch { /* a broken grid is re-mapped by the next sweep */ }
  }
  return { parts, states };
}

/** Ranks a forest from what is stored and saves the result. Null for a removed or unknown forest. */
export async function rankAndStore(store: Store, forestId: string, opts: { topShare: number; now: Date }): Promise<(RankResult & { parts: LoadedPart[] }) | null> {
  const forest = await store.getRiskForest(forestId);
  if (!forest || forest.removedAt) return null;
  const { parts } = await loadForestParts(store, forest);
  const since = new Date(opts.now.getTime() - TRIGGER_TIE_DAYS * 86400e3).toISOString();
  const triggers = await store.listRiskTriggers(since);
  const result = rankForest(forest, parts, triggers, opts);
  await store.setRiskBlob(rankingKey(forestId), JSON.stringify(result.ranking));
  return { ...result, parts };
}

export async function storedRanking(store: Store, forestId: string): Promise<RiskRanking | null> {
  const raw = await store.getRiskBlob(rankingKey(forestId));
  if (!raw) return null;
  try { return JSON.parse(raw) as RiskRanking; } catch { return null; }
}

/** Spots this far apart at least (when the forest allows it), so the level spots aren't neighbours. */
export const LEVEL_SPOT_GAP_M = 1000;
/** A level spot's area: same-points cells within this many cells (240 m) of its centre. */
export const LEVEL_SPOT_RADIUS = 8;

/**
 * One real spot per points level, highest first (100, 80, 70, 60, 50…): the
 * best cell at each level (same tie-break as the list), with the touching
 * cells of the same points as its area. Used where a forest is set to show
 * its range of risk rather than only its top cells.
 */
function levelSpots(forestId: string, parts: LoadedPart[], cand: (pi: number, i: number) => Cand, count: number): { spot: RiskSpot; best: Cand }[] {
  const byLevel = new Map<number, Cand[]>();
  parts.forEach((p, pi) => {
    for (let i = 0; i < p.grid.score.length; i++) {
      const s = p.grid.score[i];
      if (s === NOT_SCORED || s === 0) continue;
      if (!byLevel.has(s)) byLevel.set(s, []);
      byLevel.get(s)!.push(cand(pi, i));
    }
  });
  const levels = [...byLevel.keys()].sort((a, b) => b - a).slice(0, count);
  const out: { spot: RiskSpot; best: Cand }[] = [];
  /** The touching cells with the same points, within LEVEL_SPOT_RADIUS cells of the start (a spot, not a whole valley). */
  const patch = (c: Cand, level: number) => {
    const p = parts[c.part], { width: w, height: h } = p.plan;
    const x0 = c.i % w, y0 = (c.i - x0) / w;
    const seen = new Set<number>([c.i]);
    const stack = [c.i];
    while (stack.length) {
      const k = stack.pop()!;
      const x = k % w, y = (k - x) / w;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h || Math.hypot(xx - x0, yy - y0) > LEVEL_SPOT_RADIUS) continue;
        const j = yy * w + xx;
        if (!seen.has(j) && p.grid.score[j] === level) { seen.add(j); stack.push(j); }
      }
    }
    return seen.size;
  };
  for (const level of levels) {
    const list = byLevel.get(level)!.sort(order);
    const far = (c: Cand) => out.every((o) => metresBetween(cellCentre(parts[c.part].plan, c.i), o.spot) >= LEVEL_SPOT_GAP_M);
    // Among the best far-apart candidates, take the one that sits in a real patch (not a lone cell)
    let b = list.find(far) ?? list[0], size = patch(b, level);
    for (const c of list.filter(far).slice(0, 300)) {
      const n = patch(c, level);
      if (n > size) { b = c; size = n; }
    }
    const p = parts[b.part];
    const seen = { size };
    const facts = cellAt(p.grid, b.i)!;
    const at = cellCentre(p.plan, b.i);
    out.push({
      best: b,
      spot: {
        id: `${p.plan.id}_${b.i}`, rank: out.length + 1, forestId, partId: p.plan.id,
        lat: Number(at.lat.toFixed(6)), lng: Number(at.lng.toFixed(6)),
        points: facts.points, target: facts.points >= RISK_RULES.targetPoints,
        cells: seen.size, areaHa: Number((seen.size * CELL_HA).toFixed(2)),
        lowGround: facts.lowGround, waterM: facts.waterM, waterSource: facts.waterSource,
        canopyPct: facts.canopyPct, tree: facts.tree, accessM: facts.accessM, accessKind: facts.accessKind,
        reasons: cellReasons(facts), triggerIds: [],
      },
    });
  }
  return out;
}
