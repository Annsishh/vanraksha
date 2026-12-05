import type { AlertEvent, Store } from '../store';
import type { Channel, AlertImages, DeliveryResult } from './channels';
import { sampleEvent, type Lang } from './i18n';

/** One clearing → one alert for this long, however many scans/sensors report it. */
export const DEDUP_TTL_SECONDS = 30 * 24 * 60 * 60;

/**
 * Handles one alert event from Kafka: Redis dedup, then fan-out to channels,
 * then records the alert (with delivery results) for the UI feed.
 * Never throws — a bad event must not block the consumer.
 */
export async function handleAlertEvent(
  event: AlertEvent,
  deps: { store: Store; channels: Channel[] }
): Promise<{ sent: boolean; reason?: string; event?: AlertEvent }> {
  try {
    const fresh = await deps.store.claimAlert(event.dedupKey, DEDUP_TTL_SECONDS);
    if (!fresh) {
      console.log(`[Alerts] Duplicate suppressed: ${event.dedupKey}`);
      return { sent: false, reason: 'duplicate' };
    }

    // Covered by the main alert of the same scan (same Kafka partition, handled just before)?
    // If that one was suppressed as a duplicate, this one is new news: send it on its own.
    if (event.quiet && event.groupedWith && !(await deps.store.listAlerts(50)).some((a) => a.id === event.groupedWith)) {
      event = { ...event, quiet: false };
    }
    if (event.quiet) {
      const recorded: AlertEvent = { ...event, deliveries: [{ channel: 'grouped', ok: true, detail: 'in the message of the main alert of this scan' }] };
      await deps.store.pushAlert(recorded);
      console.log(`[Alerts] ${event.severity.toUpperCase()} ${event.type} for ${event.aoi_id} → included in ${event.groupedWith}`);
      return { sent: true, event: recorded };
    }

    // Live first: the dashboard and the rangers' phones get the alert now, not
    // after Telegram has uploaded its photos or a voice call has been placed.
    // `deliveries` stays unset ("sending…") until the channels report back.
    await deps.store.pushAlert(event);
    const images = await imagesFor(event, deps.store);
    const deliveries = await Promise.all(deps.channels.map((c) => c.send(event, images)));
    const recorded: AlertEvent = { ...event, deliveries };
    await deps.store.setAlertDeliveries(event.id, deliveries);
    console.log(`[Alerts] ${event.severity.toUpperCase()} ${event.type} for ${event.aoi_id} → ` +
      deliveries.map((d) => `${d.channel}:${d.ok ? 'sent' : d.detail ?? 'failed'}`).join(', '));
    return { sent: true, event: recorded };
  } catch (err) {
    console.error('[Alerts] Failed to handle event:', err);
    return { sent: false, reason: (err as Error).message };
  }
}

/** Before = year-ago (or T-60) image, after = latest image, from the stored scan. */
export async function imagesFor(event: AlertEvent, store: Store): Promise<AlertImages> {
  const rec = await store.getAreaHistory(event.aoi_id);
  if (!rec) return {};
  const after = rec.frames?.[0];
  const before = rec.baseline?.imageBase64 ? rec.baseline : rec.frames?.find((f) => f.label === 'T-60');
  return {
    before: before?.imageBase64 ?? null,
    after: after?.imageBase64 ?? null,
    beforeLabel: before?.date ? `Before · ${before.date}` : 'Before',
    afterLabel: after?.date ? `Now · ${after.date}` : 'Now',
  };
}

/**
 * Sends a clearly-labelled sample alert through every enabled channel, bypassing
 * dedup and the voice severity filter. For demos and checking a phone setup.
 */
export async function sendTestAlert(channels: Channel[], lang?: Lang): Promise<DeliveryResult[]> {
  const event = sampleEvent('likely_illegal');
  const enabled = channels.filter((c) => c.enabled);
  if (!enabled.length) return [];
  return Promise.all(enabled.map((c) => c.send(event, {}, lang ? { lang } : {})));
}
