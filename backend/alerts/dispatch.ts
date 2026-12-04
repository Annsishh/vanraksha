import { randomBytes } from 'crypto';
import type { Coords } from '../data_fetcher/sentinel_fetcher';
import type { Priority } from '../analysis/drivers';
import type { AlertEvent } from '../store';
import { STRINGS } from './i18n';

// ---------------------------------------------------------------------------
// Field dispatch: an officer on the dashboard sends a spot to the rangers'
// phones. The result is an ordinary AlertEvent published to Kafka
// (deforestation-events), so it follows the same path as a detected alert:
// notifier → Redis dedup → Telegram/SMS/voice → Redis pub/sub → every phone.
// ---------------------------------------------------------------------------

export const DISPATCH_SEVERITIES: Priority[] = ['critical', 'high', 'medium', 'low'];
export const DISPATCH_NOTE_MAX = 300;

export interface DispatchInput {
  coords: Coords;
  /** Place name shown to the ranger. */
  name: string;
  /** Watched area this spot belongs to ('' when it is not on the watchlist). */
  aoi_id: string;
  severity: Priority;
  note?: string;
  by?: string;
}

export const newDispatchId = () => `fld_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

/** Parses the severity field; undefined/empty → 'high', unknown → null. */
export function parseSeverity(v: unknown): Priority | null {
  if (v == null || v === '') return 'high';
  return DISPATCH_SEVERITIES.includes(v as Priority) ? (v as Priority) : null;
}

/** Builds the alert for one dispatch. English title/message; params let channels re-word it in hi/kn. */
export function buildFieldCheckAlert(input: DispatchInput, now: Date, id = newDispatchId()): AlertEvent {
  const note = input.note?.trim() || undefined;
  const params = { where: input.name, note: note ?? null };
  const en = STRINGS.en.templates.field_check(params);
  return {
    id,
    aoi_id: input.aoi_id,
    type: 'field_check',
    severity: input.severity,
    title: en.title,
    message: en.body,
    coords: input.coords,
    name: input.name,
    // Every dispatch is its own event: the officer pressed the button on purpose.
    dedupKey: `dispatch:${id}`,
    createdAt: now.toISOString(),
    params,
    dispatch: { ...(input.by ? { by: input.by } : {}), ...(note ? { note } : {}) },
  };
}
