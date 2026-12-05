import { describe, it, expect } from 'vitest';
import { inferDrivers, computePriority, lostAreaSqKm, yoloCorroborated, type DriverContext } from '../backend/analysis/drivers';
import { estimateCarbon, CO2_PER_C } from '../backend/analysis/carbon';
import { assessRisk } from '../backend/analysis/risk';
import { CHANGE_CLASSES, type LandChangeResult, type ChangeClass } from '../backend/analysis/land_change';

function lc(areas: Partial<Record<ChangeClass, number>>, validSqKm = 1.6384): LandChangeResult {
  const classes = Object.fromEntries(CHANGE_CLASSES.map((c) => {
    const a = areas[c] ?? 0;
    return [c, { pixels: Math.round(a / 0.0001), area_sqkm: a, share: a / validSqKm }];
  })) as LandChangeResult['classes'];
  return { beforeDate: '2025-12-01', afterDate: '2026-12-01', validShare: 1, pixelAreaSqKm: 0.0001, classes,
    forestShareBefore: 0.9, forestShareAfter: 0.8, changeMapBase64: '', method: 'test' };
}

const ctx = (over: Partial<DriverContext>): DriverContext => ({
  landChange: null, yoloGrowthSqKm: null, landuse: [], isroClasses: [], fires: [], ...over,
});

describe('inferDrivers', () => {
  it('calls bare soil next to a mapped quarry "Mining expansion" with high confidence', () => {
    const [d] = inferDrivers(ctx({
      landChange: lc({ bare_soil: 0.05 }),
      landuse: [{ kind: 'mining', tag: 'landuse=quarry', name: 'Iron ore quarry' }],
    }));
    expect(d.type).toBe('mining');
    expect(d.label).toBe('Mining expansion');
    expect(d.confidence).toBe('high');
    expect(d.evidence.join(' ')).toMatch(/5\.0 ha.*bare soil/);
    expect(d.evidence.join(' ')).toMatch(/Iron ore quarry/);
  });

  it('uses ISRO LULC mining classes as evidence too', () => {
    const [d] = inferDrivers(ctx({
      landChange: lc({ bare_soil: 0.05 }),
      isroClasses: [{ level1: 'Wastelands', level2: 'Mining', code: '14' }],
    }));
    expect(d.confidence).toBe('high');
    expect(d.evidence).toContain('ISRO LULC: Wastelands / Mining');
  });

  it('without map evidence bare soil is only "possible mining" (medium)', () => {
    const [d] = inferDrivers(ctx({ landChange: lc({ bare_soil: 0.05 }) }));
    expect(d.label).toMatch(/possible mining/);
    expect(d.confidence).toBe('medium');
  });

  it('flags industrial expansion from built-up change + OSM industrial land', () => {
    const [d] = inferDrivers(ctx({
      landChange: lc({ built_up: 0.03 }),
      landuse: [{ kind: 'industrial', tag: 'landuse=industrial', name: null }],
    }));
    expect(d.type).toBe('industrial');
    expect(d.confidence).toBe('high');
  });

  it('combines a burn scar with FIRMS hotspots', () => {
    const [d] = inferDrivers(ctx({
      landChange: lc({ burned: 0.02 }),
      fires: [{ lat: 0, lng: 0, date: '2026-12-01', time: '0800', confidence: 'h', frp: 5, distanceKm: 1.2 }],
    }));
    expect(d.type).toBe('fire');
    expect(d.confidence).toBe('high');
    expect(d.evidence.join(' ')).toMatch(/1 NASA FIRMS hotspot/);
  });

  it('does not report logging from YOLO growth that spectral change contradicts (regression: Kodagu 0 → 0 → 0.065)', () => {
    expect(inferDrivers(ctx({ landChange: lc({}), yoloGrowthSqKm: 0.065 }))).toEqual([]);
  });

  it('uses YOLO growth (low confidence) only when there is no spectral check', () => {
    const [d] = inferDrivers(ctx({ landChange: null, yoloGrowthSqKm: 0.065 }));
    expect(d).toMatchObject({ type: 'logging', confidence: 'low' });
    expect(d.area_sqkm).toBeCloseTo(0.065);
    expect(d.evidence[0]).toMatch(/YOLOv11.*grew by 6\.5 ha/);
  });

  it('YOLO growth raises spectral canopy loss to high confidence', () => {
    const [d] = inferDrivers(ctx({ landChange: lc({ vegetation_loss: 0.03 }), yoloGrowthSqKm: 0.02 }));
    expect(d).toMatchObject({ type: 'logging', confidence: 'high' });
    expect(d.area_sqkm).toBeCloseTo(0.03);
  });

  it('treats a dark "burn" at a mapped mine with no fire detection as ore/spoil (regression: Sandur iron ore)', () => {
    const drivers = inferDrivers(ctx({
      landChange: lc({ bare_soil: 0.02, burned: 0.012 }),
      landuse: [{ kind: 'mining', tag: 'resource=iron_ore', name: null }],
    }));
    expect(drivers.map((d) => d.type)).toEqual(['mining']);
    expect(drivers[0].area_sqkm).toBeCloseTo(0.032);
    expect(drivers[0].evidence.join(' ')).toMatch(/dark surface/);
  });

  it('keeps the fire driver at a mine when FIRMS confirms a fire', () => {
    const types = inferDrivers(ctx({
      landChange: lc({ burned: 0.012 }),
      landuse: [{ kind: 'mining', tag: 'landuse=quarry', name: null }],
      fires: [{ lat: 0, lng: 0, date: '2026-12-01', time: '0800', confidence: 'h', frp: 5, distanceKm: 1 }],
    })).map((d) => d.type);
    expect(types).toEqual(['fire']);
  });

  it('ignores speckle below the minimum area', () => {
    expect(inferDrivers(ctx({ landChange: lc({ bare_soil: 0.001, built_up: 0.002 }), yoloGrowthSqKm: 0.001 }))).toEqual([]);
  });

  it('orders the most serious causes first', () => {
    const types = inferDrivers(ctx({ landChange: lc({ vegetation_loss: 0.05, bare_soil: 0.05, regrowth: 0.05 }) })).map((d) => d.type);
    expect(types).toEqual(['mining', 'logging', 'regrowth']);
  });
});

describe('lostAreaSqKm', () => {
  it('sums spectral loss classes (not water or regrowth) and ignores YOLO when spectral exists', () => {
    expect(lostAreaSqKm(lc({ vegetation_loss: 0.01, bare_soil: 0.02, water: 0.5, regrowth: 0.5 }), 0.001)).toBeCloseTo(0.03);
    expect(lostAreaSqKm(lc({ vegetation_loss: 0.01 }), 0.2)).toBeCloseTo(0.01);
  });
  it('falls back to YOLO growth — never the YOLO total — without spectral data', () => {
    expect(lostAreaSqKm(null, 0.2)).toBeCloseTo(0.2);
    expect(lostAreaSqKm(null, -1)).toBe(0);
    expect(lostAreaSqKm(null, null)).toBe(0);
  });
});

describe('yoloCorroborated', () => {
  it('is true without a spectral check, and only with real spectral loss otherwise', () => {
    expect(yoloCorroborated(null)).toBe(true);
    expect(yoloCorroborated(lc({ vegetation_loss: 0.0027, bare_soil: 0.0001 }))).toBe(false);
    expect(yoloCorroborated(lc({ vegetation_loss: 0.01 }))).toBe(true);
  });
});

describe('computePriority', () => {
  const mining = { type: 'mining' as const, label: 'Mining expansion', area_sqkm: 0.05, confidence: 'high' as const, evidence: [] };

  it('is critical for any threat inside a strictly protected area', () => {
    const r = computePriority({ trend: 'stable', drivers: [mining], protectedAreas: [{ name: 'Nagarhole National Park', kind: 'National Park', strict: true }] });
    expect(r.priority).toBe('critical');
    expect(r.reasons.join(' ')).toMatch(/Nagarhole/);
  });
  it('does not escalate for broad proposed zones (e.g. eco-sensitive areas)', () => {
    const r = computePriority({ trend: 'stable', drivers: [mining], protectedAreas: [{ name: 'Western Ghats Eco-sensitive Area', kind: 'Eco Sensitive Area', strict: false }] });
    expect(r.priority).toBe('high');
  });
  it('drops a YOLO-only trend that spectral change contradicts', () => {
    const r = computePriority({ trend: 'new_clearing', drivers: [], protectedAreas: [], yoloCorroborated: false });
    expect(r.priority).toBe('low');
    expect(r.reasons.join(' ')).toMatch(/not confirmed/);
    expect(computePriority({ trend: 'active_deforestation', drivers: [], protectedAreas: [], yoloCorroborated: false }).priority).toBe('low');
  });
  it('is high for active deforestation or a high-confidence cause', () => {
    expect(computePriority({ trend: 'active_deforestation', drivers: [], protectedAreas: [] }).priority).toBe('high');
    expect(computePriority({ trend: 'stable', drivers: [mining], protectedAreas: [] }).priority).toBe('high');
  });
  it('is medium for an unconfirmed new clearing', () => {
    expect(computePriority({ trend: 'new_clearing', drivers: [], protectedAreas: [] }).priority).toBe('medium');
  });
  it('is low when nothing changed, even inside a protected area', () => {
    const r = computePriority({ trend: 'stable', drivers: [], protectedAreas: [{ name: 'X', kind: 'National Park', strict: true }] });
    expect(r.priority).toBe('low');
    expect(r.reasons).toContain('No significant change detected');
  });
  it('does not treat regrowth as a threat', () => {
    const regrowth = { ...mining, type: 'regrowth' as const, label: 'Vegetation regrowth' };
    expect(computePriority({ trend: 'stable', drivers: [regrowth], protectedAreas: [] }).priority).toBe('low');
  });
});

describe('estimateCarbon', () => {
  it('converts km² → ha → t C → t CO₂', () => {
    const c = estimateCarbon(0.065, 100);
    expect(c.lostHa).toBeCloseTo(6.5);
    expect(c.carbonTonnes).toBeCloseTo(650);
    expect(c.co2Tonnes).toBeCloseTo(650 * CO2_PER_C);
  });
  it('never goes negative', () => {
    expect(estimateCarbon(-1).co2Tonnes).toBe(0);
  });
});

describe('assessRisk', () => {
  const base = { meanSlopeDeg: 3, maxSlopeDeg: 5, past7dRainMm: 0, next3dRainMm: 0, lossShare: 0, downstreamPlaces: [], rivers: [] };

  it('is low on flat, dry, intact land', () => {
    const r = assessRisk(base);
    expect(r.level).toBe('low');
    expect(r.reasons).toEqual([]);
  });

  it('is high on steep, rain-soaked, cleared slopes above villages', () => {
    const r = assessRisk({ ...base, meanSlopeDeg: 28, maxSlopeDeg: 40, past7dRainMm: 220, lossShare: 0.12,
      downstreamPlaces: ['A', 'B', 'C', 'D', 'E'], rivers: ['Kaveri'] });
    expect(r.level).toBe('high');
    expect(r.score).toBe(11);
    expect(r.reasons.join(' ')).toMatch(/Kaveri/);
  });

  it('handles missing inputs as zero points', () => {
    expect(assessRisk({ ...base, meanSlopeDeg: null, past7dRainMm: null, next3dRainMm: null }).score).toBe(0);
  });
});
