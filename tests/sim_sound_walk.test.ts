import { describe, it, expect } from 'vitest';
import { SimSound, soundForTool } from '../src/sim/sound';
import { walkStep, EYE_M, WALK_MS, RUN_MS, fpsFrom } from '../src/sim/walk';
import { HALF_M, heightAt } from '../src/sim/geometry';

// ---------------------------------------------------------------------------
// Simulator polish: synthesised sounds (WebAudio, no files — works offline),
// walk mode maths, and the FPS meter.
// ---------------------------------------------------------------------------

/** Minimal fake of the WebAudio graph: records what was created, started and stopped. */
function fakeAudio() {
  const log: string[] = [];
  const param = () => ({ value: 0, setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {}, setTargetAtTime() {} });
  const node = (kind: string) => ({
    kind, frequency: param(), gain: param(), Q: param(), type: '', buffer: null, loop: false,
    connect() { return this; }, disconnect() {},
    start() { log.push(`start:${kind}`); }, stop() { log.push(`stop:${kind}`); },
  });
  const ctx: any = {
    currentTime: 0, sampleRate: 8000, state: 'running', destination: node('destination'),
    createOscillator: () => { log.push('osc'); return node('osc'); },
    createGain: () => node('gain'),
    createBiquadFilter: () => node('filter'),
    createBufferSource: () => { log.push('noise'); return node('noise'); },
    createBuffer: (_c: number, n: number) => ({ getChannelData: () => new Float32Array(n) }),
    resume: async () => {},
  };
  return { ctx, log };
}

describe('sounds', () => {
  it('maps each tool to a sound', () => {
    expect(soundForTool('chainsaw')).toBe('chainsaw');
    expect(soundForTool('clearfell')).toBe('chainsaw');
    expect(soundForTool('fire')).toBe('fire');
    expect(soundForTool('mining')).toBe('machinery');
    expect(soundForTool('road')).toBe('machinery');
    expect(soundForTool('look')).toBeNull();
  });

  it('plays while a stroke lasts and stops when it ends', () => {
    const { ctx, log } = fakeAudio();
    const s = new SimSound(() => ctx);
    s.toolStart('clearfell');
    expect(log).toContain('osc');
    s.toolStop();
    expect(log.some((l) => l.startsWith('stop:'))).toBe(true);
  });

  it('is silent when muted, and the falling tree ends in a thud', () => {
    const { ctx, log } = fakeAudio();
    const s = new SimSound(() => ctx);
    s.setMuted(true);
    s.toolStart('chainsaw');
    s.treeFall(1400);
    s.passPing();
    expect(log).toEqual([]);
    s.setMuted(false);
    s.treeFall(1400);
    expect(log.filter((l) => l === 'osc').length).toBeGreaterThanOrEqual(1);
    expect(log.filter((l) => l === 'noise').length).toBeGreaterThanOrEqual(1);
  });

  it('does nothing (and does not throw) where there is no WebAudio', () => {
    const s = new SimSound(() => null);
    expect(() => { s.toolStart('fire'); s.toolStop(); s.treeFall(1000); s.passPing(); }).not.toThrow();
  });
});

describe('walk mode', () => {
  const keys = (k: string) => ({ forward: k.includes('w'), back: k.includes('s'), left: k.includes('a'), right: k.includes('d') });

  it('walks forward in the direction you look, at eye height above the ground', () => {
    // yaw 0 = looking north (−z)
    const p = walkStep({ x: 0, z: 0 }, 0, keys('w'), 1, false);
    expect(p.z).toBeCloseTo(-WALK_MS, 5);
    expect(p.x).toBeCloseTo(0, 5);
    expect(p.y).toBeCloseTo(heightAt(p.x, p.z) + EYE_M, 6);
    const east = walkStep({ x: 0, z: 0 }, -Math.PI / 2, keys('w'), 1, false); // turned right → east (+x)
    expect(east.x).toBeCloseTo(WALK_MS, 5);
  });

  it('keeps the same speed diagonally, runs with Shift, stands still with no keys', () => {
    const d = walkStep({ x: 0, z: 0 }, 0, keys('wd'), 1, false);
    expect(Math.hypot(d.x, d.z)).toBeCloseTo(WALK_MS, 5);
    const r = walkStep({ x: 0, z: 0 }, 0, keys('w'), 1, true);
    expect(Math.hypot(r.x, r.z)).toBeCloseTo(RUN_MS, 5);
    expect(walkStep({ x: 3, z: 4 }, 0, keys(''), 1, false)).toMatchObject({ x: 3, z: 4 });
  });

  it('cannot walk off the simulated tile', () => {
    const p = walkStep({ x: HALF_M - 1, z: 0 }, -Math.PI / 2, keys('w'), 10, true);
    expect(p.x).toBeLessThan(HALF_M);
  });

  it('computes frames per second from frame times', () => {
    const times = Array.from({ length: 61 }, (_, k) => k * (1000 / 60));
    expect(fpsFrom(times)).toBe(60);
    expect(fpsFrom([0])).toBe(0);
  });
});
