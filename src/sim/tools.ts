import { COVER, cellsInCircle, cloneWorld, lossHa, toolResult, type Cover, type SimPassSummary, type SimTool, type World } from '../../backend/sim/model';
import { cellAtScene, sceneToModel } from './geometry';

// ---------------------------------------------------------------------------
// Pure helpers for the simulator's tools and HUD.
// ---------------------------------------------------------------------------

export const BRUSH_MIN_M = 20;
export const BRUSH_MAX_M = 80;
export const clampBrush = (m: number) => Math.min(BRUSH_MAX_M, Math.max(BRUSH_MIN_M, Math.round(m)));

export type Tool = 'look' | SimTool;

/** Toolbar order, labels, hotkeys and what each tool does to the forest. */
export const TOOL_INFO: Record<Tool, { label: string; key: string; hint: string }> = {
  look: { label: 'Look', key: '1', hint: 'Drag to turn the view, scroll to zoom' },
  chainsaw: { label: 'Chainsaw', key: '2', hint: 'Click a tree to fell it' },
  clearfell: { label: 'Clear-fell', key: '3', hint: 'Drag over the forest to clear it' },
  mining: { label: 'Mining', key: '4', hint: 'Paint an open-cast pit (it floods after a few weeks)' },
  fire: { label: 'Fire', key: '5', hint: 'Paint a burn' },
  road: { label: 'Road', key: '6', hint: 'Drag to cut a 20 m road' },
};
export const TOOLS = Object.keys(TOOL_INFO) as Tool[];
export const toolForKey = (key: string): Tool | null => TOOLS.find((t) => TOOL_INFO[t].key === key) ?? null;
/** Tools painted with the round brush (the brush size applies). */
export const BRUSH_TOOLS: SimTool[] = ['clearfell', 'mining', 'fire'];
/** A road is 20 m wide, whatever the brush size. */
export const ROAD_RADIUS_M = 10;

/** Cells a tool would change at a scene position (only cells it can actually change). */
export function toolCells(tool: SimTool, world: World, x: number, z: number, radiusM: number): number[] {
  const can = (i: number) => toolResult(tool, world.cover[i] as Cover) != null;
  if (tool === 'chainsaw') {
    const i = cellAtScene(x, z);
    return i >= 0 && world.cover[i] === COVER.FOREST ? [i] : [];
  }
  const { xM, yM } = sceneToModel(x, z);
  return cellsInCircle(xM, yM, tool === 'road' ? ROAD_RADIUS_M : radiusM).filter(can);
}

/** Forest cells under a clear-fell brush centred on a scene position. */
export const strokeCells = (world: World, x: number, z: number, radiusM: number) => toolCells('clearfell', world, x, z, radiusM);

/** The world with a stroke already applied — drawn at once, before the server confirms it. */
export function withLocalTool(world: World, tool: SimTool, cells: Iterable<number>): World {
  const list = [...cells];
  if (!list.length) return world;
  const w = cloneWorld(world);
  for (const i of list) {
    const next = toolResult(tool, w.cover[i] as Cover);
    if (next == null) continue;
    w.cover[i] = next;
    w.canopy[i] = 0;
  }
  return w;
}

/** Clear-fell preview (kept for the HUD tests). */
export const withLocalCut = (world: World, cells: Iterable<number>) => withLocalTool(world, 'clearfell', cells);

/** Canopy cut (ha): in total, and since the last satellite pass. */
export function cutStats(world0: World, now: World, lastPass: Pick<SimPassSummary, 'canopyLostHa'> | undefined) {
  const totalHa = lossHa(world0, now).total;
  return { totalHa, sinceLastPassHa: Math.max(0, totalHa - (lastPass?.canopyLostHa ?? 0)) };
}

const CHANNEL_NAME: Record<string, string> = { telegram: 'Telegram', sms: 'SMS', whatsapp: 'WhatsApp', voice: 'Voice' };

/** "Telegram ✓ · SMS – not configured" */
export function deliveryText(deliveries: { channel: string; ok: boolean; detail?: string }[] | undefined): string {
  if (!deliveries) return 'sending…';
  if (!deliveries.length) return 'no channels configured';
  return deliveries.map((d) => `${CHANNEL_NAME[d.channel] ?? d.channel} ${d.ok ? '✓' : `– ${d.detail ?? 'failed'}`}`).join(' · ');
}

export const PRIORITY_STYLE: Record<string, { label: string; color: string }> = {
  critical: { label: 'CRITICAL', color: '#dc3c3d' },
  high: { label: 'HIGH', color: '#f18a59' },
  medium: { label: 'MEDIUM', color: '#fbb315' },
  low: { label: 'LOW', color: '#0aac23' },
};

/**
 * Something was cut but nothing was raised: the cuts were too small or too
 * scattered for 10 m pixels (single trees under a closed canopy are the
 * hardest case for any satellite — see the README's honest limits).
 */
export function belowDetection(r: Pick<SimPassSummary, 'canopyLostHa' | 'lostHa' | 'alerts'> & Partial<Pick<SimPassSummary, 'cloudy'>>): boolean {
  // A big cut nobody saw is not the detection limit — on a cloudy pass it is the clouds
  return !r.cloudy && r.canopyLostHa >= 0.01 && r.canopyLostHa < 1 && r.alerts.length === 0 && r.lostHa < 0.3;
}
