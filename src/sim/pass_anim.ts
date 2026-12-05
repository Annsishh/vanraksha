import { SCAN_STAGES } from '../../backend/scan_stages';
import { HALF_M } from './geometry';

// ---------------------------------------------------------------------------
// The satellite-pass show (pure helpers): a satellite crosses the sky north to
// south while a scan line sweeps the tile under it, looping until the real
// pipeline answers; the pipeline's own stages tick off as they stream in.
// ---------------------------------------------------------------------------

/** One crossing of the satellite (ms). */
export const PASS_ANIM_MS = 2800;
const ALTITUDE_M = 720;
const OVERSHOOT_M = 900;

/** Satellite position (scene metres) at time t since the pass started. */
export function satelliteAt(tMs: number): { x: number; y: number; z: number } {
  const p = (tMs % PASS_ANIM_MS) / PASS_ANIM_MS;
  const z = -HALF_M - OVERSHOOT_M + p * 2 * (HALF_M + OVERSHOOT_M);
  return { x: -120 + p * 240, y: ALTITUDE_M - 60 * Math.abs(p - 0.5), z };
}

/** Where the scan line is on the tile (z, north → south) at time t. */
export function scanLineZ(tMs: number): number {
  const p = (tMs % PASS_ANIM_MS) / PASS_ANIM_MS;
  return -HALF_M + p * 2 * HALF_M;
}

/** "Satellite passing overhead" followed by the real pipeline stages. */
export const stageList = (): string[] => ['Sentinel-2 and Sentinel-1 passing overhead', ...SCAN_STAGES];

/** State of stage k given the stage the worker last reported (null = nothing yet). */
export function stageState(list: string[], k: number, current: string | null): 'done' | 'active' | 'todo' {
  const at = current ? Math.max(1, list.indexOf(current)) : 0;
  return k < at ? 'done' : k === at ? 'active' : 'todo';
}
