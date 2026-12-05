import { describe, it, expect } from 'vitest';
import { parseRoute } from '../src/lib/route';
import { tileState, etaMinutes } from '../src/autopilot/status';

// Autopilot view: deep link, tile colours (what officers read off the map) and the ETA.

describe('Autopilot view helpers', () => {
  it('opens a run from a link', () => {
    expect(parseRoute('#/app/autopilot/reg_k3mct2q1')).toEqual({ page: 'app', tab: 'autopilot', region: 'reg_k3mct2q1' });
  });

  it('colours tiles by what happened to them', () => {
    expect(tileState({ s: 'queued' })).toBe('queued');
    expect(tileState({ s: 'done', lossHa: 0.1 })).toBe('clear');
    expect(tileState({ s: 'done', lossHa: 0.7 })).toBe('suspected');
    expect(tileState({ s: 'done', lossHa: 3, flagged: true })).toBe('flagged');
    expect(tileState({ s: 'done', lossHa: 3, flagged: true, watchId: 'reg_x_t4' })).toBe('scanned');
    expect(tileState({ s: 'no_data' })).toBe('no_data');
  });

  it('estimates the time left from the run\'s own pace', () => {
    const t0 = '2026-12-05T10:00:00Z';
    expect(etaMinutes(t0, 240, 160, Date.parse('2026-12-05T10:04:00Z'))).toBe(8); // 80 done in 4 min → 160 left ≈ 8 min
    expect(etaMinutes(t0, 240, 0, Date.parse('2026-12-05T10:04:00Z'))).toBeNull();
    expect(etaMinutes(t0, 240, 240, Date.parse('2026-12-05T10:04:00Z'))).toBeNull();
  });
});
