import { describe, it, expect, vi } from 'vitest';
import { groupForNotification } from '../backend/alerts/evaluate';
import { handleAlertEvent } from '../backend/alerts/notifier';
import { formatText } from '../backend/alerts/channels';
import { voiceScript } from '../backend/alerts/i18n';
import { dueForEscalation } from '../backend/ranger';
import { MemoryStore, type AlertEvent } from '../backend/store';

// One clearing inside a protected area raised 3 alerts → 3 messages and 3 calls.
// Now one message per scan names the others; they stay in the feed, quietly.

const base = { aoi_id: 'aoi_g1', message: 'm', coords: { lat: 11.08, lng: 76.44 }, name: 'n', createdAt: '2026-12-05T08:00:00Z' };
const scan = (): AlertEvent[] => [
  { ...base, id: 'alt_recentg', type: 'recent_clearing', severity: 'critical', title: 'Fresh clearing', dedupKey: 'k_recent' },
  { ...base, id: 'alt_illegal', type: 'likely_illegal', severity: 'critical', title: 'Likely illegal clearing', dedupKey: 'k_illegal' },
  { ...base, id: 'alt_protect', type: 'protected_area', severity: 'critical', title: 'Forest loss inside protected area', dedupKey: 'k_pa' },
];
const channel = () => ({ name: 'telegram', enabled: true, send: vi.fn(async () => ({ channel: 'telegram', ok: true })) });

describe('one message per scan', () => {
  it('the most telling alert carries the message and names the others; the others are quiet', () => {
    const [main, ...rest] = groupForNotification(scan());
    expect(main.type).toBe('likely_illegal');
    expect(main.also!.map((a) => a.type)).toEqual(['recent_clearing', 'protected_area']);
    expect(rest.every((e) => e.quiet && e.groupedWith === 'alt_illegal')).toBe(true);
    expect(formatText(main)).toContain('Also flagged in this scan: Fresh clearing; Forest loss inside protected area');
    expect(voiceScript(main, 'en')).toContain('Also flagged in this scan');
    expect(groupForNotification([scan()[0]])).toEqual([scan()[0]]); // a lone alert is unchanged
  });

  it('sends once; every alert still lands in the feed; no escalation call for the quiet ones', async () => {
    const store = new MemoryStore();
    const ch = channel();
    for (const e of groupForNotification(scan())) await handleAlertEvent(e, { store, channels: [ch] });
    expect(ch.send).toHaveBeenCalledTimes(1);
    const feed = await store.listAlerts();
    expect(feed.map((a) => a.id).sort()).toEqual(['alt_illegal', 'alt_protect', 'alt_recentg']);
    const due = dueForEscalation(feed, [], [], [], new Date('2026-12-05T09:00:00Z'), 15);
    expect(due.map((a) => a.id)).toEqual(['alt_illegal']);
  });

  it('a quiet alert is still sent when its main alert was suppressed as a duplicate', async () => {
    const store = new MemoryStore();
    await store.claimAlert('k_illegal', 3600); // the illegal-clearing message went out on an earlier scan
    const ch = channel();
    for (const e of groupForNotification(scan())) await handleAlertEvent(e, { store, channels: [ch] });
    expect(ch.send).toHaveBeenCalledTimes(2); // fresh clearing + protected area: new news
  });
});
