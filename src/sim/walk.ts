import { HALF_M, heightAt } from './geometry';

// ---------------------------------------------------------------------------
// Walk mode (pure maths): WASD at eye height among the trees, the way a ranger
// sees the forest — and why a 10 m satellite pixel can't see one felled tree.
// ---------------------------------------------------------------------------

export const EYE_M = 1.7;
/** Walking and running speed (m/s). */
export const WALK_MS = 4;
export const RUN_MS = 12;
/** Stay this far inside the tile edge. */
const EDGE_M = 2;

export interface WalkKeys { forward: boolean; back: boolean; left: boolean; right: boolean; }

/**
 * Next position after `dt` seconds. `yaw` is the camera's rotation about the
 * vertical axis (three.js YXZ order): 0 looks north (−z), −π/2 looks east (+x).
 */
export function walkStep(pos: { x: number; z: number }, yaw: number, keys: WalkKeys, dt: number, running: boolean) {
  const fx = -Math.sin(yaw), fz = -Math.cos(yaw); // forward
  const rx = Math.cos(yaw), rz = -Math.sin(yaw);  // right
  const f = (keys.forward ? 1 : 0) - (keys.back ? 1 : 0), r = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
  let mx = fx * f + rx * r, mz = fz * f + rz * r;
  const len = Math.hypot(mx, mz);
  if (len > 0) {
    const step = ((running ? RUN_MS : WALK_MS) * dt) / len;
    mx *= step; mz *= step;
  }
  const lim = HALF_M - EDGE_M;
  const x = Math.max(-lim, Math.min(lim, pos.x + mx)), z = Math.max(-lim, Math.min(lim, pos.z + mz));
  return { x, z, y: heightAt(x, z) + EYE_M };
}

/** Frames per second over a list of frame timestamps (ms). */
export function fpsFrom(times: number[]): number {
  if (times.length < 2) return 0;
  const span = times[times.length - 1] - times[0];
  return span > 0 ? Math.round(((times.length - 1) * 1000) / span) : 0;
}
