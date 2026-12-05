import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  AssistantError, CHAT_LANGS, DEVICE_HEADER, HISTORY_TURNS, SPEECH_LANG, STRINGS, assistantChat, buildHistory, chatDeviceId, deleteConversation,
  listConversations, loadConversation, pickVoice, replyLang, speakableText, speechChunks, uiStrings, type ChatMessage,
} from '../src/lib/assistant';
import { readFileSync } from 'node:fs';

afterEach(() => vi.unstubAllGlobals());

describe('assistant UI helpers', () => {
  it('has complete English, Hindi and Kannada wording, in the right scripts', () => {
    const keys = Object.keys(STRINGS.en).sort();
    for (const l of ['hi', 'kn'] as const) {
      expect(Object.keys(STRINGS[l]).sort()).toEqual(keys);
      for (const v of Object.values(STRINGS[l]).flat()) expect(String(v).length).toBeGreaterThan(0);
    }
    expect(STRINGS.hi.placeholder).toMatch(/[ऀ-ॿ]/);
    expect(STRINGS.kn.placeholder).toMatch(/[ಀ-೿]/);
    expect(STRINGS.en.suggestions).toHaveLength(3);
    expect(STRINGS.hi.suggestions).toHaveLength(3);
    expect(STRINGS.kn.suggestions).toHaveLength(3);
  });

  it('picks UI wording: chosen language wins; auto follows the browser, else English', () => {
    expect(uiStrings('kn', 'en-US')).toBe(STRINGS.kn);
    expect(uiStrings('auto', 'hi-IN')).toBe(STRINGS.hi);
    expect(uiStrings('auto', 'kn')).toBe(STRINGS.kn);
    expect(uiStrings('auto', 'fr-FR')).toBe(STRINGS.en);
    expect(uiStrings('auto')).toBe(STRINGS.en);
  });

  it('maps every language to a speech-recognition locale', () => {
    expect(CHAT_LANGS).toEqual(['auto', 'en', 'hi', 'kn']);
    expect(SPEECH_LANG.hi).toBe('hi-IN');
    expect(SPEECH_LANG.kn).toBe('kn-IN');
    expect(SPEECH_LANG.auto).toBe('en-IN');
  });

  it('sends only the recent real turns as history (no errors, no empty text, no citations)', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', text: 'a' },
      { role: 'model', text: 'sorry', error: true },
      { role: 'model', text: '  ' },
      { role: 'model', text: 'b', citations: [{ kind: 'alert', id: 'x', label: 'X' }] },
    ];
    expect(buildHistory(msgs)).toEqual([{ role: 'user', text: 'a' }, { role: 'model', text: 'b' }]);
    const many: ChatMessage[] = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'model' : 'user', text: `m${i}` }));
    const h = buildHistory(many);
    expect(h).toHaveLength(HISTORY_TURNS);
    expect(h.at(-1)!.text).toBe('m29');
  });
});

describe('assistantChat client', () => {
  const reply = (status: number, body: unknown) => vi.fn(async () => ({ ok: status < 400, status, json: async () => body }) as any);

  it('posts message, history and language, and returns reply and citations', async () => {
    const fetchMock = reply(200, { reply: 'hello', citations: [{ kind: 'alert', id: 'a1', label: 'A' }] });
    vi.stubGlobal('fetch', fetchMock);
    const r = await assistantChat('hi', [{ role: 'user', text: 'x' }], 'kn');
    expect(r).toEqual({ reply: 'hello', citations: [{ kind: 'alert', id: 'a1', label: 'A' }], conversationId: null, saved: false });
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('/api/assistant/chat');
    expect(JSON.parse(init.body)).toEqual({ message: 'hi', history: [{ role: 'user', text: 'x' }], lang: 'kn' });
  });

  it('continues a saved conversation, marks dictated questions, and sends this browser\'s chat id', async () => {
    const mem = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v), removeItem: (k: string) => mem.delete(k) });
    const fetchMock = reply(200, { reply: 'ok', citations: [], conversationId: 'chat_aaaaaaaaaaaaaaaaaaaaaaaa', saved: true });
    vi.stubGlobal('fetch', fetchMock);
    const r = await assistantChat('hi', [], 'hi', { conversationId: 'chat_aaaaaaaaaaaaaaaaaaaaaaaa', spoken: true });
    expect(r).toMatchObject({ conversationId: 'chat_aaaaaaaaaaaaaaaaaaaaaaaa', saved: true });
    const init = (fetchMock.mock.calls[0] as any)[1];
    expect(JSON.parse(init.body)).toMatchObject({ conversationId: 'chat_aaaaaaaaaaaaaaaaaaaaaaaa', spoken: true });
    const dev = init.headers[DEVICE_HEADER];
    expect(dev).toMatch(/^dev_[a-f0-9]{32}$/);
    await assistantChat('again', [], 'auto');
    expect((fetchMock.mock.calls[1] as any)[1].headers[DEVICE_HEADER]).toBe(dev); // stable per browser
  });

  it('lists, opens and deletes saved chats', async () => {
    const fetchMock = vi.fn(async (url: string, init?: any) => ({
      ok: true, status: 200,
      json: async () => (url.endsWith('/conversations') ? { conversations: [{ id: 'chat_1', title: 'T', messages: 2 }] }
        : { conversation: { id: 'chat_1' }, messages: [{ role: 'user', text: 'q', spoken: true, at: 'x' }, { role: 'model', text: 'a', citations: [{ kind: 'alert', id: 'a1', label: 'A' }], at: 'x' }] }),
      init,
    }) as any);
    vi.stubGlobal('fetch', fetchMock);
    expect((await listConversations())[0].title).toBe('T');
    expect((await loadConversation('chat_1')).messages).toEqual([
      { role: 'user', text: 'q', spoken: true }, { role: 'model', text: 'a', citations: [{ kind: 'alert', id: 'a1', label: 'A' }] },
    ]);
    await deleteConversation('chat_1');
    expect((fetchMock.mock.calls[2] as any)[1].method).toBe('DELETE');
  });

  it('classifies failures so the window can word them: unavailable, limited, invalid, failed, offline', async () => {
    const kind = async (status: number) => {
      vi.stubGlobal('fetch', reply(status, { error: 'x', message: 'server words' }));
      return assistantChat('hi', [], 'auto').catch((e: AssistantError) => e);
    };
    expect(((await kind(503)) as AssistantError).kind).toBe('unavailable');
    expect(((await kind(429)) as AssistantError).kind).toBe('limited');
    expect(((await kind(400)) as AssistantError).kind).toBe('invalid');
    expect(((await kind(502)) as AssistantError).kind).toBe('failed');
    expect(((await kind(429)) as AssistantError).message).toBe('server words');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(((await assistantChat('hi', [], 'auto').catch((e) => e)) as AssistantError).kind).toBe('offline');
  });
});

describe('read aloud', () => {
  it('speaks a reply in the language it is written in', () => {
    expect(replyLang('Two alerts need attention.')).toBe('en');
    expect(replyLang('इस हफ़्ते 2 अलर्ट हैं (alt_123)')).toBe('hi');
    expect(replyLang('ಈ ವಾರ 2 ಎಚ್ಚರಿಕೆಗಳು')).toBe('kn');
    expect(SPEECH_LANG[replyLang('ಈ ವಾರ')]).toBe('kn-IN');
  });

  it('does not read out markdown marks, links or record ids', () => {
    expect(speakableText('**2 alerts** need you:\n- Sandur (alt_abc123): 1.2 ha\n- Hasdeo `aoi_x9`\nSee https://x.y/z'))
      .toBe('2 alerts need you: Sandur: 1.2 ha. Hasdeo. See');
  });

  it('splits long replies into short pieces (Chrome cuts off long speech), keeping Hindi sentence ends', () => {
    const chunks = speechChunks('One. Two is here! इस हफ़्ते तीन अलर्ट हैं। ' + 'word '.repeat(60), 60);
    expect(chunks[0]).toBe('One. Two is here! इस हफ़्ते तीन अलर्ट हैं।');
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(60);
    expect(chunks.join(' ').split('word').length - 1).toBe(60); // nothing lost
    expect(speechChunks('')).toEqual([]);
  });

  it('picks an installed voice for the language, preferring on-device ones; none means none', () => {
    const voices = [{ lang: 'en-US', name: 'Samantha' }, { lang: 'hi-IN', name: 'Google हिन्दी', localService: false }, { lang: 'hi_IN', name: 'Lekha', localService: true }];
    expect(pickVoice(voices, 'hi-IN')?.name).toBe('Lekha');
    expect(pickVoice([{ lang: 'kn', name: 'Soumya' }], 'kn-IN')?.name).toBe('Soumya');
    expect(pickVoice(voices, 'kn-IN')).toBeNull();
  });

  it('creates one random chat id per browser', () => {
    const mem = new Map<string, string>();
    const storage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    const id = chatDeviceId(storage);
    expect(id).toMatch(/^dev_[a-f0-9]{32}$/);
    expect(chatDeviceId(storage)).toBe(id);
    expect(chatDeviceId(null)).toBeNull();
  });
});

describe('assistant wiring', () => {
  const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

  it('is mounted on the dashboard, and in the browser bundle imports no backend runtime code', () => {
    expect(read('src/components/DashboardView.tsx')).toMatch(/<AssistantChat/);
    for (const f of ['src/lib/assistant.ts', 'src/components/AssistantChat.tsx']) {
      const imports = read(f).split('\n').filter((l) => /^import /.test(l) && /backend\//.test(l));
      expect(imports.filter((l) => !/^import type /.test(l))).toEqual([]);
    }
  });

  it('shows replies as plain text, never as HTML, and opens through a portal', () => {
    const src = read('src/components/AssistantChat.tsx');
    expect(src).not.toMatch(/dangerouslySetInnerHTML/);
    expect(src).toMatch(/createPortal/);
    // every reply has a Listen button; dictated questions are answered by voice
    expect(src).toMatch(/t\.listen/);
    expect(src).toMatch(/readAloud \|\| spoken/);
  });

  it('keeps the API key out of the browser bundle', () => {
    for (const f of ['src/lib/assistant.ts', 'src/components/AssistantChat.tsx']) expect(read(f)).not.toMatch(/GEMINI|VITE_.*KEY|process\.env/);
  });
});
