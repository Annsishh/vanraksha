import { describe, it, expect } from 'vitest';
import { satelliteAt, scanLineZ, PASS_ANIM_MS, stageList, stageState } from '../src/sim/pass_anim';
import { HALF_M } from '../src/sim/geometry';
import { SCAN_STAGES } from '../backend/scan_stages';

// ---------------------------------------------------------------------------
// The satellite-pass animation and the live stage list (pure helpers).
// ---------------------------------------------------------------------------

describe('satellite pass animation', () => {
  it('flies north to south, high above the tile, then loops', () => {
    const start = satelliteAt(0), mid = satelliteAt(PASS_ANIM_MS / 2), end = satelliteAt(PASS_ANIM_MS * 0.999);
    expect(start.z).toBeLessThan(-HALF_M);       // starts beyond the north edge
    expect(end.z).toBeGreaterThan(HALF_M);       // ends beyond the south edge
    expect(Math.abs(mid.z)).toBeLessThan(60);    // overhead half-way
    expect(mid.y).toBeGreaterThan(500);
    expect(satelliteAt(PASS_ANIM_MS * 1.5).z).toBeCloseTo(satelliteAt(PASS_ANIM_MS * 0.5).z, 6); // loops
  });

  it('sweeps the scan line across the whole tile under the satellite', () => {
    expect(scanLineZ(0)).toBeCloseTo(-HALF_M, 6);
    expect(scanLineZ(PASS_ANIM_MS * 0.999)).toBeGreaterThan(HALF_M - 5);
    for (let t = 0; t < PASS_ANIM_MS; t += 250) {
      expect(scanLineZ(t)).toBeGreaterThanOrEqual(-HALF_M);
      expect(scanLineZ(t)).toBeLessThanOrEqual(HALF_M);
    }
  });
});

describe('pipeline stages', () => {
  it('lists the real pipeline stages and marks done / active / to do', () => {
    const list = stageList();
    expect(list.slice(1)).toEqual(SCAN_STAGES);
    expect(stageState(list, 0, null)).toBe('active');           // nothing yet: the satellite is "passing"
    expect(stageState(list, 2, SCAN_STAGES[1])).toBe('active');
    expect(stageState(list, 1, SCAN_STAGES[1])).toBe('done');
    expect(stageState(list, 3, SCAN_STAGES[1])).toBe('todo');
  });
});
