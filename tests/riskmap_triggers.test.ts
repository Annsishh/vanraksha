import { describe, it, expect, vi } from 'vitest';
import { MemoryStore } from '../backend/store';
import type { FireHotspot } from '../backend/sources/firms';
import type { S1Scene, Backscatter } from '../backend/data_fetcher/sentinel1_fetcher';
import { encodeGrid } from '../backend/riskmap/codec';
import { cellCentre } from '../backend/riskmap/plan';
import { gridKey, rankForest, type LoadedPart } from '../backend/riskmap/rank';
import { FLAG } from '../backend/riskmap/rules';
import {
  firmsTime, handleRiskTrigger, nightFireCandidates, pickPassPair, radarCheck, radarDropClusters, satelliteName, triggerId, triggerText,
  type TriggerCandidate,
} from '../backend/riskmap/triggers';
import { retryTriggerNotices } from '../backend/riskmap/deliver';
import type { RiskForest, RiskPartPlan } from '../backend/riskmap/model';

// Blueprint step 2: a heat signature at night, on its own, near a predicted
// high-risk cell; a radar drop since the previous pass of the same orbit.
// One alert per event (Redis dedup), sent to the VanRakshak group with the
// real delivery result stored.

const NOW = new Date('2026-12-06T04:00:00Z'); // 09:30 IST
const quiet = { log: () => {}, warn: () => {} };

/** A 2 × 2 km part (66 × 66 cells) in Bandipur with one top cell in the middle. */
function setup() {
  const w = 66, h = 66, n = w * h;
  const plan: RiskPartPlan = { id: 'rf_bandipur_p0_0', bbox: { minLng: 76.6, minLat: 11.6, maxLng: 76.6 + w * 0.000275, maxLat: 11.6 + h * 0.00027 }, width: w, height: h };
  const score = new Uint8Array(n).fill(30);
  const top = 33 * w + 33;
  score[top] = 100;
  const grid = { width: w, height: h, score, flags: new Uint8Array(n).fill(FLAG.tree), waterDm: new Uint8Array(n).fill(30), canopy: new Uint8Array(n).fill(90), accessHm: new Uint8Array(n).fill(40) };
  const parts: LoadedPart[] = [{ plan, grid }];
  const forest: RiskForest = { id: 'rf_bandipur', name: 'Bandipur', kind: 'box', bbox: plan.bbox, cellDegLng: 0.000275, cellDegLat: 0.00027, parts: [plan], createdAt: '2026-12-01T00:00:00Z' };
  const { masks } = rankForest(forest, parts, [], { topShare: 1 / n, now: NOW }); // exactly the one top cell
  return { forest, plan, parts, masks, grid, topAt: cellCentre(plan, top) };
}

const fire = (p: { lat: number; lng: number }, extra: Partial<FireHotspot> = {}): FireHotspot => ({
  lat: p.lat, lng: p.lng, date: '2026-12-05', time: '2010', confidence: 'n', frp: 1.8, distanceKm: 0, daynight: 'N', satellite: 'N20', ...extra,
});
const offset = (p: { lat: number; lng: number }, northM: number, eastM = 0) => ({ lat: p.lat + northM / 111000, lng: p.lng + eastM / (111320 * Math.cos((p.lat * Math.PI) / 180)) });

describe('night heat near a top-1 % cell', () => {
  it('reads FIRMS times and satellite names', () => {
    expect(firmsTime({ date: '2026-12-05', time: '2010' })).toBe('2026-12-05T20:10:00.000Z');
    expect(firmsTime({ date: '2026-12-05', time: '45' })).toBe('2026-12-05T00:45:00.000Z');
    expect(firmsTime({ date: 'bad', time: '1' })).toBeNull();
    expect([satelliteName('N'), satelliteName('N20'), satelliteName('N21')]).toEqual(['Suomi NPP', 'NOAA-20', 'NOAA-21']);
  });

  it('raises one alert for a lone night detection within 500 m of a top cell', () => {
    const { forest, parts, masks, topAt } = setup();
    const c = nightFireCandidates(forest, parts, masks, [fire(offset(topAt, 300))], NOW);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ kind: 'night_fire', forestId: 'rf_bandipur', at: '2026-12-05T20:10:00.000Z', fire: { satellites: ['NOAA-20'], detections: 1 } });
    expect(c[0].nearest.distanceM).toBeGreaterThan(250);
    expect(c[0].nearest.distanceM).toBeLessThan(350);
  });

  it('ignores day passes, far detections and spreading fires', () => {
    const { forest, parts, masks, topAt } = setup();
    expect(nightFireCandidates(forest, parts, masks, [fire(topAt, { daynight: 'D' })], NOW)).toEqual([]);
    expect(nightFireCandidates(forest, parts, masks, [fire(offset(topAt, 800))], NOW)).toEqual([]);
    // Another fire pixel 1.2 km away within hours: a spreading fire, not a camp
    expect(nightFireCandidates(forest, parts, masks, [fire(topAt), fire(offset(topAt, 0, 1200), { time: '2100' })], NOW)).toEqual([]);
    // Old detections (more than 36 h) are not news
    expect(nightFireCandidates(forest, parts, masks, [fire(topAt, { date: '2026-12-03' })], NOW)).toEqual([]);
  });

  it('counts the same spot seen by two satellites as one fire, and a second night as a new one', () => {
    const { forest, parts, masks, topAt } = setup();
    const c = nightFireCandidates(forest, parts, masks, [
      fire(topAt, { satellite: 'N', time: '2010', frp: 1.2 }),
      fire(offset(topAt, 200), { satellite: 'N20', time: '2100', frp: 2.5 }),
    ], NOW);
    expect(c).toHaveLength(1);
    expect(c[0].fire).toMatchObject({ satellites: ['Suomi NPP', 'NOAA-20'], detections: 2, frpMw: 2.5 });
    const twoNights = nightFireCandidates(forest, parts, masks, [fire(topAt, { date: '2026-12-04', time: '2010' }), fire(topAt)], NOW);
    expect(twoNights).toHaveLength(2);
    expect(new Set(twoNights.map((x) => x.key)).size).toBe(2);
  });
});

describe('radar change near a top-1 % cell', () => {
  const scene = (id: string, datetime: string, orbit = 63, state = 'descending'): S1Scene => ({ id, datetime, relativeOrbit: orbit, orbitState: state });

  it('compares the newest pass with the previous one from the same orbit, at least 5 days apart', () => {
    const pair = pickPassPair([scene('a', '2026-12-04T00:40:00Z'), scene('b', '2026-12-01T12:50:00Z', 136, 'ascending'), scene('c', '2026-11-28T00:40:00Z'), scene('d', '2026-11-22T00:40:00Z')]);
    expect(pair).toMatchObject({ latest: { id: 'a' }, previous: { id: 'c' } });
    expect(pickPassPair([scene('a', '2026-12-04T00:40:00Z'), scene('b', '2026-12-01T00:40:00Z', 136)])).toBeNull();
  });

  const backscatter = (w: number, h: number, vh: number, drop?: { cells: number[]; to: number }): Backscatter => {
    const v = new Float32Array(w * h).fill(vh);
    for (const i of drop?.cells ?? []) v[i] = drop!.to;
    return { width: w, height: h, vh: v, vv: new Float32Array(w * h).fill(0.2), valid: new Uint8Array(w * h).fill(1) };
  };

  it('finds a patch where VH fell 3 dB or more on canopy, not single-pixel speckle', () => {
    const w = 20, h = 20;
    const block = [5, 6, 7].flatMap((r) => [5, 6, 7].map((c) => r * w + c));
    const before = backscatter(w, h, 0.05);                              // −13 dB: canopy
    const after = backscatter(w, h, 0.05, { cells: [...block, 15 * w + 15], to: 0.01 }); // 3×3 patch to −20 dB, plus one speckle pixel
    const score = new Uint8Array(w * h).fill(50);
    const clusters = radarDropClusters(after, before, score, w, h);
    expect(clusters).toHaveLength(1);
    expect(clusters[0].cells).toBe(5); // the 3×3 smoothing that removes speckle also softens the patch's corners
    expect(clusters[0].dropDb).toBeGreaterThanOrEqual(3);
    score.fill(255); // cells not scored (fields, villages) are ignored
    expect(radarDropClusters(after, before, score, w, h)).toEqual([]);
  });

  it('publishes a candidate when the patch is within 100 m of a top cell, once per pass', async () => {
    const { forest, plan, grid } = setup();
    const store = new MemoryStore(() => NOW.getTime());
    await store.saveRiskForest(forest);
    await store.setRiskBlob(gridKey(plan.id), encodeGrid(grid));
    const top = 33 * plan.width + 33;
    const patch = [-1, 0, 1].flatMap((dr) => [-1, 0, 1].map((dc) => top + dr * plan.width + dc));
    const radar = {
      scenes: async () => [scene('S1_new', '2026-12-04T00:40:00Z'), scene('S1_old', '2026-11-22T00:40:00Z')],
      backscatter: async (id: string) => (id === 'S1_new' ? backscatter(plan.width, plan.height, 0.05, { cells: patch, to: 0.01 }) : backscatter(plan.width, plan.height, 0.05)),
    };
    const published: TriggerCandidate[] = [];
    const state = { id: plan.id, forestId: forest.id, status: 'ready' as const };
    const r = await radarCheck(forest, plan, state, { store, radar, publishTrigger: async (c) => { published.push(c); }, topShare: 1 / (plan.width * plan.height), now: () => NOW, log: quiet });
    expect(r).toMatchObject({ latestScene: 'S1_new', latestDate: '2026-12-04', referenceDate: '2026-11-22', changes: 1 });
    expect(published[0]).toMatchObject({ kind: 'radar_drop', radar: { latestDate: '2026-12-04', referenceDate: '2026-11-22', orbit: '63 descending' } });
    expect(published[0].nearest.distanceM).toBeLessThanOrEqual(100);
    // The same pass is not checked twice
    const again = await radarCheck(forest, plan, { ...state, radar: r }, { store, radar, publishTrigger: async (c) => { published.push(c); }, topShare: 0.01, now: () => NOW, log: quiet });
    expect(again.latestScene).toBe('S1_new');
    expect(published).toHaveLength(1);
    // A pass 17 days old is not news: no alert
    const late = new Date('2026-12-21T04:00:00Z');
    const stale = await radarCheck(forest, plan, { ...state }, { store, radar, publishTrigger: async (c) => { published.push(c); }, topShare: 0.01, now: () => late, log: quiet });
    expect(stale.error).toContain('too old');
    expect(published).toHaveLength(1);
  });
});

describe('the trigger consumer (Kafka risk-triggers)', () => {
  const candidate = (): TriggerCandidate => {
    const { forest, parts, masks, topAt } = setup();
    return nightFireCandidates(forest, parts, masks, [fire(offset(topAt, 300))], NOW)[0];
  };

  it('saves once (Redis dedup), sends to the VanRakshak group and records the result', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const sent: string[] = [];
    const deps = { store, send: { message: async (t: string) => { sent.push(t); } }, tzOffsetMin: 330, topShare: 0.01, now: () => NOW, sleep: async () => {}, log: quiet };
    const c = candidate();
    expect(await handleRiskTrigger(c, deps)).toBe('saved');
    expect(await handleRiskTrigger(c, deps)).toBe('duplicate'); // redelivered by Kafka, or found again an hour later
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('NIGHT HEAT near a high-risk spot · Bandipur');
    expect(sent[0]).toContain('01:40 IST, 6 Dec'); // 20:10 UTC
    expect(sent[0]).toContain('https://www.google.com/maps?q=');
    expect(sent[0]).toContain('can be a campfire');
    const t = await store.getRiskTrigger(triggerId(c.key));
    expect(t?.notice).toMatchObject({ state: 'sent', attempts: 1 });
    expect(await handleRiskTrigger({ nonsense: true }, deps)).toBe('invalid');
  });

  it('keeps trying when Telegram is down, then sends it marked late', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const down = { message: vi.fn(async () => { throw new Error('Telegram: Bad Gateway'); }) };
    const c = candidate();
    await handleRiskTrigger(c, { store, send: down, tzOffsetMin: 330, topShare: 0.01, now: () => NOW, sleep: async () => {}, log: quiet });
    expect(down.message).toHaveBeenCalledTimes(3);
    expect((await store.getRiskTrigger(triggerId(c.key)))?.notice).toMatchObject({ state: 'failed', attempts: 3 });
    const sent: string[] = [];
    const later = new Date(NOW.getTime() + 10 * 60e3);
    const r = await retryTriggerNotices({ store, send: { message: async (t) => { sent.push(t); } }, tzOffsetMin: 330, now: () => later, log: quiet });
    expect(r).toEqual({ tried: 1, sent: 1 });
    expect(sent[0]).toMatch(/^\(Sent late: Telegram could not be reached when this was found at 09:30 IST, 6 Dec\.\)/);
    expect((await store.getRiskTrigger(triggerId(c.key)))?.notice).toMatchObject({ state: 'sent', attempts: 4 });
    expect(await retryTriggerNotices({ store, send: { message: async () => {} }, tzOffsetMin: 330, now: () => later, log: quiet })).toEqual({ tried: 0, sent: 0 });
  });

  it('stores the trigger with Telegram off when the bot is not set up', async () => {
    const store = new MemoryStore(() => NOW.getTime());
    const c = candidate();
    await handleRiskTrigger(c, { store, send: null, tzOffsetMin: 330, topShare: 0.01, now: () => NOW, log: quiet });
    expect((await store.getRiskTrigger(triggerId(c.key)))?.notice?.state).toBe('off');
  });

  it('words a radar change honestly', () => {
    const t = triggerText({ ...candidate(), kind: 'radar_drop', fire: undefined, radar: { dropDb: 4.2, cells: 5, areaHa: 0.45, latestDate: '2026-12-04', referenceDate: '2026-11-22', orbit: '63 descending' } }, 330);
    expect(t).toContain('RADAR CHANGE');
    expect(t).toContain('fell 4.2 dB over 0.45 ha between 2026-11-22 and 2026-12-04');
    expect(t).toContain('only a possible sign');
  });
});
