import { describe, it, expect } from 'vitest';
import { processMonitoringJob } from '../backend/pipeline';
import { onScanComplete } from '../backend/alerts/evaluate';
import { MemoryStore, type AlertEvent } from '../backend/store';
import { COVER, cellsInCircle, encodeCells } from '../backend/sim/model';
import { createSession, addCut, startPass, sessionWorld0 } from '../backend/sim/session';
import { buildSimDeps } from '../backend/sim/deps';
import { belowDetection } from '../src/sim/tools';

// ---------------------------------------------------------------------------
// Stretch items: a monsoon pass (no clear optical image) where Sentinel-1
// radar raises the alert on its own, and the "below detection limit" verdict
// for scattered single trees.
// ---------------------------------------------------------------------------

const NOW = new Date('2026-12-05T10:00:00Z');
const GHATS = { name: 'Western Ghats', kind: 'World Heritage Site (natural or mixed)', strict: true };

describe('cloudy (monsoon) pass', () => {
  it('has no clear optical image at all; radar sees the clearing through the cloud and alerts on its own', async () => {
    const store = new MemoryStore();
    let s = createSession({ id: 'ses_monsoon', now: NOW, protectedAreas: [GHATS] });
    const w0 = sessionWorld0(s);
    s = startPass(addCut(s, 'clearfell', encodeCells(cellsInCircle(640, 640, 130).filter((i) => w0.cover[i] === COVER.FOREST)))); // ~5 ha
    let raised: AlertEvent[] = [];
    const deps = buildSimDeps(s, {
      store, context: { protectedAreas: async () => [GHATS] },
      afterScan: (r) => onScanComplete(r, { store, publisher: { publish: async () => {} } }),
    }, { cloudy: true, onEvents: (e) => { raised = e; } });

    expect(await deps.fetchRecentPair!(s.coords)).toBeNull(); // weeks of cloud: no clear pair either
    const rec = await processMonitoringJob({ aoi_id: s.aoi_id, coords: s.coords, simulation: true }, deps);
    expect(rec.landChange).toBeNull();
    expect(rec.recent).toBeNull();
    expect(rec.radar!.lossSqKm * 100).toBeGreaterThan(3);
    expect(rec.drivers!.map((d) => d.label).join(' ')).toMatch(/radar/i);
    expect(rec.lostSqKm! * 100).toBeGreaterThan(3); // the loss figure comes from radar
    expect(rec.priority).toBe('critical');
    expect(raised.map((e) => e.type)).toContain('radar_loss');
    expect(raised.every((e) => e.simulation)).toBe(true);
  });
});

describe('below the detection limit', () => {
  it('says why scattered trees raised nothing', () => {
    expect(belowDetection({ canopyLostHa: 0.12, lostHa: 0, alerts: [] })).toBe(true);
    expect(belowDetection({ canopyLostHa: 0.12, lostHa: 0, alerts: [{ id: 'a', type: 'fire', severity: 'high', title: 't' }] })).toBe(false);
    expect(belowDetection({ canopyLostHa: 2.5, lostHa: 2.4, alerts: [] })).toBe(false);
    expect(belowDetection({ canopyLostHa: 0, lostHa: 0, alerts: [] })).toBe(false); // nothing cut: nothing to explain
    // A 5 ha clear-fell hidden by monsoon cloud is not "below the detection limit"
    expect(belowDetection({ canopyLostHa: 5.5, lostHa: 0, alerts: [], cloudy: true })).toBe(false);
    expect(belowDetection({ canopyLostHa: 0.12, lostHa: 0, alerts: [], cloudy: true })).toBe(false);
  });
});
