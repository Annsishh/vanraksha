import { describe, it, expect, vi } from 'vitest';
import { MemoryStore } from '../backend/store';
import { BRIEF_CLAIM_TTL_SECONDS, briefText, csvName, riskBriefSweep, spotsCsv, storedBrief } from '../backend/riskmap/brief';
import { rankingKey } from '../backend/riskmap/rank';
import { riskMapChat, riskMapSettings } from '../backend/riskmap/settings';
import { telegramRiskSender } from '../backend/riskmap/telegram';
import { MAX_MESSAGE_CHARS } from '../backend/riskmap/deliver';
import type { RiskForest, RiskRanking, RiskSpot } from '../backend/riskmap/model';

// Tonight's list at 18:00 IST to the VanRakshak group: once per forest per
// day (even with two servers), retried when Telegram fails, with every spot
// in a CSV. Fake clock and fake Telegram only, never the real bot.

const at = (iso: string) => new Date(iso);
const EVENING = at('2026-12-06T13:00:00Z'); // 18:30 IST
const AFTERNOON = at('2026-12-06T11:00:00Z'); // 16:30 IST
const quiet = { log: () => {}, warn: () => {} };
const settings = riskMapSettings({} as NodeJS.ProcessEnv, 'ok');

const spot = (rank: number, extra: Partial<RiskSpot> = {}): RiskSpot => ({
  id: `rf_bandipur_p0_0_${rank}`, rank, forestId: 'rf_bandipur', partId: 'rf_bandipur_p0_0', lat: 11.6363 + rank / 1000, lng: 76.6159, points: 100, target: true,
  cells: 12, areaHa: 1.08, lowGround: 'valley', waterM: 280, waterSource: 'terrain', canopyPct: 100, tree: true, accessM: 1400, accessKind: 'road',
  reasons: ['valley or gully', 'stream (traced from terrain) 280 m', 'canopy 100%', 'road 1.4 km'], triggerIds: [], ...extra,
});
const ranking = (n: number, extra: Partial<RiskRanking> = {}): RiskRanking => ({
  forestId: 'rf_bandipur', at: EVENING.toISOString(), scored: 104508, top: 1046, cutoff: 100, target: 20369, partsReady: 1, partsTotal: 1,
  spots: Array.from({ length: n }, (_, i) => spot(i + 1)), ...extra,
});
const forest: RiskForest = {
  id: 'rf_bandipur', name: 'Bandipur', kind: 'protected_area', bbox: { minLng: 76.58, minLat: 11.61, maxLng: 76.68, maxLat: 11.71 },
  cellDegLng: 0.000275, cellDegLat: 0.00027, parts: [], createdAt: '2026-12-01T00:00:00Z',
};

async function seeded(rk: RiskRanking | null = ranking(30)) {
  const store = new MemoryStore(() => EVENING.getTime());
  await store.saveRiskForest(forest);
  if (rk) await store.setRiskBlob(rankingKey(forest.id), JSON.stringify(rk));
  return store;
}

describe('where Night watch posts', () => {
  it('posts to the VanRakshak group itself (no separate group)', () => {
    expect(riskMapChat({ TELEGRAM_CHAT_ID: '-1001234' } as NodeJS.ProcessEnv, true)).toEqual({ chatId: '-1001234', setup: 'ok' });
    expect(riskMapChat({ TELEGRAM_CHAT_ID: '-1001234' } as NodeJS.ProcessEnv, false)).toEqual({ chatId: null, setup: 'no_bot' });
    expect(riskMapChat({} as NodeJS.ProcessEnv, true)).toEqual({ chatId: null, setup: 'no_bot' });
  });

  it('reads its settings, with safe defaults', () => {
    expect(riskMapSettings({} as NodeJS.ProcessEnv)).toMatchObject({ briefTime: '18:00', tzOffsetMin: 330, topShare: 0.01, refreshDays: 30, maxParts: 25, maxForests: 20 });
    expect(riskMapSettings({ RISKMAP_BRIEF_TIME: '7:05', RISKMAP_TOP_SHARE: '0.02', RISKMAP_MAX_PARTS: '9' } as NodeJS.ProcessEnv)).toMatchObject({ briefTime: '07:05', topShare: 0.02, maxParts: 9 });
    expect(riskMapSettings({ RISKMAP_BRIEF_TIME: '25:00', RISKMAP_TOP_SHARE: '5', RISKMAP_TZ_OFFSET_MIN: 'x' } as NodeJS.ProcessEnv)).toMatchObject({ briefTime: '18:00', topShare: 0.01, tzOffsetMin: 330 });
  });

  it('sends the text, then the CSV as a file, to the configured chat', async () => {
    const post = vi.fn(async (_url: string, _body: any, _config?: any) => ({ data: { ok: true } }));
    await telegramRiskSender({ token: 'TEST_TOKEN', chatId: '-1001234', post }).brief('hello', 'rank\n1\n', 'night-watch.csv');
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[0][0]).toContain('/sendMessage');
    expect(post.mock.calls[0][1]).toMatchObject({ chat_id: '-1001234', text: 'hello' });
    expect(post.mock.calls[1][0]).toContain('/sendDocument');
  });
});

describe('tonight\'s list', () => {
  it('lists the top spots with coordinates and map links, says what the points are, and fits Telegram', () => {
    const text = briefText(forest, ranking(30), [], settings, '2026-12-06');
    expect(text).toContain('Night watch · Bandipur · tonight\'s top 1% (2026-12-06)');
    expect(text).toContain('30 spots from the top 1% of 1,04,508 cells of 30 m');
    expect(text).toContain('1. 100 pts · TARGET (80+) · 11.63730, 76.61590 · 1.08 ha');
    expect(text).toContain('https://www.google.com/maps?q=11.63730,76.61590&t=k');
    expect(text).toContain('Not a measured probability');
    expect(text).toContain('…and 20 more spots: every coordinate is in the CSV below');
    expect(text.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
    const long = briefText(forest, ranking(10, { spots: Array.from({ length: 10 }, (_, i) => spot(i + 1, { reasons: ['x'.repeat(500)] })) }), [], settings, '2026-12-06');
    expect(long.length).toBeLessThanOrEqual(MAX_MESSAGE_CHARS);
  });

  it('says when it is based on only some of the parts, and lists the alerts of the last day', () => {
    const t = briefText(forest, ranking(3, { partsReady: 3, partsTotal: 9 }), [{
      id: 'trg_1', key: 'k', kind: 'night_fire', forestId: forest.id, forestName: 'Bandipur', coords: { lat: 11.65, lng: 76.62 },
      at: '2026-12-05T20:10:00Z', foundAt: '2026-12-05T23:00:00Z', nearest: { lat: 11.651, lng: 76.62, distanceM: 140, points: 100 },
    }], settings, '2026-12-06');
    expect(t).toContain('Based on 3 of 9 parts');
    expect(t).toContain('Night heat at 01:40 IST, 11.65000, 76.62000 (140 m from a top spot)');
  });

  it('puts every spot in the CSV, safely quoted', () => {
    const csv = spotsCsv([spot(1, { reasons: ['valley, gully', 'say "hi"'] }), spot(2)]);
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('rank,lat,lng,points,target_80_plus,area_ha,low_ground,water_m,water_source,canopy_pct,access_m,access_kind,triggers_nearby,reasons,map');
    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain('"valley, gully; say ""hi"""');
    expect(csvName({ name: 'Bandipur National Park' }, '2026-12-06')).toBe('night-watch-bandipur-national-park-2026-12-06.csv');
  });
});

describe('the 18:00 sweep', () => {
  it('waits for 18:00 IST, then sends each forest once a day, even with two servers', async () => {
    const store = await seeded();
    const send = { brief: vi.fn(async () => {}) };
    expect((await riskBriefSweep({ store, settings, send, now: () => AFTERNOON, log: quiet })).outcome).toBe('not_yet');
    expect(send.brief).not.toHaveBeenCalled();
    expect(await riskBriefSweep({ store, settings, send, now: () => EVENING, log: quiet })).toEqual({ outcome: 'done', sent: ['rf_bandipur'], failed: [] });
    expect(await riskBriefSweep({ store, settings, send, now: () => EVENING, log: quiet })).toEqual({ outcome: 'done', sent: [], failed: [] }); // second server
    expect(send.brief).toHaveBeenCalledTimes(1);
    const [text, csv, filename] = send.brief.mock.calls[0] as unknown as [string, string, string];
    expect(text).toContain('Bandipur');
    expect(csv.split('\n')).toHaveLength(32); // header + 30 spots + final newline
    expect(filename).toBe('night-watch-bandipur-2026-12-06.csv');
    expect(await storedBrief(store, '2026-12-06', 'rf_bandipur')).toMatchObject({ state: 'sent', spots: 30 });
    expect(BRIEF_CLAIM_TTL_SECONDS).toBeGreaterThan(24 * 3600);
  });

  it('gives the day back when Telegram fails, so the next check sends it', async () => {
    const store = await seeded();
    const down = { brief: vi.fn(async () => { throw new Error('Telegram: Bad Gateway'); }) };
    expect(await riskBriefSweep({ store, settings, send: down, now: () => EVENING, sleep: async () => {}, log: quiet })).toMatchObject({ failed: ['rf_bandipur'] });
    expect(down.brief).toHaveBeenCalledTimes(3);
    expect(await storedBrief(store, '2026-12-06', 'rf_bandipur')).toMatchObject({ state: 'failed', error: 'Telegram: Bad Gateway' });
    const up = { brief: vi.fn(async () => {}) };
    expect(await riskBriefSweep({ store, settings, send: up, now: () => EVENING, log: quiet })).toMatchObject({ sent: ['rf_bandipur'] });
  });

  it('sends nothing for a forest not mapped yet (and keeps its day), nothing without Telegram, nothing for a removed forest', async () => {
    const send = { brief: vi.fn(async () => {}) };
    const unmapped = await seeded(null);
    expect((await riskBriefSweep({ store: unmapped, settings, send, now: () => EVENING, log: quiet })).sent).toEqual([]);
    await unmapped.setRiskBlob(rankingKey(forest.id), JSON.stringify(ranking(2)));
    expect((await riskBriefSweep({ store: unmapped, settings, send, now: () => EVENING, log: quiet })).sent).toEqual(['rf_bandipur']); // mapped later that evening
    expect((await riskBriefSweep({ store: await seeded(), settings, send: null, now: () => EVENING, log: quiet })).outcome).toBe('no_channel');
    const demo = await seeded();
    await demo.saveRiskForest({ ...forest, demo: true, spotLimit: 5 });
    expect((await riskBriefSweep({ store: demo, settings, send, now: () => EVENING, log: quiet })).sent).toEqual([]); // the demo park is never sent
    const removed = await seeded();
    await removed.saveRiskForest({ ...forest, removedAt: EVENING.toISOString() });
    expect((await riskBriefSweep({ store: removed, settings, send, now: () => EVENING, log: quiet })).sent).toEqual([]);
  });
});
