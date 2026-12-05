import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  AssistantError, CHAT_LANGS, HISTORY_TURNS, SPEECH_LANG, STRINGS, assistantChat, buildHistory, uiStrings, type ChatMessage,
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
    expect(r).toEqual({ reply: 'hello', citations: [{ kind: 'alert', id: 'a1', label: 'A' }] });
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('/api/assistant/chat');
    expect(JSON.parse(init.body)).toEqual({ message: 'hi', history: [{ role: 'user', text: 'x' }], lang: 'kn' });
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
  });

  it('keeps the API key out of the browser bundle', () => {
    for (const f of ['src/lib/assistant.ts', 'src/components/AssistantChat.tsx']) expect(read(f)).not.toMatch(/GEMINI|VITE_.*KEY|process\.env/);
  });
});
