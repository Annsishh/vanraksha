import { describe, it, expect } from 'vitest';
import { COVER, CELL_HA, makeWorld0, worldAt, type SimPassSummary } from '../backend/sim/model';
import { strokeCells, withLocalCut, cutStats, deliveryText, PRIORITY_STYLE, BRUSH_MIN_M, BRUSH_MAX_M, clampBrush } from '../src/sim/tools';
import { cellAtScene } from '../src/sim/geometry';

// ---------------------------------------------------------------------------
// Simulator tools and HUD helpers (pure; the 3D part is checked visually).
// ---------------------------------------------------------------------------

const w0 = makeWorld0('tools');

describe('clear-fell brush', () => {
  it('picks the forest cells under a brush of the given radius', () => {
    const cells = strokeCells(w0, 0, 0, 40);
    // π · 40² m² ≈ 0.5 ha ≈ 50 cells of 10 m (all forest in the middle of the tile)
    expect(cells.length).toBeGreaterThan(40);
    expect(cells.length).toBeLessThan(60);
    expect(cells.every((i) => w0.cover[i] === COVER.FOREST)).toBe(true);
    expect(cells).toContain(cellAtScene(0, 0));
  });

  it('skips cells that are no longer forest, and nothing off the tile', () => {
    const cut = worldAt(w0, [{ day: 1, tool: 'clearfell', cells: Uint32Array.from(strokeCells(w0, 0, 0, 40)) }], 1);
    expect(strokeCells(cut, 0, 0, 40)).toEqual([]);
    expect(strokeCells(w0, 5000, 5000, 40)).toEqual([]);
  });

  it('keeps the brush between 20 and 80 m', () => {
    expect(BRUSH_MIN_M).toBe(20);
    expect(BRUSH_MAX_M).toBe(80);
    expect(clampBrush(5)).toBe(20);
    expect(clampBrush(500)).toBe(80);
    expect(clampBrush(47)).toBe(47);
  });

  it('shows a cut instantly, before the server answers', () => {
    const cells = strokeCells(w0, 100, -60, 30);
    const shown = withLocalCut(w0, cells);
    expect(cells.every((i) => shown.cover[i] === COVER.FELLED)).toBe(true);
    expect(w0.cover[cells[0]]).toBe(COVER.FOREST); // the input is not mutated
    expect(withLocalCut(w0, [])).toBe(w0);
  });
});

describe('HUD', () => {
  it('reports canopy cut in hectares, total and since the last pass', () => {
    const a = strokeCells(w0, 0, 0, 40), b = strokeCells(w0, 300, 300, 30);
    const now = worldAt(w0, [{ day: 1, tool: 'clearfell', cells: Uint32Array.from(a) }, { day: 6, tool: 'clearfell', cells: Uint32Array.from(b) }], 6);
    const last = { canopyLostHa: a.length * CELL_HA } as SimPassSummary;
    const s = cutStats(w0, now, last);
    expect(s.totalHa).toBeCloseTo((a.length + b.length) * CELL_HA, 6);
    expect(s.sinceLastPassHa).toBeCloseTo(b.length * CELL_HA, 6);
    expect(cutStats(w0, now, undefined).sinceLastPassHa).toBeCloseTo(s.totalHa, 6);
  });

  it('describes alert deliveries for the result card', () => {
    expect(deliveryText([
      { channel: 'telegram', ok: true }, { channel: 'sms', ok: false, detail: 'not configured' }, { channel: 'voice', ok: false, detail: 'below the call threshold' },
    ])).toBe('Telegram ✓ · SMS – not configured · Voice – below the call threshold');
    expect(deliveryText(undefined)).toBe('sending…');
    expect(deliveryText([])).toBe('no channels configured');
  });

  it('has a style for every priority', () => {
    for (const p of ['critical', 'high', 'medium', 'low']) expect(PRIORITY_STYLE[p].label).toBeTruthy();
  });
});
