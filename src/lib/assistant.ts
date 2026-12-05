import { authHeader } from './auth';
import { citizenHeader } from './citizen';

// ---------------------------------------------------------------------------
// Client side of the chat assistant: the API call plus the small pure helpers
// the chat window uses (kept out of the component so they can be unit-tested).
// Dependency-free of backend code on purpose (see the error log: no Node
// modules in the browser bundle).
// ---------------------------------------------------------------------------

export type ChatLang = 'auto' | 'en' | 'hi' | 'kn';
export const CHAT_LANGS: ChatLang[] = ['auto', 'en', 'hi', 'kn'];

export interface ChatCitation { kind: 'alert' | 'watch'; id: string; label: string }
export interface ChatMessage { role: 'user' | 'model'; text: string; citations?: ChatCitation[]; error?: boolean; spoken?: boolean }
/** 'saved' = kept on the server (Postgres), 'session' = until the server restarts, 'off' = not saved. */
export type HistoryMode = 'saved' | 'session' | 'off';
export interface AssistantStatus { enabled: boolean; role: 'officer' | 'citizen'; history?: HistoryMode; /** The server can read replies aloud (Gemini voice). */ voice?: boolean }
export interface ConversationSummary { id: string; title: string; lang: string | null; createdAt: string; updatedAt: string; messages: number }

export const MAX_INPUT = 1000;
export const HISTORY_TURNS = 10;

export const LANG_LABEL: Record<ChatLang, string> = { auto: 'Auto', en: 'EN', hi: 'हिं', kn: 'ಕನ್ನಡ' };

/** BCP-47 tag for the browser's speech recognition and speech synthesis. */
export const SPEECH_LANG: Record<ChatLang, string> = { auto: 'en-IN', en: 'en-IN', hi: 'hi-IN', kn: 'kn-IN' };

export interface ChatStrings {
  title: string; subtitle: string; placeholder: string; send: string; open: string; close: string; mic: string; listening: string;
  thinking: string; empty: string; unavailable: string; failed: string; offline: string; tooLong: string; micDenied: string; clear: string; suggestions: string[];
  listen: string; stopListen: string; readAloud: string; readAloudOff: string; noVoice: string; history: string; newChat: string; noHistory: string;
  deleteChat: string; back: string; savedNote: string; sessionNote: string; historyFailed: string; messagesCount: string; loadingVoice: string; voiceFailed: string;
}

export const STRINGS: Record<Exclude<ChatLang, 'auto'>, ChatStrings> = {
  en: {
    title: 'Sentree assistant', subtitle: 'Ask about alerts and watched areas', placeholder: 'Ask a question…', send: 'Send', open: 'Open assistant', close: 'Close assistant',
    mic: 'Speak', listening: 'Listening…', thinking: 'Thinking…', empty: 'Hello! I can look up alerts and watched areas for you.',
    unavailable: 'The assistant is not set up yet. An administrator needs to add the API key.', failed: 'Sorry, I could not answer just now. Please try again.',
    offline: 'No connection to the server.', tooLong: 'That message is too long.', micDenied: 'Microphone is not available in this browser.', clear: 'Clear chat',
    suggestions: ['What needs attention today?', 'Show high-severity alerts this week', 'Which areas have the most forest loss?'],
    listen: 'Listen', stopListen: 'Stop', readAloud: 'Read replies aloud: on', readAloudOff: 'Read replies aloud: off',
    noVoice: 'This device has no voice for this language. Add one in your phone\'s text-to-speech settings.',
    history: 'Past chats', newChat: 'New chat', noHistory: 'No saved chats yet.', deleteChat: 'Delete chat', back: 'Back',
    savedNote: 'Chats are saved so you can open them later.', sessionNote: 'Chats are kept until the server restarts.',
    historyFailed: 'Could not load saved chats.', messagesCount: 'messages',
    loadingVoice: 'Loading voice…', voiceFailed: 'Could not play the voice. Check that the volume is up and try again.',
  },
  hi: {
    title: 'सेंट्री सहायक', subtitle: 'अलर्ट और निगरानी क्षेत्रों के बारे में पूछें', placeholder: 'अपना सवाल पूछें…', send: 'भेजें', open: 'सहायक खोलें', close: 'सहायक बंद करें',
    mic: 'बोलें', listening: 'सुन रहा हूँ…', thinking: 'सोच रहा हूँ…', empty: 'नमस्ते! मैं आपके लिए अलर्ट और निगरानी क्षेत्र देख सकता हूँ।',
    unavailable: 'सहायक अभी चालू नहीं है। प्रशासक को API कुंजी जोड़नी होगी।', failed: 'क्षमा करें, अभी जवाब नहीं दे सका। कृपया फिर कोशिश करें।',
    offline: 'सर्वर से कनेक्शन नहीं है।', tooLong: 'संदेश बहुत लंबा है।', micDenied: 'इस ब्राउज़र में माइक्रोफ़ोन उपलब्ध नहीं है।', clear: 'चैट साफ़ करें',
    suggestions: ['आज किस पर ध्यान देना है?', 'इस हफ़्ते के गंभीर अलर्ट दिखाइए', 'किन क्षेत्रों में सबसे ज़्यादा वन हानि है?'],
    listen: 'सुनें', stopListen: 'रोकें', readAloud: 'जवाब बोलकर सुनाएँ: चालू', readAloudOff: 'जवाब बोलकर सुनाएँ: बंद',
    noVoice: 'इस डिवाइस में इस भाषा की आवाज़ नहीं है। फ़ोन की टेक्स्ट-टू-स्पीच सेटिंग में जोड़ें।',
    history: 'पुरानी बातचीत', newChat: 'नई बातचीत', noHistory: 'अभी कोई सहेजी गई बातचीत नहीं है।', deleteChat: 'बातचीत हटाएँ', back: 'वापस',
    savedNote: 'बातचीत सहेजी जाती है, बाद में खोल सकते हैं।', sessionNote: 'बातचीत सर्वर के दोबारा शुरू होने तक रहती है।',
    historyFailed: 'सहेजी गई बातचीत नहीं खुल सकी।', messagesCount: 'संदेश',
    loadingVoice: 'आवाज़ आ रही है…', voiceFailed: 'आवाज़ नहीं चल सकी। आवाज़ (वॉल्यूम) बढ़ाकर फिर कोशिश करें।',
  },
  kn: {
    title: 'ಸೆಂಟ್ರೀ ಸಹಾಯಕ', subtitle: 'ಎಚ್ಚರಿಕೆಗಳು ಮತ್ತು ನಿಗಾ ಪ್ರದೇಶಗಳ ಬಗ್ಗೆ ಕೇಳಿ', placeholder: 'ನಿಮ್ಮ ಪ್ರಶ್ನೆ ಕೇಳಿ…', send: 'ಕಳುಹಿಸಿ', open: 'ಸಹಾಯಕ ತೆರೆಯಿರಿ', close: 'ಸಹಾಯಕ ಮುಚ್ಚಿ',
    mic: 'ಮಾತನಾಡಿ', listening: 'ಆಲಿಸುತ್ತಿದ್ದೇನೆ…', thinking: 'ಯೋಚಿಸುತ್ತಿದ್ದೇನೆ…', empty: 'ನಮಸ್ಕಾರ! ನಾನು ನಿಮಗಾಗಿ ಎಚ್ಚರಿಕೆಗಳು ಮತ್ತು ನಿಗಾ ಪ್ರದೇಶಗಳನ್ನು ನೋಡಬಲ್ಲೆ.',
    unavailable: 'ಸಹಾಯಕ ಇನ್ನೂ ಸಿದ್ಧವಾಗಿಲ್ಲ. ನಿರ್ವಾಹಕರು API ಕೀ ಸೇರಿಸಬೇಕು.', failed: 'ಕ್ಷಮಿಸಿ, ಈಗ ಉತ್ತರಿಸಲಾಗಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ.',
    offline: 'ಸರ್ವರ್‌ಗೆ ಸಂಪರ್ಕವಿಲ್ಲ.', tooLong: 'ಸಂದೇಶ ತುಂಬಾ ಉದ್ದವಾಗಿದೆ.', micDenied: 'ಈ ಬ್ರೌಸರ್‌ನಲ್ಲಿ ಮೈಕ್ರೋಫೋನ್ ಲಭ್ಯವಿಲ್ಲ.', clear: 'ಚಾಟ್ ಅಳಿಸಿ',
    suggestions: ['ಇಂದು ಯಾವುದಕ್ಕೆ ಗಮನ ಕೊಡಬೇಕು?', 'ಈ ವಾರದ ಗಂಭೀರ ಎಚ್ಚರಿಕೆಗಳನ್ನು ತೋರಿಸಿ', 'ಯಾವ ಪ್ರದೇಶಗಳಲ್ಲಿ ಹೆಚ್ಚು ಅರಣ್ಯ ನಷ್ಟವಾಗಿದೆ?'],
    listen: 'ಆಲಿಸಿ', stopListen: 'ನಿಲ್ಲಿಸಿ', readAloud: 'ಉತ್ತರ ಓದಿ ಹೇಳು: ಆನ್', readAloudOff: 'ಉತ್ತರ ಓದಿ ಹೇಳು: ಆಫ್',
    noVoice: 'ಈ ಸಾಧನದಲ್ಲಿ ಈ ಭಾಷೆಯ ಧ್ವನಿ ಇಲ್ಲ. ಫೋನ್‌ನ ಪಠ್ಯ-ಧ್ವನಿ ಸೆಟ್ಟಿಂಗ್‌ನಲ್ಲಿ ಸೇರಿಸಿ.',
    history: 'ಹಳೆಯ ಚಾಟ್‌ಗಳು', newChat: 'ಹೊಸ ಚಾಟ್', noHistory: 'ಇನ್ನೂ ಉಳಿಸಿದ ಚಾಟ್‌ಗಳಿಲ್ಲ.', deleteChat: 'ಚಾಟ್ ಅಳಿಸಿ', back: 'ಹಿಂದೆ',
    savedNote: 'ಚಾಟ್‌ಗಳನ್ನು ಉಳಿಸಲಾಗುತ್ತದೆ, ನಂತರ ತೆರೆಯಬಹುದು.', sessionNote: 'ಸರ್ವರ್ ಮರುಪ್ರಾರಂಭವಾಗುವವರೆಗೆ ಚಾಟ್‌ಗಳು ಇರುತ್ತವೆ.',
    historyFailed: 'ಉಳಿಸಿದ ಚಾಟ್‌ಗಳನ್ನು ತೆರೆಯಲಾಗಲಿಲ್ಲ.', messagesCount: 'ಸಂದೇಶಗಳು',
    loadingVoice: 'ಧ್ವನಿ ಬರುತ್ತಿದೆ…', voiceFailed: 'ಧ್ವನಿ ಪ್ಲೇ ಆಗಲಿಲ್ಲ. ವಾಲ್ಯೂಮ್ ಹೆಚ್ಚಿಸಿ ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ.',
  },
};

/** UI wording: "auto" follows the browser's language when it is Hindi or Kannada, else English. */
export function uiStrings(lang: ChatLang, browserLang = ''): ChatStrings {
  if (lang !== 'auto') return STRINGS[lang];
  const b = browserLang.toLowerCase();
  return b.startsWith('hi') ? STRINGS.hi : b.startsWith('kn') ? STRINGS.kn : STRINGS.en;
}

/** What the server needs of the conversation: the last few turns, as plain text (no errors, no citations). */
export function buildHistory(messages: ChatMessage[]): { role: 'user' | 'model'; text: string }[] {
  return messages.filter((m) => !m.error && m.text.trim()).slice(-HISTORY_TURNS).map((m) => ({ role: m.role, text: m.text }));
}

// ── saved history ───────────────────────────────────────────────────────────

const DEVICE_KEY = 'sentree.assistant.device';
export const DEVICE_HEADER = 'x-assistant-device';

/** A random id for this browser's saved chats (kept in localStorage). crypto.getRandomValues works on plain http too. */
export function chatDeviceId(storage: Pick<Storage, 'getItem' | 'setItem'> | null = typeof localStorage !== 'undefined' ? localStorage : null): string | null {
  try {
    const old = storage?.getItem(DEVICE_KEY);
    if (old && /^dev_[A-Za-z0-9_-]{20,64}$/.test(old)) return old;
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    const id = `dev_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
    storage?.setItem(DEVICE_KEY, id);
    return storage ? id : null;
  } catch { return null; }
}

const headers = (): Record<string, string> => {
  const dev = chatDeviceId();
  return { ...authHeader(), ...citizenHeader(), ...(dev ? { [DEVICE_HEADER]: dev } : {}) };
};

export async function listConversations(): Promise<ConversationSummary[]> {
  const res = await fetch('/api/assistant/conversations', { headers: headers() });
  if (!res.ok) throw new Error(String(res.status));
  return (await res.json()).conversations ?? [];
}

export async function loadConversation(id: string): Promise<{ conversation: ConversationSummary; messages: ChatMessage[] }> {
  const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(id)}`, { headers: headers() });
  if (!res.ok) throw new Error(String(res.status));
  const data = await res.json();
  return {
    conversation: data.conversation,
    messages: (data.messages ?? []).map((m: any): ChatMessage => ({
      role: m.role, text: m.text, ...(m.citations ? { citations: m.citations } : {}), ...(m.spoken ? { spoken: true } : {}),
    })),
  };
}

export async function deleteConversation(id: string): Promise<void> {
  const res = await fetch(`/api/assistant/conversations/${encodeURIComponent(id)}`, { method: 'DELETE', headers: headers() });
  if (!res.ok && res.status !== 404) throw new Error(String(res.status));
}

// ── read aloud (browser speech synthesis: free, and offline on most phones) ──

/** The language a reply is written in, from its script: Devanagari → Hindi, Kannada script → Kannada, else English. */
export function replyLang(text: string): 'en' | 'hi' | 'kn' {
  const hi = (text.match(/[\u0900-\u097F]/g) ?? []).length;
  const kn = (text.match(/[\u0C80-\u0CFF]/g) ?? []).length;
  if (!hi && !kn) return 'en';
  return kn > hi ? 'kn' : 'hi';
}

/** Text as it should be spoken: no markdown marks, bullets or ids read out letter by letter. */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^\s*[-*•]\s+/gm, '')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\b(alt|aoi|rpt|usr|chat|reg|dev)_[A-Za-z0-9_]+/g, '')
    .replace(/[*_~#>|]/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/([.!?।:;,])\s*\n+\s*/g, '$1 ')
    .replace(/\s*\n+\s*/g, '. ')
    .replace(/\s+([:;,.!?।])/g, '$1')
    .replace(/(\.\s*){2,}/g, '. ')
    .trim();
}

/**
 * Splits speech into sentence-sized pieces. Chrome stops a long utterance after
 * ~15 s, so a reply is queued as several short ones.
 */
export function speechChunks(text: string, max = 180): string[] {
  const sentences = text.match(/[^.!?।\n]+[.!?।]*/g)?.map((s) => s.trim()).filter(Boolean) ?? [];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    const pieces = s.length > max ? s.match(new RegExp(`.{1,${max}}(\\s|$)`, 'g'))!.map((p) => p.trim()) : [s];
    for (const p of pieces) {
      if (cur && (cur + ' ' + p).length > max) { out.push(cur); cur = p; } else cur = cur ? `${cur} ${p}` : p;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export interface VoiceLike { lang: string; name: string; localService?: boolean; default?: boolean }

/** Best installed voice for a BCP-47 tag: exact (hi-IN), then same language (hi), preferring on-device voices. Null: none. */
export function pickVoice<V extends VoiceLike>(voices: V[], tag: string): V | null {
  const norm = (l: string) => l.replace('_', '-').toLowerCase();
  const want = norm(tag);
  const base = want.split('-')[0];
  const rank = (v: V) => (norm(v.lang) === want ? 0 : 2) + (v.localService ? 0 : 1);
  const matches = voices.filter((v) => norm(v.lang) === want || norm(v.lang).split('-')[0] === base);
  return matches.sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

/** The reply read aloud by the server voice (WAV). Throws AssistantError: unavailable / limited / failed / offline. */
export async function assistantSpeech(text: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch('/api/assistant/speak', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers() }, body: JSON.stringify({ text: text.slice(0, 1500) }) });
  } catch {
    throw new AssistantError('offline', 'offline');
  }
  if (res.ok) return res.blob();
  const data = await res.json().catch(() => null);
  const msg = data?.message ?? data?.error ?? String(res.status);
  throw new AssistantError(msg, res.status === 503 ? 'unavailable' : res.status === 429 ? 'limited' : res.status === 400 ? 'invalid' : 'failed');
}

export async function assistantStatus(): Promise<AssistantStatus> {
  const res = await fetch('/api/assistant/status', { headers: headers() });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

export class AssistantError extends Error {
  constructor(message: string, public kind: 'unavailable' | 'limited' | 'failed' | 'offline' | 'invalid') { super(message); }
}

export interface ChatReply { reply: string; citations: ChatCitation[]; conversationId: string | null; saved: boolean }

export async function assistantChat(
  message: string, history: { role: 'user' | 'model'; text: string }[], lang: ChatLang,
  opts: { conversationId?: string | null; spoken?: boolean } = {},
): Promise<ChatReply> {
  let res: Response;
  try {
    res = await fetch('/api/assistant/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers() },
      body: JSON.stringify({ message, history, lang, ...(opts.conversationId ? { conversationId: opts.conversationId } : {}), ...(opts.spoken ? { spoken: true } : {}) }),
    });
  } catch {
    throw new AssistantError('offline', 'offline');
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return { reply: data.reply, citations: data.citations ?? [], conversationId: data.conversationId ?? null, saved: !!data.saved };
  const text = data?.message ?? data?.error ?? String(res.status);
  if (res.status === 503) throw new AssistantError(text, 'unavailable');
  if (res.status === 429) throw new AssistantError(text, 'limited');
  if (res.status === 400) throw new AssistantError(text, 'invalid');
  throw new AssistantError(text, 'failed');
}
