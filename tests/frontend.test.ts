import { describe, it, expect } from 'vitest';
import jpeg from 'jpeg-js';
import { renderChangeMap } from '../backend/analysis/land_change';
import { parseRoute } from '../src/lib/route';
import { fmtHa, fmtTonnes, fmtPct, timeAgo, mapsLink, CLASS_ORDER, CLASS_META, PRIORITY_META } from '../src/lib/format';
import * as format from '../src/lib/format';
import { parseRoute as route } from '../src/lib/route';
import { CHANGE_CLASSES, CHANGE_COLORS } from '../backend/analysis/land_change';
import { buildReportPdf, pdfSafe } from '../src/lib/pdf';
import { LOSS_BINS, lossColor, VERDICT_META, BOUNDARY_GROUP } from '../src/lib/format';
import { boundsFromCorners, regionSize, MAX_TILES } from '../src/lib/region';
import { planRegion, MAX_REGION_TILES, REGION_TILE_KM } from '../backend/regions';
import { renderBoundaryOverlay } from '../backend/legal/assess';
import { USER_KINDS } from '../backend/legal/boundaries';
import type { AreaRecord } from '../backend/pipeline';

describe('routing', () => {
  it('shows the landing page first, then routes into the app tabs', () => {
    expect(parseRoute('')).toEqual({ page: 'landing' });
    expect(parseRoute('#how')).toEqual({ page: 'landing' });
    expect(parseRoute('#/app')).toEqual({ page: 'app', tab: 'scan' });
    expect(parseRoute('#/app/dashboard')).toEqual({ page: 'app', tab: 'dashboard' });
    expect(parseRoute('#/app/nope')).toEqual({ page: 'app', tab: 'scan' });
    expect(parseRoute('#/app/area/aoi_9u36mtgpl')).toEqual({ page: 'app', tab: 'scan', aoi: 'aoi_9u36mtgpl' });
    expect(parseRoute('#/app/area/<script>')).toEqual({ page: 'app', tab: 'scan' });
  });
});

describe('format helpers', () => {
  it('formats areas in hectares, switching to km² for large areas', () => {
    expect(fmtHa(0.065)).toBe('6.5 ha');
    expect(fmtHa(0.5529)).toBe('55 ha');
    expect(fmtHa(12)).toBe('12.0 km²');
    expect(fmtHa(null)).toBe('—');
  });
  it('formats tonnes, percents, times and links', () => {
    expect(fmtTonnes(1648)).toBe('1.6 kt');
    expect(fmtTonnes(85)).toBe('85 t');
    expect(fmtPct(0.374)).toBe('37.4%');
    expect(timeAgo(new Date(Date.now() - 3 * 3600e3).toISOString())).toBe('3 h ago');
    expect(timeAgo(undefined)).toBe('never');
    expect(mapsLink({ lat: 12.5, lng: 75.8 })).toBe('https://www.google.com/maps?q=12.50000,75.80000&t=k');
  });
  it('keeps UI legend colours and order identical to the backend change map', () => {
    expect(CLASS_ORDER).toEqual(CHANGE_CLASSES);
    for (const c of CHANGE_CLASSES) {
      const hex = '#' + CHANGE_COLORS[c].map((v) => v.toString(16).padStart(2, '0')).join('');
      expect(CLASS_META[c].color).toBe(hex);
    }
  });
  it('labels every priority (status colour is never used alone)', () => {
    for (const m of Object.values(PRIORITY_META)) expect(m.label).toBeTruthy();
  });
  it('ships no hard-coded demo locations (start points come from live hotspots and the watchlist)', () => {
    expect('PRESETS' in format).toBe(false);
  });
  it('routes to the new Accuracy and System tabs', () => {
    expect(route('#/app/accuracy')).toEqual({ page: 'app', tab: 'scan' }); // Accuracy tab removed; old links fall back
    expect(route('#/app/system')).toEqual({ page: 'app', tab: 'system' });
  });
});

describe('PDF evidence report', () => {
  const img = (r: number, g: number, b: number) => {
    const data = Buffer.alloc(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) data.set([r, g, b, 255], i * 4);
    return jpeg.encode({ data, width: 64, height: 64 }, 80).data.toString('base64');
  };
  const frame = (label: string, date: string, b64: string) => ({
    label, status: 'ok' as const, date, windowStart: '', windowEnd: '', sceneId: label, cloudFraction: 0.01, imageBase64: b64,
    detections: [{ class: 'Deforestation', confidence: 0.8, area_sqkm: 0.05, bbox: { x: 30, y: 30, width: 10, height: 10 } }],
  });
  const classes = Object.fromEntries(CHANGE_CLASSES.map((c) => [c, { pixels: 10, area_sqkm: 0.001, share: 0.01 }])) as any;
  const record: AreaRecord = {
    aoi_id: 'aoi_x', status: 'done', coords: { lat: 15.0583, lng: 76.6271 }, name: 'Sandur iron-ore belt', priority: 'high',
    priorityReasons: ['Mining expansion (high confidence)'], updatedAt: '2026-12-04T00:00:00Z', trend: 'stable',
    frames: [frame('T0', '2026-11-21', img(120, 90, 70)), frame('T-30', '2026-10-27', img(40, 80, 40)), frame('T-60', '2026-09-17', img(40, 80, 40))],
    baseline: frame('T-365', '2025-12-31', img(30, 90, 40)),
    landChange: { beforeDate: '2025-12-31', afterDate: '2026-11-21', validShare: 1, pixelAreaSqKm: 0.0001, classes,
      forestShareBefore: 0.48, forestShareAfter: 0.37, changeMapBase64: renderChangeMap(['bare_soil', null, null, 'burned'], 2, 2), method: 'rules' },
    drivers: [{ type: 'mining', label: 'Mining expansion', area_sqkm: 0.033, confidence: 'high', evidence: ['3.3 ha of forest turned to bare soil/rock', 'OSM resource=iron_ore'] }],
    lostSqKm: 0.0445, carbon: { lostHa: 4.45, carbonTonnes: 449, co2Tonnes: 1648, tcPerHa: 101, method: 'x' },
    isro: { state: 'Karnataka', layer: 'basemap:KA_LULC', centre: null, classes: [{ level1: 'Forest', level2: 'Scrub Forest', code: '10' }], forestBaseline: true, source: '' },
    protectedAreas: [{ name: 'Donimali Block', kind: 'Reserve Forest', status: 'Proposed', strict: false }],
    risk: { level: 'medium', score: 5, maxScore: 11, reasons: ['Steep terrain'], downstreamPlaces: ['Sandur'], rivers: [], inputs: {} as any, note: '' },
    fires: { enabled: false, days: 7, radiusKm: 10, hotspots: [], source: 'FIRMS' },
  };

  it('builds a PDF with imagery, change map and every section', () => {
    const doc = buildReportPdf(record, new Date('2026-12-04T00:00:00Z'));
    const bytes = Buffer.from(doc.output('arraybuffer'));
    expect(bytes.subarray(0, 5).toString()).toBe('%PDF-');
    expect(bytes.byteLength).toBeGreaterThan(5000);
    const text = bytes.toString('latin1');
    // 3 JPEGs (before, after, after-under-overlay) + the PNG change map
    expect((text.match(/\/Subtype \/Image/g) ?? []).length).toBeGreaterThanOrEqual(3);
  });

  it('adds legal, pass-to-pass and radar sections to the PDF', () => {
    const grey = (() => {
      const png = renderChangeMap(['vegetation_loss'], 1, 1);
      return png;
    })();
    const legal: any = { verdict: 'likely_illegal', headline: '2.0 ha cleared inside Donimali RF', reasons: ['Radar drop ≥ 3 dB'], lossSqKm: 0.02,
      insidePermittedSqKm: 0, insideRestrictedSqKm: 0.02, beyondPermittedSqKm: 0, unknownSqKm: 0,
      boundaries: [{ id: 'w', name: 'Donimali RF', kind: 'protected_area', source: 'wdpa', coverShare: 0.5, lossSqKm: 0.02 }],
      overlayBase64: grey, note: 'Lead for verification' };
    const t0 = record.frames![0];
    const doc = buildReportPdf({ ...record, legal,
      recent: { previous: { ...t0, label: 'PREVIOUS' }, latest: { ...t0, label: 'LATEST', date: '2026-12-01' }, gapDays: 10, change: record.landChange!, lostSqKm: 0.004, reliable: true },
      radar: { latestDate: '2026-11-19', referenceDates: ['2026-11-07'], orbit: 'descending orbit 63', validShare: 1, pixelAreaSqKm: 0.0004, lossSqKm: 0.025,
        lossShare: 0.01, canopyShare: 0.8, meanVhDbReference: -14, meanVhDbLatest: -15, latestImageBase64: grey, referenceImageBase64: grey,
        changeMapBase64: grey, method: 'VH drop ≥ 3 dB' } }, new Date('2026-12-04T00:00:00Z'));
    const text = Buffer.from(doc.output('arraybuffer')).toString('latin1');
    expect(text).toContain('Legal check');
    expect(text).toContain('Likely illegal');
    expect(text).toContain('Sentinel-1 radar 2026-11-19');
    expect(text).toContain('VH drop >= 3 dB');
    expect(text).not.toContain('≥');
  });

  it('works for a minimal record with no imagery', () => {
    const doc = buildReportPdf({ aoi_id: 'a', status: 'done', updatedAt: '2026-12-04T00:00:00Z' });
    expect(doc.getNumberOfPages()).toBe(1);
  });
});

describe('new tabs and region helpers', () => {
  it('routes to the region and boundaries tabs', () => {
    expect(parseRoute('#/app/region')).toEqual({ page: 'app', tab: 'region' });
    expect(parseRoute('#/app/boundaries')).toEqual({ page: 'app', tab: 'boundaries' });
    expect(parseRoute('#/app/region/reg_ab12')).toEqual({ page: 'app', tab: 'region', region: 'reg_ab12' });
  });

  it('client tile maths matches the backend planner', () => {
    const b = boundsFromCorners([15.022, 76.632], [15.0, 76.6]); // corners in any order
    expect(b).toEqual({ south: 15.0, west: 76.6, north: 15.022, east: 76.632 });
    const server = planRegion(b);
    const client = regionSize(b);
    expect([client.rows, client.cols]).toEqual([server.rows, server.cols]);
    expect(MAX_TILES).toBe(MAX_REGION_TILES);
    expect(REGION_TILE_KM).toBe(1.28);
  });

  it('colours tile loss with one hue, getting lighter as loss grows', () => {
    expect(lossColor(0.002)).toBeNull();
    expect(lossColor(0.006)).toBe('#6e4a07');
    expect(lossColor(0.5)).toBe('#f6c35b');
    const lum = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).reduce((a, v, i) => a + v * [0.2126, 0.7152, 0.0722][i], 0);
    const lums = [...LOSS_BINS].reverse().map((b) => lum(b.color));
    expect(lums).toEqual([...lums].sort((a, b) => a - b));
  });

  it('labels every legal verdict and boundary kind, and draws the same colours the server overlay uses', () => {
    expect(Object.keys(VERDICT_META).sort()).toEqual(['likely_illegal', 'no_loss', 'permitted', 'unverified']);
    for (const k of USER_KINDS) expect(BOUNDARY_GROUP[k].label).toBeTruthy();
    const bbox = { minLng: 0, minLat: 0, maxLng: 1, maxLat: 1 };
    const png = renderBoundaryOverlay([{ id: 'x', name: 'x', kind: 'mining_lease', source: 'user', bbox,
      rings: [[[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8], [0.2, 0.2]]] }], bbox, 64)!;
    expect(png).toBeTruthy();
  });

  it('makes text safe for jsPDF fonts', () => {
    expect(pdfSafe('drop ≥ 3 dB, 2025 → 2026, ≈5 t CO₂ — ok')).toBe('drop >= 3 dB, 2025 -> 2026, ~5 t CO2 — ok');
  });

});
