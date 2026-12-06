import { describe, it, expect } from 'vitest';
import { MemoryStore } from '../backend/store';
import { PART_CELLS, boxSizeKm, cellCentre, cellCoords, paddedGrid, partOutline, planForest } from '../backend/riskmap/plan';
import { encodeGrid } from '../backend/riskmap/codec';
import { gridKey, nearestTopCell, rankAndStore, rankForest, storedRanking, type LoadedPart } from '../backend/riskmap/rank';
import { NOT_SCORED, FLAG } from '../backend/riskmap/rules';
import type { PartGrid } from '../backend/riskmap/score';
import type { RiskForest, RiskPartPlan, RiskTrigger } from '../backend/riskmap/model';

// Tonight's list: "top 1 % always" per forest, ties broken by alerts and the
// blueprint's camp ranges, grouped into spots with one coordinate each.

const NOW = new Date('2026-12-06T12:00:00Z');
// Bandipur, Karnataka: a 10 × 10 km box
const C = { lat: 11.66, lng: 76.63 };
const dLat = 5 / 111, dLng = 5 / (111.32 * Math.cos((C.lat * Math.PI) / 180));
const BOX = { minLat: C.lat - dLat, maxLat: C.lat + dLat, minLng: C.lng - dLng, maxLng: C.lng + dLng };

describe('splitting a forest into parts', () => {
  it('maps a 10 × 10 km box as one part of 30 m cells (no thin slivers)', () => {
    const p = planForest({ id: 'rf_a', bbox: BOX }, 25);
    expect('error' in p).toBe(false);
    if ('error' in p) return;
    expect(p.parts).toHaveLength(1);
    expect(p.parts[0].width).toBeGreaterThan(330);
    expect(p.parts[0].width).toBeLessThanOrEqual(PART_CELLS);
    expect(boxSizeKm(p.parts[0].bbox).widthKm).toBeCloseTo(p.parts[0].width * 0.03, 3); // cells are 30 m
  });

  it('splits a 20 km wide box evenly, refuses one over the limit or with no size', () => {
    const wide = { ...BOX, maxLng: BOX.minLng + 4 * dLng };
    const p = planForest({ id: 'rf_b', bbox: wide }, 25);
    if ('error' in p) throw new Error(p.error);
    expect(p.parts).toHaveLength(2);
    expect(p.parts[0].width + p.parts[1].width).toBe(p.cols);
    expect(Math.abs(p.parts[0].width - p.parts[1].width)).toBeLessThanOrEqual(1);
    expect(p.parts[0].bbox.maxLng).toBeCloseTo(p.parts[1].bbox.minLng, 10); // touching, same grid
    expect(planForest({ id: 'rf_c', bbox: wide }, 1)).toMatchObject({ error: expect.stringContaining('limit is 1') });
    expect('error' in planForest({ id: 'rf_d', bbox: { ...BOX, maxLat: BOX.minLat } }, 25)).toBe(true);
  });

  it('keeps only the parts a protected area touches, and scores only inside its outline', () => {
    const big = { ...BOX, maxLng: BOX.minLng + 6 * dLng, maxLat: BOX.minLat + 6 * dLat }; // 30 × 30 km → 3 × 3 parts
    // A triangle in the south-west corner of the box
    const ring: [number, number][] = [[big.minLng, big.minLat], [big.minLng + 2 * dLng, big.minLat], [big.minLng, big.minLat + 2 * dLat], [big.minLng, big.minLat]];
    const p = planForest({ id: 'rf_e', bbox: big, rings: [ring] }, 25);
    if ('error' in p) throw new Error(p.error);
    expect(p.parts.length).toBeLessThan(9);
    expect(p.parts.map((x) => x.id)).toContain('rf_e_p2_0'); // the south-west part
    const out = partOutline({ rings: [ring] }, p.parts.find((x) => x.id === 'rf_e_p2_0')!);
    expect(out.some((v) => v === 1)).toBe(true);
    expect(out.some((v) => v === 0)).toBe(true);
    expect(partOutline({}, p.parts[0]).every((v) => v === 1)).toBe(true); // a drawn box: every cell
  });

  it('places cells consistently, with a 3 km margin for the layers', () => {
    const p = planForest({ id: 'rf_f', bbox: BOX }, 25);
    if ('error' in p) throw new Error(p.error);
    const part = p.parts[0];
    const c = cellCentre(part, 5 * part.width + 7);
    const back = cellCoords(part, c);
    expect([Math.floor(back.col), Math.floor(back.row)]).toEqual([7, 5]);
    const g = paddedGrid(p, part);
    expect(g.width).toBe(part.width + 200);
    expect(boxSizeKm(g.bbox).widthKm - boxSizeKm(part.bbox).widthKm).toBeCloseTo(6, 1);
  });
});

/** A 10 × 10 part with the given points (row-major); everything else at 20 points. */
function part(id: string, points: Record<number, number>, extra: { water?: Record<number, number>; access?: Record<number, number>; canopy?: Record<number, number> } = {}, w = 10, h = 10): LoadedPart {
  const n = w * h;
  const plan: RiskPartPlan = { id, bbox: { minLng: 76.6, minLat: 11.6, maxLng: 76.6 + w * 0.000275, maxLat: 11.6 + h * 0.00027 }, width: w, height: h };
  const grid: PartGrid = {
    width: w, height: h, score: new Uint8Array(n).fill(20), flags: new Uint8Array(n).fill(FLAG.tree | FLAG.clear),
    waterDm: new Uint8Array(n).fill(60), canopy: new Uint8Array(n).fill(80), accessHm: new Uint8Array(n).fill(20),
  };
  for (const [i, p] of Object.entries(points)) grid.score[+i] = p;
  for (const [i, v] of Object.entries(extra.water ?? {})) grid.waterDm[+i] = v;
  for (const [i, v] of Object.entries(extra.access ?? {})) grid.accessHm[+i] = v;
  for (const [i, v] of Object.entries(extra.canopy ?? {})) grid.canopy[+i] = v;
  return { plan, grid };
}
const forestOf = (id: string, parts: LoadedPart[]) => ({ id, parts: parts.map((p) => p.plan) });

describe('top 1 % of each forest', () => {
  it('takes exactly 1 % of the scored cells, highest points first', () => {
    // 100 cells: one at 100 points → the top 1 % is that one cell
    const p = part('rf_g_p0_0', { 45: 100, 46: 80, 47: 80 });
    const { ranking, masks } = rankForest(forestOf('rf_g', [p]), [p], [], { topShare: 0.01, now: NOW });
    expect(ranking).toMatchObject({ scored: 100, top: 1, cutoff: 100, target: 3 });
    expect(ranking.spots).toHaveLength(1);
    expect(ranking.spots[0]).toMatchObject({ rank: 1, points: 100, target: true, cells: 1, id: 'rf_g_p0_0_45' });
    expect(masks.get('rf_g_p0_0')![45]).toBe(1);
  });

  it('"top 1 % always": still lists the best cells when none reaches 80', () => {
    const p = part('rf_h_p0_0', { 12: 50 });
    const { ranking } = rankForest(forestOf('rf_h', [p]), [p], [], { topShare: 0.01, now: NOW });
    expect(ranking.spots).toHaveLength(1);
    expect(ranking.spots[0]).toMatchObject({ points: 50, target: false });
    expect(ranking.target).toBe(0);
  });

  it('breaks ties: an alert nearby, then 100–500 m from water, then 2–5 km from access, then canopy', () => {
    // A 1.2 km part (40 × 40 cells); 4 of 8 cells tied at 100 points make the top 0.25 %
    const at = (row: number, col: number) => row * 40 + col;
    const tied = Object.fromEntries([at(0, 0), at(0, 39), at(20, 0), at(20, 39), at(39, 0), at(39, 39), at(10, 20), at(30, 20)].map((i) => [i, 100]));
    const p = part('rf_i_p0_0', tied, {
      water: { [at(0, 39)]: 5, [at(20, 0)]: 20, [at(20, 39)]: 20, [at(39, 0)]: 20 }, // (0,39) sits in the stream bed (50 m)
      access: { [at(20, 0)]: 50, [at(20, 39)]: 50 },                                 // 2.5 km from a road: walking range
      canopy: { [at(20, 39)]: 95 },
    }, 40, 40);
    const trigger = { id: 'trg_1', forestId: 'rf_i', at: '2026-12-06T02:00:00Z', coords: cellCentre(p.plan, at(39, 39)) } as RiskTrigger;
    const { ranking } = rankForest(forestOf('rf_i', [p]), [p], [trigger], { topShare: 0.0025, now: NOW });
    expect(ranking.top).toBe(4);
    expect(ranking.spots.map((s) => Number(s.id.split('_').pop()))).toEqual([at(39, 39), at(20, 39), at(20, 0), at(39, 0)]);
    expect(ranking.spots[0].triggerIds).toEqual(['trg_1']);
    expect(ranking.spots[1].triggerIds).toEqual([]); // 570 m away: not "near"
  });

  it('groups touching cells into one spot whose coordinate is its best cell', () => {
    const p = part('rf_j_p0_0', { 44: 100, 45: 100, 55: 100, 56: 90 }, { water: { 56: 20 } });
    const { ranking } = rankForest(forestOf('rf_j', [p]), [p], [], { topShare: 0.04, now: NOW });
    expect(ranking.spots).toHaveLength(1);
    const s = ranking.spots[0];
    expect(s.cells).toBe(4);
    expect(s.areaHa).toBeCloseTo(0.36, 5);
    const c = cellCentre(p.plan, Number(s.id.split('_').pop()));
    expect([s.lat, s.lng]).toEqual([Number(c.lat.toFixed(6)), Number(c.lng.toFixed(6))]);
    expect(s.points).toBe(100);
  });

  it('counts the 1 % over all parts of a forest, and never mixes forests', () => {
    const a = part('rf_k_p0_0', { 1: 100 }), b = part('rf_k_p0_1', { 2: 100, 3: 30 });
    const both = rankForest(forestOf('rf_k', [a, b]), [a, b], [], { topShare: 0.01, now: NOW }).ranking;
    expect(both).toMatchObject({ scored: 200, top: 2, partsReady: 2, partsTotal: 2 });
    expect(both.spots.map((s) => s.partId).sort()).toEqual(['rf_k_p0_0', 'rf_k_p0_1']);
    // Another forest's alert doesn't count here
    const other = { id: 'trg_x', forestId: 'rf_other', at: NOW.toISOString(), coords: cellCentre(a.plan, 1) } as RiskTrigger;
    expect(rankForest(forestOf('rf_k', [a, b]), [a, b], [other], { topShare: 0.01, now: NOW }).ranking.spots[0].triggerIds).toEqual([]);
  });

  it('can show one real spot per points level, highest first', () => {
    const p = part('rf_lvl_p0_0', { 0: 100, 1: 100, 9: 80, 55: 70, 90: 60, 99: 50, 50: 40 });
    const r = rankForest({ ...forestOf('rf_lvl', [p]), spotLevels: 5 }, [p], [], { topShare: 0.01, now: NOW }).ranking;
    expect(r.spots.map((x) => x.points)).toEqual([100, 80, 70, 60, 50]);
    expect(r.spots.map((x) => x.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(r.spots[0].cells).toBe(2); // the two touching 100-point cells
  });

  it('skips cells that are not scored', () => {
    const p = part('rf_l_p0_0', {});
    p.grid.score.fill(NOT_SCORED);
    p.grid.score[50] = 60;
    expect(rankForest(forestOf('rf_l', [p]), [p], [], { topShare: 0.01, now: NOW }).ranking).toMatchObject({ scored: 1, top: 1, cutoff: 60 });
  });

  it('finds the nearest top cell within a distance', () => {
    const p = part('rf_m_p0_0', { 55: 100 });
    const { masks } = rankForest(forestOf('rf_m', [p]), [p], [], { topShare: 0.01, now: NOW });
    const c = cellCentre(p.plan, 55);
    expect(nearestTopCell([p], masks, c, 100)).toMatchObject({ distanceM: 0, points: 100 });
    expect(nearestTopCell([p], masks, { lat: c.lat + 0.003, lng: c.lng }, 500)!.distanceM).toBeGreaterThan(300);
    expect(nearestTopCell([p], masks, { lat: c.lat + 0.01, lng: c.lng }, 500)).toBeNull();
  });
});

describe('stored ranking', () => {
  it('ranks from the stored grids and saves the result; a removed forest is not ranked', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const p = part('rf_n_p0_0', { 45: 100 });
    const forest: RiskForest = { id: 'rf_n', name: 'Bandipur east', kind: 'box', bbox: p.plan.bbox, cellDegLng: 0.000275, cellDegLat: 0.00027, parts: [p.plan], createdAt: NOW.toISOString() };
    await store.saveRiskForest(forest);
    await store.setRiskBlob(gridKey(p.plan.id), encodeGrid(p.grid));
    const r = await rankAndStore(store, 'rf_n', { topShare: 0.01, now: NOW });
    expect(r!.ranking.spots).toHaveLength(1);
    expect((await storedRanking(store, 'rf_n'))!.spots[0].points).toBe(100);
    await store.saveRiskForest({ ...forest, removedAt: NOW.toISOString() });
    expect(await rankAndStore(store, 'rf_n', { topShare: 0.01, now: NOW })).toBeNull();
  });
});
