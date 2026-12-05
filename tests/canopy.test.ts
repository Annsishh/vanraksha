import { describe, expect, it } from 'vitest';
import { canopySvg, fireflies, rng, svgDataUrl } from '../src/lib/canopy';

describe('forest backdrop generator', () => {
  it('rng is deterministic and in [0,1)', () => {
    const a = rng(42), b = rng(42);
    for (let i = 0; i < 50; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });

  it('canopySvg draws the same forest for the same seed and a different one otherwise', () => {
    const one = canopySvg({ seed: 11 });
    expect(canopySvg({ seed: 11 })).toBe(one);
    expect(canopySvg({ seed: 12 })).not.toBe(one);
    expect(one.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true);
    expect(one).not.toMatch(/NaN|undefined/);
    // every gradient a leaf uses is defined
    const used = new Set([...one.matchAll(/url\(#(g\d+)\)/g)].map((m) => m[1]));
    for (const id of used) expect(one).toContain(`id="${id}"`);
  });

  it('density controls how many leaves are drawn', () => {
    const count = (s: string) => (s.match(/<path d="M0 0C/g) ?? []).length;
    expect(count(canopySvg({ seed: 5, density: 14 }))).toBeGreaterThan(count(canopySvg({ seed: 5, density: 4 })));
  });

  it('svgDataUrl produces a valid data URL', () => {
    const u = svgDataUrl('<svg xmlns="http://www.w3.org/2000/svg"/>');
    expect(u.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(decodeURIComponent(u.split(',')[1])).toBe('<svg xmlns="http://www.w3.org/2000/svg"/>');
  });

  it('fireflies: count, bokeh split, and edge bias keeps the centre calm', () => {
    const f = fireflies(30, 7, { bokeh: 5 });
    expect(f).toHaveLength(35);
    expect(f.filter((p) => p.bokeh)).toHaveLength(5);
    for (const p of f) {
      expect(p.x).toBeGreaterThanOrEqual(0); expect(p.x).toBeLessThanOrEqual(100);
      expect(p.y).toBeGreaterThanOrEqual(0); expect(p.y).toBeLessThanOrEqual(100);
    }
    const centre = (arr: ReturnType<typeof fireflies>) => arr.filter((p) => p.x > 25 && p.x < 75).length;
    expect(centre(fireflies(200, 3, { edgeBias: 1 }))).toBe(0);
    expect(centre(fireflies(200, 3, { edgeBias: 0 }))).toBeGreaterThan(60);
    expect(fireflies(10, 9)).toEqual(fireflies(10, 9));
  });
});
