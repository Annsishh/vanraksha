import express from 'express';
import type { Store } from '../store';
import type { Role } from '../auth';
import type { ChatModel } from './model';
import { MAX_SPEECH_CHARS, SpeechCache, pcmToWav, type SpeechModel } from './speech';
import { DEVICE_HEADER, deviceIdOf, isConversationId, ownerOf, type ChatHistory } from './history';
import {
  ASSISTANT_LANGS, DailyCap, MAX_HISTORY_CHARS, MAX_HISTORY_TURNS, MAX_MESSAGE_CHARS, RateLimiter, runChat,
  type AssistantLang, type HistoryTurn,
} from './chat';

export interface AssistantDeps {
  store: Store;
  /** Null when no real GEMINI_API_KEY is set: the assistant reports itself unavailable instead of failing. */
  model: ChatModel | null;
  role: (req: express.Request) => Role;
  /** Signed-in citizen's user id, if any (their history follows the account). */
  citizen?: (req: express.Request) => string | null;
  /** Saved conversations (absent: nothing is saved). */
  history?: ChatHistory;
  /** Server voice for "Listen" when the browser has none (absent/null: browser voices only). */
  speech?: SpeechModel | null;
  /** Server-voice clips per day across everyone (default 300; ASSISTANT_VOICE_DAILY_LIMIT). Replays from the cache are free. */
  voicePerDay?: number;
  now: () => Date;
  /** Messages per minute per caller (default 12). */
  perMinute?: number;
  /** Model-backed answers per day across everyone (default 500; ASSISTANT_DAILY_LIMIT). */
  perDay?: number;
}

const FRIENDLY: Record<string, string> = {
  model_failed: 'The assistant could not answer just now. Please try again in a moment.',
  timeout: 'The assistant took too long to answer. Please try again.',
};

export function parseHistory(raw: unknown): HistoryTurn[] | null {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) return null;
  const out: HistoryTurn[] = [];
  for (const h of raw.slice(-MAX_HISTORY_TURNS)) {
    if (!h || (h.role !== 'user' && h.role !== 'model') || typeof h.text !== 'string') return null;
    const text = h.text.trim().slice(0, MAX_HISTORY_CHARS);
    if (text) out.push({ role: h.role, text });
  }
  return out;
}

export function assistantRoutes(deps: AssistantDeps): express.Router {
  const router = express.Router();
  const limiter = new RateLimiter(deps.perMinute ?? 12, 60_000);
  const cap = new DailyCap(deps.perDay ?? (Number(process.env.ASSISTANT_DAILY_LIMIT) || 500));
  const voiceLimiter = new RateLimiter(60, 60_000); // replies are spoken sentence by sentence: one request per sentence
  const voiceCap = new DailyCap(deps.voicePerDay ?? (Number(process.env.ASSISTANT_VOICE_DAILY_LIMIT) || 900));
  const voiceCache = new SpeechCache();
  const voiceInFlight = new Map<string, Promise<Buffer>>();

  /** Whose saved chats this request may see (null: none). Worked out on the server, never taken from the body. */
  const ownerFor = (req: express.Request) =>
    ownerOf(deps.role(req), deps.citizen?.(req) ?? null, deviceIdOf(req.get(DEVICE_HEADER)));

  router.get('/api/assistant/status', (req, res) => {
    const history = !deps.history ? 'off' : !ownerFor(req) ? 'off' : deps.history.durable ? 'saved' : 'session';
    res.json({ enabled: !!deps.model, role: deps.role(req), languages: ASSISTANT_LANGS, history, voice: !!deps.speech });
  });

  /** Reads text aloud with the server voice: a WAV file. */
  router.post('/api/assistant/speak', async (req, res) => {
    if (!deps.speech) return res.status(503).json({ error: 'voice_unavailable', message: 'The server voice is not set up.' });
    const text = typeof req.body?.text === 'string' ? req.body.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) return res.status(400).json({ error: 'text is required' });
    if (text.length > MAX_SPEECH_CHARS) return res.status(400).json({ error: `text must be at most ${MAX_SPEECH_CHARS} characters` });

    const send = (wav: Buffer) => res.set({ 'Content-Type': 'audio/wav', 'Cache-Control': 'private, max-age=86400' }).send(wav);
    const key = SpeechCache.key(text);
    const cached = voiceCache.get(key);
    if (cached) return send(cached);

    let job = voiceInFlight.get(key); // a double tap, or auto-play plus a tap, makes one request
    if (!job) {
      if (!voiceLimiter.allow(`${deps.role(req)}:${req.ip}`, deps.now().getTime())) return res.status(429).json({ error: 'rate_limited', message: 'Too many voice requests. Please wait a minute.' });
      if (!voiceCap.take(deps.now())) return res.status(429).json({ error: 'daily_limit', message: 'The voice has reached its daily limit. Your device voice still works.' });
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 45_000);
      job = deps.speech.synthesize(text, ctl.signal)
        .then(({ pcm, sampleRate }) => { const wav = pcmToWav(pcm, sampleRate); voiceCache.set(key, wav); return wav; })
        .finally(() => { clearTimeout(timer); voiceInFlight.delete(key); });
      voiceInFlight.set(key, job);
    }
    try { send(await job); }
    catch (err) {
      console.warn('[Assistant] voice failed:', (err as Error).message);
      res.status(502).json({ error: 'voice_failed', message: 'The voice could not be made just now.' });
    }
  });

  router.get('/api/assistant/conversations', async (req, res) => {
    const owner = ownerFor(req);
    if (!deps.history || !owner) return res.json({ conversations: [] });
    try { res.json({ conversations: await deps.history.list(owner) }); }
    catch (err) { console.warn('[Assistant] history list failed:', (err as Error).message); res.status(503).json({ error: 'history_unavailable' }); }
  });

  router.get('/api/assistant/conversations/:id', async (req, res) => {
    const owner = ownerFor(req);
    if (!deps.history || !owner || !isConversationId(req.params.id)) return res.status(404).json({ error: 'not_found' });
    try {
      const c = await deps.history.get(owner, req.params.id);
      if (!c) return res.status(404).json({ error: 'not_found' });
      res.json(c);
    } catch (err) { console.warn('[Assistant] history read failed:', (err as Error).message); res.status(503).json({ error: 'history_unavailable' }); }
  });

  router.delete('/api/assistant/conversations/:id', async (req, res) => {
    const owner = ownerFor(req);
    if (!deps.history || !owner || !isConversationId(req.params.id)) return res.status(404).json({ error: 'not_found' });
    try { (await deps.history.remove(owner, req.params.id)) ? res.json({ ok: true }) : res.status(404).json({ error: 'not_found' }); }
    catch (err) { console.warn('[Assistant] history delete failed:', (err as Error).message); res.status(503).json({ error: 'history_unavailable' }); }
  });

  router.post('/api/assistant/chat', async (req, res) => {
    if (!deps.model) return res.status(503).json({ error: 'assistant_unavailable', message: 'The assistant is not set up yet (no API key).' });

    const body = req.body ?? {};
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) return res.status(400).json({ error: 'message is required' });
    if (message.length > MAX_MESSAGE_CHARS) return res.status(400).json({ error: `message must be at most ${MAX_MESSAGE_CHARS} characters` });
    const history = parseHistory(body.history);
    if (!history) return res.status(400).json({ error: 'history must be a list of { role: "user"|"model", text }' });
    const lang = body.lang === undefined ? 'auto' : body.lang;
    if (!(ASSISTANT_LANGS as readonly string[]).includes(lang)) return res.status(400).json({ error: `lang must be one of ${ASSISTANT_LANGS.join(', ')}` });

    if (body.conversationId != null && !isConversationId(body.conversationId)) return res.status(400).json({ error: 'conversationId is not valid' });
    const spoken = body.spoken === true;

    const role = deps.role(req);
    const t = deps.now().getTime();
    if (!limiter.allow(`${role}:${req.ip}`, t)) return res.status(429).json({ error: 'rate_limited', message: 'Too many questions. Please wait a minute.' });
    if (!cap.take(deps.now())) return res.status(429).json({ error: 'daily_limit', message: 'The assistant has reached its daily limit. Please try again tomorrow.' });

    const result = await runChat({ model: deps.model, store: deps.store, role, message, history, lang: lang as AssistantLang, now: deps.now });
    if ('error' in result) {
      console.warn(`[Assistant] ${result.error}: ${result.detail ?? ''}`);
      return res.status(502).json({ error: result.error, message: FRIENDLY[result.error] });
    }
    // Save the exchange. A history failure never costs the person their answer.
    let conversationId: string | null = null;
    const owner = ownerFor(req);
    if (deps.history && owner) {
      try {
        conversationId = await deps.history.save(owner, body.conversationId ?? null, [
          { role: 'user', text: message, ...(spoken ? { spoken: true } : {}) },
          { role: 'model', text: result.reply, citations: result.citations },
        ], lang === 'auto' ? null : lang);
      } catch (err) {
        console.warn('[Assistant] history not saved:', (err as Error).message);
      }
    }
    res.json({ reply: result.reply, citations: result.citations, toolCalls: result.toolCalls, role, conversationId, saved: !!conversationId });
  });

  return router;
}
