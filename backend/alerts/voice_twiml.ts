import { randomBytes } from 'node:crypto';

// ---------------------------------------------------------------------------
// Hosted call scripts. Twilio trial accounts refuse the inline `Twiml`
// parameter on Calls ("trial accounts have limited parameter access") but
// accept `Url`. When PUBLIC_URL is public, each call's TwiML is kept here
// under a random, unguessable id and Twilio fetches it from
// GET|POST /api/voice/twiml/:id. Ids expire after 30 minutes.
// ---------------------------------------------------------------------------

const TTL_MS = 30 * 60e3;
const scripts = new Map<string, { twiml: string; expires: number }>();

export function storeTwiml(twiml: string, now = Date.now()): string {
  for (const [k, v] of scripts) if (v.expires < now) scripts.delete(k);
  const id = randomBytes(18).toString('base64url');
  scripts.set(id, { twiml, expires: now + TTL_MS });
  return id;
}

export function getTwiml(id: string, now = Date.now()): string | null {
  const s = scripts.get(id);
  return s && s.expires >= now ? s.twiml : null;
}
