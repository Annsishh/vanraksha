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
export interface ChatMessage { role: 'user' | 'model'; text: string; citations?: ChatCitation[]; error?: boolean }
export interface AssistantStatus { enabled: boolean; role: 'officer' | 'citizen' }

export const MAX_INPUT = 1000;
export const HISTORY_TURNS = 10;

export const LANG_LABEL: Record<ChatLang, string> = { auto: 'Auto', en: 'EN', hi: 'हिं', kn: 'ಕನ್ನಡ' };

/** BCP-47 tag for the browser's speech recognition and speech synthesis. */
export const SPEECH_LANG: Record<ChatLang, string> = { auto: 'en-IN', en: 'en-IN', hi: 'hi-IN', kn: 'kn-IN' };

export interface ChatStrings {
  title: string; subtitle: string; placeholder: string; send: string; open: string; close: string; mic: string; listening: string;
  thinking: string; empty: string; unavailable: string; failed: string; offline: string; tooLong: string; micDenied: string; clear: string; suggestions: string[];
}

export const STRINGS: Record<Exclude<ChatLang, 'auto'>, ChatStrings> = {
  en: {
    title: 'Sentree assistant', subtitle: 'Ask about alerts and watched areas', placeholder: 'Ask a question…', send: 'Send', open: 'Open assistant', close: 'Close assistant',
    mic: 'Speak', listening: 'Listening…', thinking: 'Thinking…', empty: 'Hello! I can look up alerts and watched areas for you.',
    unavailable: 'The assistant is not set up yet. An administrator needs to add the API key.', failed: 'Sorry, I could not answer just now. Please try again.',
    offline: 'No connection to the server.', tooLong: 'That message is too long.', micDenied: 'Microphone is not available in this browser.', clear: 'Clear chat',
    suggestions: ['What needs attention today?', 'Show high-severity alerts this week', 'Which areas have the most forest loss?'],
  },
  hi: {
    title: 'सेंट्री सहायक', subtitle: 'अलर्ट और निगरानी क्षेत्रों के बारे में पूछें', placeholder: 'अपना सवाल पूछें…', send: 'भेजें', open: 'सहायक खोलें', close: 'सहायक बंद करें',
    mic: 'बोलें', listening: 'सुन रहा हूँ…', thinking: 'सोच रहा हूँ…', empty: 'नमस्ते! मैं आपके लिए अलर्ट और निगरानी क्षेत्र देख सकता हूँ।',
    unavailable: 'सहायक अभी चालू नहीं है। प्रशासक को API कुंजी जोड़नी होगी।', failed: 'क्षमा करें, अभी जवाब नहीं दे सका। कृपया फिर कोशिश करें।',
    offline: 'सर्वर से कनेक्शन नहीं है।', tooLong: 'संदेश बहुत लंबा है।', micDenied: 'इस ब्राउज़र में माइक्रोफ़ोन उपलब्ध नहीं है।', clear: 'चैट साफ़ करें',
    suggestions: ['आज किस पर ध्यान देना है?', 'इस हफ़्ते के गंभीर अलर्ट दिखाइए', 'किन क्षेत्रों में सबसे ज़्यादा वन हानि है?'],
  },
  kn: {
    title: 'ಸೆಂಟ್ರೀ ಸಹಾಯಕ', subtitle: 'ಎಚ್ಚರಿಕೆಗಳು ಮತ್ತು ನಿಗಾ ಪ್ರದೇಶಗಳ ಬಗ್ಗೆ ಕೇಳಿ', placeholder: 'ನಿಮ್ಮ ಪ್ರಶ್ನೆ ಕೇಳಿ…', send: 'ಕಳುಹಿಸಿ', open: 'ಸಹಾಯಕ ತೆರೆಯಿರಿ', close: 'ಸಹಾಯಕ ಮುಚ್ಚಿ',
    mic: 'ಮಾತನಾಡಿ', listening: 'ಆಲಿಸುತ್ತಿದ್ದೇನೆ…', thinking: 'ಯೋಚಿಸುತ್ತಿದ್ದೇನೆ…', empty: 'ನಮಸ್ಕಾರ! ನಾನು ನಿಮಗಾಗಿ ಎಚ್ಚರಿಕೆಗಳು ಮತ್ತು ನಿಗಾ ಪ್ರದೇಶಗಳನ್ನು ನೋಡಬಲ್ಲೆ.',
    unavailable: 'ಸಹಾಯಕ ಇನ್ನೂ ಸಿದ್ಧವಾಗಿಲ್ಲ. ನಿರ್ವಾಹಕರು API ಕೀ ಸೇರಿಸಬೇಕು.', failed: 'ಕ್ಷಮಿಸಿ, ಈಗ ಉತ್ತರಿಸಲಾಗಲಿಲ್ಲ. ದಯವಿಟ್ಟು ಮತ್ತೆ ಪ್ರಯತ್ನಿಸಿ.',
    offline: 'ಸರ್ವರ್‌ಗೆ ಸಂಪರ್ಕವಿಲ್ಲ.', tooLong: 'ಸಂದೇಶ ತುಂಬಾ ಉದ್ದವಾಗಿದೆ.', micDenied: 'ಈ ಬ್ರೌಸರ್‌ನಲ್ಲಿ ಮೈಕ್ರೋಫೋನ್ ಲಭ್ಯವಿಲ್ಲ.', clear: 'ಚಾಟ್ ಅಳಿಸಿ',
    suggestions: ['ಇಂದು ಯಾವುದಕ್ಕೆ ಗಮನ ಕೊಡಬೇಕು?', 'ಈ ವಾರದ ಗಂಭೀರ ಎಚ್ಚರಿಕೆಗಳನ್ನು ತೋರಿಸಿ', 'ಯಾವ ಪ್ರದೇಶಗಳಲ್ಲಿ ಹೆಚ್ಚು ಅರಣ್ಯ ನಷ್ಟವಾಗಿದೆ?'],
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

export async function assistantStatus(): Promise<AssistantStatus> {
  const res = await fetch('/api/assistant/status', { headers: { ...authHeader(), ...citizenHeader() } });
  if (!res.ok) throw new Error(String(res.status));
  return res.json();
}

export class AssistantError extends Error {
  constructor(message: string, public kind: 'unavailable' | 'limited' | 'failed' | 'offline' | 'invalid') { super(message); }
}

export async function assistantChat(message: string, history: { role: 'user' | 'model'; text: string }[], lang: ChatLang): Promise<{ reply: string; citations: ChatCitation[] }> {
  let res: Response;
  try {
    res = await fetch('/api/assistant/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeader(), ...citizenHeader() },
      body: JSON.stringify({ message, history, lang }),
    });
  } catch {
    throw new AssistantError('offline', 'offline');
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return { reply: data.reply, citations: data.citations ?? [] };
  const text = data?.message ?? data?.error ?? String(res.status);
  if (res.status === 503) throw new AssistantError(text, 'unavailable');
  if (res.status === 429) throw new AssistantError(text, 'limited');
  if (res.status === 400) throw new AssistantError(text, 'invalid');
  throw new AssistantError(text, 'failed');
}
