import { describe, it, expect } from 'vitest';
import { processMonitoringJob, type AreaRecord } from '../backend/pipeline';
import { onScanComplete } from '../backend/alerts/evaluate';
import { MemoryStore, type AlertEvent } from '../backend/store';
import { bboxAround } from '../backend/data_fetcher/sentinel_fetcher';
import { COVER, TILE_KM, MINING_FLOOD_DAYS, PASS_DAYS, cellsInCircle, encodeCells, type SimTool } from '../backend/sim/model';
import { createSession, addCut, startPass, sessionWorld0 } from '../backend/sim/session';
import { buildSimDeps } from '../backend/sim/deps';
import type { Boundary } from '../backend/legal/boundaries';
import { toolCells, TOOL_INFO, toolForKey } from '../src/sim/tools';
import { cellAtScene } from '../src/sim/geometry';
import { makeWorld0, worldAt } from '../backend/sim/model';

// ---------------------------------------------------------------------------
// Every simulator tool, judged by the REAL pipeline: each kind of damage must
// come out as its intended change class and cause — and scattered single
// trees must stay below what 10 m imagery can see (no alert).
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const GHATS = { name: 'Western Ghats', kind: 'World Heritage Site (natural or mixed)', strict: true };

async function pass(tool: SimTool, cells: (w0: ReturnType<typeof sessionWorld0>) => number[], passes = 1) {
  const store = new MemoryStore();
  let s = createSession({ id: `ses_${tool}`, now: NOW, protectedAreas: [GHATS] });
  const w0 = sessionWorld0(s);
  s = addCut(s, tool, encodeCells(cells(w0)));
  let rec: AreaRecord | null = null;
  let raised: AlertEvent[] = [];
  for (let k = 0; k < passes; k++) {
    s = startPass(s);
    const bbox = bboxAround(s.coords, TILE_KM);
    const ghats: Boundary = {
      id: 'wdpa', name: 'Western Ghats', kind: 'protected_area', source: 'wdpa',
      rings: [[[bbox.minLng - 1, bbox.minLat - 1], [bbox.maxLng + 1, bbox.minLat - 1], [bbox.maxLng + 1, bbox.maxLat + 1], [bbox.minLng - 1, bbox.maxLat + 1]]],
      bbox: { minLng: bbox.minLng - 1, minLat: bbox.minLat - 1, maxLng: bbox.maxLng + 1, maxLat: bbox.maxLat + 1 },
    };
    rec = await processMonitoringJob({ aoi_id: s.aoi_id, coords: s.coords, simulation: true }, buildSimDeps(s, {
      store,
      context: { protectedAreas: async () => [GHATS], protectedBoundaries: async () => [ghats] },
      afterScan: (r) => onScanComplete(r, { store, publisher: { publish: async () => {} } }),
    }, { onEvents: (e) => { raised = e; } }));
  }
  return { rec: rec!, raised };
}

/** ~2 ha disc of forest cells in the middle of the tile. */
const disc = (w0: ReturnType<typeof sessionWorld0>) => cellsInCircle(640, 640, 80).filter((i) => w0.cover[i] === COVER.FOREST);

describe('each tool through the real pipeline', () => {
  it('mining → bare soil → excavation / mining', async () => {
    const { rec, raised } = await pass('mining', disc);
    expect(rec.landChange!.classes.bare_soil.area_sqkm * 100).toBeGreaterThan(1.5);
    expect(rec.drivers!.map((d) => d.type)).toContain('mining');
    expect(rec.priority).toBe('critical');
    expect(raised.length).toBeGreaterThan(0);
  });

  // Four full pipeline passes: slow on a busy machine
  it('a mine pit fills with water a few passes later → new surface water', { timeout: 30000 }, async () => {
    const { rec } = await pass('mining', disc, Math.ceil(MINING_FLOOD_DAYS / PASS_DAYS) + 1);
    expect(rec.landChange!.classes.water.area_sqkm * 100).toBeGreaterThan(1.5);
    expect(rec.drivers!.map((d) => d.type)).toContain('flooding');
  });

  it('fire → burn scar → forest fire', async () => {
    const { rec } = await pass('fire', disc);
    expect(rec.landChange!.classes.burned.area_sqkm * 100).toBeGreaterThan(1.5);
    expect(rec.drivers!.map((d) => d.type)).toContain('fire');
    expect(rec.priority).toBe('critical');
  });

  it('road → built-up surface → construction / industry', async () => {
    // a 20 m wide, ~900 m long road across the tile (~1.8 ha)
    const road = (w0: ReturnType<typeof sessionWorld0>) => {
      const out = new Set<number>();
      for (let x = 190; x <= 1090; x += 5) for (const i of cellsInCircle(x, 640, 10)) if (w0.cover[i] === COVER.FOREST) out.add(i);
      return [...out];
    };
    const { rec } = await pass('road', road);
    expect(rec.landChange!.classes.built_up.area_sqkm * 100).toBeGreaterThan(1.0);
    expect(rec.drivers!.map((d) => d.type)).toContain('industrial');
  });

  it('scattered single trees (chainsaw) stay below what 10 m imagery can detect — no alert', async () => {
    // 12 single trees, at least 60 m apart
    const scattered = (w0: ReturnType<typeof sessionWorld0>) => {
      const out: number[] = [];
      for (let k = 0; k < 12; k++) {
        const i = cellsInCircle(200 + (k % 4) * 260, 250 + Math.floor(k / 4) * 300, 1)[0];
        if (w0.cover[i] === COVER.FOREST) out.push(i);
      }
      return out;
    };
    const { rec, raised } = await pass('chainsaw', scattered);
    expect(rec.priority).toBe('low');
    expect(raised).toEqual([]);
  });
});

describe('tool cells in the 3D scene', () => {
  const w0 = makeWorld0('tools-scene');

  it('chainsaw fells the one tree under the pointer', () => {
    const cells = toolCells('chainsaw', w0, 0, 0, 40);
    expect(cells).toEqual([cellAtScene(0, 0)].filter((i) => w0.cover[i] === COVER.FOREST));
  });

  it('brush tools paint a disc; the road is a narrow 20 m strip whatever the brush size', () => {
    expect(toolCells('clearfell', w0, 0, 0, 40).length).toBeGreaterThan(40);
    expect(toolCells('fire', w0, 0, 0, 40).length).toBeGreaterThan(40);
    expect(toolCells('mining', w0, 0, 0, 40).length).toBeGreaterThan(40);
    const road = toolCells('road', w0, 0, 0, 80);
    expect(road.length).toBeGreaterThan(0);
    expect(road.length).toBeLessThanOrEqual(5);
  });

  it('only paints cells the tool can change', () => {
    const cut = worldAt(w0, [{ day: 1, tool: 'mining', cells: Uint32Array.from(toolCells('mining', w0, 0, 0, 30)) }], 1);
    expect(toolCells('clearfell', cut, 0, 0, 30)).toEqual([]); // no trees left to fell
    expect(toolCells('road', cut, 0, 0, 30).length).toBeGreaterThan(0); // a road can cross a mine
  });

  it('has a label, hint and hotkey for every tool', () => {
    for (const t of ['look', 'chainsaw', 'clearfell', 'mining', 'fire', 'road'] as const) {
      expect(TOOL_INFO[t].label).toBeTruthy();
      expect(toolForKey(TOOL_INFO[t].key)).toBe(t);
    }
    expect(toolForKey('z')).toBeNull();
  });
});
