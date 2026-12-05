import { describe, it, expect } from 'vitest';
import { matchDistricts, planLine, outlineBounds } from '../src/autopilot/helpers';

// ---------------------------------------------------------------------------
// Autopilot popup helpers (pure): instant district search, plan summary text,
// and the map frame for a district outline.
// ---------------------------------------------------------------------------

const list = ['Bagalkot', 'Bangalore', 'Bangalore Rural', 'Bellary', 'Chikmagalur', 'Kodagu', 'Uttara Kannada', 'Dakshina Kannada']
  .map((name) => ({ id: name.toLowerCase().replace(/ /g, '-'), name, state: 'Karnataka', bbox: { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 } }));

describe('matchDistricts', () => {
  it('matches case-insensitively, names that start with the query first', () => {
    expect(matchDistricts(list, 'kann').map((d) => d.name)).toEqual(['Dakshina Kannada', 'Uttara Kannada']);
    expect(matchDistricts(list, 'ba').map((d) => d.name).slice(0, 3)).toEqual(['Bagalkot', 'Bangalore', 'Bangalore Rural']);
    expect(matchDistricts(list, '  KODA ').map((d) => d.name)).toEqual(['Kodagu']);
  });
  it('returns everything (alphabetical) for an empty query', () => {
    expect(matchDistricts(list, '')).toHaveLength(list.length);
    expect(matchDistricts(list, '')[0].name).toBe('Bagalkot');
  });
  it('also finds the old/alternative spelling of renamed districts', () => {
    expect(matchDistricts(list, 'ballari').map((d) => d.name)).toEqual(['Bellary']);
    expect(matchDistricts(list, 'bengaluru').map((d) => d.name)).toEqual(['Bangalore', 'Bangalore Rural']);
  });
});

describe('planLine', () => {
  it('summarises a plan in one line', () => {
    expect(planLine({ totalTiles: 5445, forestTiles: 239, areaSqKm: 8383, estMinutes: 8 }))
      .toBe('8,383 km² · 5,445 tiles of 1.28 km · 239 with forest · ~8 min');
  });
});

describe('outlineBounds', () => {
  it('frames all rings', () => {
    expect(outlineBounds([[[76, 15], [77, 15], [77, 16], [76, 15]], [[78, 14], [78.5, 14], [78.5, 14.5], [78, 14]]]))
      .toEqual([[14, 76], [16, 78.5]]);
    expect(outlineBounds([])).toBeNull();
  });
});
