import express from 'express';
import type { Store } from '../store';
import type { Role } from '../auth';
import type { ChatModel } from './model';
import {
  ASSISTANT_LANGS, DailyCap, MAX_HISTORY_CHARS, MAX_HISTORY_TURNS, MAX_MESSAGE_CHARS, RateLimiter, runChat,
  type AssistantLang, type HistoryTurn,
} from './chat';

export interface AssistantDeps {
  store: Store;
  /** Null when no real GEMINI_API_KEY is set: the assistant reports itself unavailable instead of failing. */
  model: ChatModel | null;
  role: (req: express.Request) => Role;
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

  router.get('/api/assistant/status', (req, res) => {
    res.json({ enabled: !!deps.model, role: deps.role(req), languages: ASSISTANT_LANGS });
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

    const role = deps.role(req);
    const t = deps.now().getTime();
    if (!limiter.allow(`${role}:${req.ip}`, t)) return res.status(429).json({ error: 'rate_limited', message: 'Too many questions. Please wait a minute.' });
    if (!cap.take(deps.now())) return res.status(429).json({ error: 'daily_limit', message: 'The assistant has reached its daily limit. Please try again tomorrow.' });

    const result = await runChat({ model: deps.model, store: deps.store, role, message, history, lang: lang as AssistantLang, now: deps.now });
    if ('error' in result) {
      console.warn(`[Assistant] ${result.error}: ${result.detail ?? ''}`);
      return res.status(502).json({ error: result.error, message: FRIENDLY[result.error] });
    }
    res.json({ reply: result.reply, citations: result.citations, toolCalls: result.toolCalls, role });
  });

  return router;
}
