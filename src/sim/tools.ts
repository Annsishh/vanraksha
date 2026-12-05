import { COVER, cellsInCircle, cloneWorld, lossHa, type SimPassSummary, type World } from '../../backend/sim/model';
import { sceneToModel } from './geometry';

// ---------------------------------------------------------------------------
// Pure helpers for the simulator's tools and HUD.
// ---------------------------------------------------------------------------

export const BRUSH_MIN_M = 20;
export const BRUSH_MAX_M = 80;
export const clampBrush = (m: number) => Math.min(BRUSH_MAX_M, Math.max(BRUSH_MIN_M, Math.round(m)));

/** Forest cells under a clear-fell brush centred on a scene position. */
export function strokeCells(world: World, x: number, z: number, radiusM: number): number[] {
  const { xM, yM } = sceneToModel(x, z);
  return cellsInCircle(xM, yM, radiusM).filter((i) => world.cover[i] === COVER.FOREST);
}

/** The world with a stroke already felled — drawn at once, before the server confirms it. */
export function withLocalCut(world: World, cells: Iterable<number>): World {
  const list = [...cells];
  if (!list.length) return world;
  const w = cloneWorld(world);
  for (const i of list) {
    if (w.cover[i] !== COVER.FOREST) continue;
    w.cover[i] = COVER.FELLED;
    w.canopy[i] = 0;
  }
  return w;
}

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
