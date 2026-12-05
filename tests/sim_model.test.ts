import { describe, it, expect } from 'vitest';
import { createHash } from 'crypto';
import { bytesToBase64, base64ToBytes, bytesToBase64Url, utf8Encode, utf8Decode } from '../backend/b64';
import {
  GRID, CELL_M, CELL_HA, COVER, MINING_FLOOD_DAYS, makeWorld0, worldAt, applyEvent, lossHa,
  encodeCells, decodeCells, toWireEvent, fromWireEvent, cellsInCircle, cellIndex, isForest,
  type SimEvent,
} from '../backend/sim/model';

// ---------------------------------------------------------------------------
// Simulator world model (backend/sim/model.ts) — shared by the API and the 3D
// front end, so it must be dependency-free and deterministic.
// ---------------------------------------------------------------------------

describe('dependency-free base64', () => {
  it('round-trips bytes and matches Node', () => {
    for (const len of [0, 1, 2, 3, 4, 5, 255, 1000]) {
      const bytes = new Uint8Array(len).map((_, i) => (i * 37 + 11) & 255);
      const b64 = bytesToBase64(bytes);
      expect(b64).toBe(Buffer.from(bytes).toString('base64'));
      expect([...base64ToBytes(b64)]).toEqual([...bytes]);
      const url = bytesToBase64Url(bytes);
      expect(url).toBe(Buffer.from(bytes).toString('base64url'));
      expect([...base64ToBytes(url)]).toEqual([...bytes]);
    }
  });
  it('rejects garbage', () => {
    expect(() => base64ToBytes('ab$d')).toThrow();
    expect(() => base64ToBytes('a')).toThrow();
  });
  it('round-trips UTF-8 text (Hindi, Kannada, emoji)', () => {
    const text = 'वन · ಅರಣ್ಯ · 🌳 · ok';
    expect(utf8Decode(utf8Encode(text))).toBe(text);
    expect(Buffer.from(utf8Encode(text)).toString('utf8')).toBe(text);
  });
});

describe('world model', () => {
  it('is a 1.28 km tile of 10 m cells (same as BAND_SIZE_PX)', () => {
    expect(GRID).toBe(128);
    expect(CELL_M).toBe(10);
    expect(CELL_HA).toBeCloseTo(0.01);
  });

  it('generates the same forest for the same seed, a different one for another seed', () => {
    const a = makeWorld0('seed-1'), b = makeWorld0('seed-1'), c = makeWorld0('seed-2');
    const h = (w: ReturnType<typeof makeWorld0>) => createHash('sha1').update(w.cover).update(w.canopy).digest('hex');
    expect(h(a)).toBe(h(b));
    expect(h(a)).not.toBe(h(c));
  });

  it('starts as mostly dense forest with a few natural glades and no changes', () => {
    const w = makeWorld0('demo');
    const forest = w.cover.filter((c) => c === COVER.FOREST).length / w.cover.length;
    expect(forest).toBeGreaterThan(0.85);
    expect(w.cover.some((c) => c === COVER.GRASS)).toBe(true);
    expect(w.changedDay.every((d) => d === -1)).toBe(true);
    for (let i = 0; i < w.cover.length; i++) if (w.cover[i] === COVER.FOREST) expect(w.canopy[i]).toBeGreaterThanOrEqual(170);
  });

  it('applies tools only where they make sense', () => {
    const w = makeWorld0('demo');
    const forestCell = w.cover.findIndex((c) => c === COVER.FOREST);
    const grassCell = w.cover.findIndex((c) => c === COVER.GRASS);
    applyEvent(w, { day: 3, tool: 'clearfell', cells: Uint32Array.from([forestCell, grassCell]) });
    expect(w.cover[forestCell]).toBe(COVER.FELLED);
    expect(w.canopy[forestCell]).toBe(0);
    expect(w.changedDay[forestCell]).toBe(3);
    expect(w.cover[grassCell]).toBe(COVER.GRASS); // nothing to fell in a meadow
    applyEvent(w, { day: 4, tool: 'fire', cells: Uint32Array.from([grassCell]) });
    expect(w.cover[grassCell]).toBe(COVER.BURNED);
    applyEvent(w, { day: 5, tool: 'road', cells: Uint32Array.from([forestCell]) });
    expect(w.cover[forestCell]).toBe(COVER.ROAD);
  });

  it('replays events up to a day; mining pits flood after some days', () => {
    const w0 = makeWorld0('demo');
    const cells = cellsInCircle(640, 640, 30).filter((i) => w0.cover[i] === COVER.FOREST);
    const events: SimEvent[] = [
      { day: 6, tool: 'clearfell', cells: Uint32Array.from(cells.slice(0, 10)) },
      { day: 11, tool: 'mining', cells: Uint32Array.from(cells.slice(10, 20)) },
    ];
    expect(worldAt(w0, events, 5).cover[cells[0]]).toBe(COVER.FOREST);
    expect(worldAt(w0, events, 6).cover[cells[0]]).toBe(COVER.FELLED);
    expect(worldAt(w0, events, 10).cover[cells[10]]).toBe(COVER.FOREST);
    expect(worldAt(w0, events, 11).cover[cells[10]]).toBe(COVER.BARE);
    expect(worldAt(w0, events, 11 + MINING_FLOOD_DAYS).cover[cells[10]]).toBe(COVER.PIT_WATER);
    // world0 itself is never mutated
    expect(w0.cover[cells[0]]).toBe(COVER.FOREST);
  });

  it('counts canopy lost in hectares, by what replaced it', () => {
    const w0 = makeWorld0('demo');
    const cells = cellsInCircle(400, 400, 80).filter((i) => isForest(w0, i));
    const w = worldAt(w0, [{ day: 1, tool: 'clearfell', cells: Uint32Array.from(cells) }], 1);
    const loss = lossHa(w0, w);
    expect(loss.total).toBeCloseTo(cells.length * CELL_HA, 6);
    expect(loss.byType.felled).toBeCloseTo(loss.total, 6);
    expect(loss.byType.burned).toBe(0);
  });

  it('selects the cells within a brush radius (metres, cell centres)', () => {
    // 30 m radius at a cell centre: π·3² ≈ 28 cells of 10 m
    const c = cellsInCircle(645, 645, 30);
    expect(c.length).toBeGreaterThanOrEqual(25);
    expect(c.length).toBeLessThanOrEqual(32);
    expect(c).toContain(cellIndex(64, 64));
    expect(cellsInCircle(-500, -500, 30)).toEqual([]); // off the tile
    expect(cellsInCircle(0, 0, 5)).toEqual([cellIndex(0, 0)]); // clipped at the corner
  });

  it('serialises cell lists compactly for the API', () => {
    const cells = Uint32Array.from([0, 1, 127, 16383, 9000]);
    expect([...decodeCells(encodeCells(cells))]).toEqual([...cells]);
    const wire = toWireEvent({ day: 2, tool: 'mining', cells });
    expect(typeof wire.cells).toBe('string');
    expect([...fromWireEvent(wire).cells]).toEqual([...cells]);
    expect(() => fromWireEvent({ day: 2, tool: 'mining', cells: encodeCells(Uint32Array.from([GRID * GRID])) })).toThrow(/outside/);
    expect(() => fromWireEvent({ day: 2, tool: 'laser' as any, cells: '' })).toThrow(/tool/);
  });
});
