import { describe, it, expect, vi, afterEach } from 'vitest';
import type { Server } from 'http';
import { createApp } from '../backend/app';
import { MemoryStore } from '../backend/store';
import type { ChatModel } from '../backend/assistant/model';
import { SpeechCache, makeSpeechModel, pcmToWav, rateFromMime, type SpeechModel } from '../backend/assistant/speech';
import { AssistantError, assistantSpeech } from '../src/lib/assistant';
import { readFileSync } from 'node:fs';

const NOW = new Date('2026-12-04T12:00:00Z');

describe('server voice helpers', () => {
  it('wraps Gemini PCM in a valid WAV header', () => {
    const pcm = Buffer.alloc(4800, 1);
    const wav = pcmToWav(pcm, 24000);
    expect(wav.length).toBe(44 + 4800);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt32LE(4)).toBe(36 + 4800);
    expect(wav.readUInt16LE(20)).toBe(1);      // PCM
    expect(wav.readUInt16LE(22)).toBe(1);      // mono
    expect(wav.readUInt32LE(24)).toBe(24000);  // sample rate
    expect(wav.readUInt32LE(28)).toBe(48000);  // byte rate
    expect(wav.readUInt16LE(34)).toBe(16);     // bits
    expect(wav.readUInt32LE(40)).toBe(4800);
  });

  it('reads the sample rate from the mime type, defaulting to 24 kHz', () => {
    expect(rateFromMime('audio/L16;codec=pcm;rate=16000')).toBe(16000);
    expect(rateFromMime(undefined)).toBe(24000);
  });

  it('keeps the most recently used clips', () => {
    const c = new SpeechCache(2);
    c.set('a', Buffer.from('a')); c.set('b', Buffer.from('b'));
    c.get('a');                    // a is now newest
    c.set('c', Buffer.from('c'));  // evicts b
    expect(c.get('b')).toBeUndefined();
    expect(c.get('a')?.toString()).toBe('a');
  });

  it('is off without a real key, or with ASSISTANT_VOICE=off', () => {
    expect(makeSpeechModel({} as any)).toBeNull();
    expect(makeSpeechModel({ GEMINI_API_KEY: 'your_gemini_api_key_here' } as any)).toBeNull();
    expect(makeSpeechModel({ GEMINI_API_KEY: 'fake-test-key-not-a-real-secret', ASSISTANT_VOICE: 'off' } as any)).toBeNull();
    expect(makeSpeechModel({ GEMINI_API_KEY: 'fake-test-key-not-a-real-secret' } as any)).not.toBeNull();
  });
});

describe('POST /api/assistant/speak', () => {
  let server: Server | undefined;
  afterEach(() => { server?.close(); server = undefined; vi.restoreAllMocks(); });
  const model: ChatModel = { async step() { return { text: 'ok', calls: [] }; } };

  function start(speech: SpeechModel | null) {
    const app = createApp({ store: new MemoryStore(() => NOW.getTime()), producer: { send: vi.fn(async () => {}) }, now: () => NOW, auth: { pin: '', secret: 's' },
      assistant: { model, speech } });
    server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    const speak = (body: unknown) => fetch(`${base}/api/assistant/speak`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { base, speak };
  }

  it('returns a playable WAV, and says in /status that the voice is there', async () => {
    const synthesize = vi.fn(async () => ({ pcm: Buffer.alloc(2400), sampleRate: 24000 }));
    const { base, speak } = start({ synthesize });
    expect((await (await fetch(`${base}/api/assistant/status`)).json()).voice).toBe(true);
    const r = await speak({ text: 'ನಮಸ್ಕಾರ' });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toBe('audio/wav');
    const wav = Buffer.from(await r.arrayBuffer());
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.length).toBe(44 + 2400);
    expect(synthesize).toHaveBeenCalledWith('ನಮಸ್ಕಾರ', expect.anything());
  });

  it('plays a repeated reply from the cache, and makes one request for two taps at once', async () => {
    let finish!: () => void;
    const gate = new Promise<void>((r) => { finish = r; });
    const synthesize = vi.fn(async () => { await gate; return { pcm: Buffer.alloc(10), sampleRate: 24000 }; });
    const { speak } = start({ synthesize });
    const both = Promise.all([speak({ text: 'Two alerts.' }), speak({ text: 'Two  alerts. ' })]); // same text after tidying
    await vi.waitFor(() => expect(synthesize).toHaveBeenCalledTimes(1));
    finish();
    expect((await both).map((r) => r.status)).toEqual([200, 200]);
    expect((await speak({ text: 'Two alerts.' })).status).toBe(200);
    expect(synthesize).toHaveBeenCalledTimes(1);
  });

  it('503 when there is no server voice, 400 for empty or too-long text, 502 (not a crash) when Gemini fails', async () => {
    expect((await start(null).speak({ text: 'hi' })).status).toBe(503);
    server!.close();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { speak } = start({ synthesize: async () => { throw new Error('quota'); } });
    expect((await speak({})).status).toBe(400);
    expect((await speak({ text: '   ' })).status).toBe(400);
    expect((await speak({ text: 'x'.repeat(1501) })).status).toBe(400);
    const bad = await speak({ text: 'hello' });
    expect(bad.status).toBe(502);
    expect((await bad.json()).error).toBe('voice_failed');
  });
});

describe('browser side of the voice', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('fetches the clip, and words failures for the chat window', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, blob: async () => new Blob(['RIFF']) }) as any));
    expect(await (await assistantSpeech('hi')).text()).toBe('RIFF');
    for (const [status, kind] of [[503, 'unavailable'], [429, 'limited'], [502, 'failed']] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status, json: async () => ({ message: 'm' }) }) as any));
      expect(((await assistantSpeech('hi').catch((e) => e)) as AssistantError).kind).toBe(kind);
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    expect(((await assistantSpeech('hi').catch((e) => e)) as AssistantError).kind).toBe('offline');
  });

  it('falls back to the server voice when browser speech has no voice or never starts, and unlocks audio inside the tap', () => {
    const src = readFileSync(new URL('../src/components/AssistantChat.tsx', import.meta.url), 'utf8');
    expect(src).toMatch(/if \(!synth \|\| !voice\) \{ void speakWithServer/);
    expect(src).toMatch(/setTimeout\(fallBack, START_TIMEOUT_MS\)/);
    expect(src).toMatch(/if \(readAloud \|\| spoken\) unlockAudio\(\)/);
    expect(src).not.toMatch(/new SpeechSynthesisUtterance\(''\)/); // the empty "prime" could jam Safari's queue
  });
});
