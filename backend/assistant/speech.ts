import { GoogleGenAI } from '@google/genai';
import { createHash } from 'node:crypto';
import { isRealKey } from './model';

// ---------------------------------------------------------------------------
// Server voice for the assistant ("Listen"). The browser's own voices are
// tried first (instant, free, offline); this is the fallback for devices with
// no voice for the language (Kannada on most laptops) or when browser speech
// fails to start (Safari quirks). Gemini TTS returns raw 16-bit PCM; we wrap
// it in a WAV header so every browser can play it with <audio>.
// ---------------------------------------------------------------------------

export interface SpeechModel {
  /** Mono 16-bit little-endian PCM and its sample rate. */
  synthesize(text: string, signal?: AbortSignal): Promise<{ pcm: Buffer; sampleRate: number }>;
}

export const DEFAULT_TTS_MODEL = 'gemini-2.5-flash-preview-tts';
export const DEFAULT_TTS_VOICE = 'Kore';
export const MAX_SPEECH_CHARS = 1500;

/** Sample rate from a mime type like "audio/L16;codec=pcm;rate=24000" (Gemini's default is 24 kHz). */
export function rateFromMime(mime: string | undefined): number {
  const m = mime?.match(/rate=(\d+)/);
  return m ? Number(m[1]) : 24000;
}

export class GeminiSpeech implements SpeechModel {
  private ai: GoogleGenAI;
  constructor(apiKey: string, private model = DEFAULT_TTS_MODEL, private voice = DEFAULT_TTS_VOICE) {
    this.ai = new GoogleGenAI({ apiKey });
  }

  async synthesize(text: string, signal?: AbortSignal) {
    const r = await this.ai.models.generateContent({
      model: this.model,
      contents: [{ role: 'user', parts: [{ text }] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.voice } } },
        ...(signal ? { abortSignal: signal } : {}),
      },
    });
    const part = r.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data);
    if (!part?.inlineData?.data) throw new Error('no audio in the reply');
    return { pcm: Buffer.from(part.inlineData.data, 'base64'), sampleRate: rateFromMime(part.inlineData.mimeType) };
  }
}

/** The Gemini voice, or null without a real key or when ASSISTANT_VOICE=off. */
export function makeSpeechModel(env: NodeJS.ProcessEnv = process.env): SpeechModel | null {
  if (!isRealKey(env.GEMINI_API_KEY) || env.ASSISTANT_VOICE?.trim().toLowerCase() === 'off') return null;
  return new GeminiSpeech(env.GEMINI_API_KEY!.trim(), env.ASSISTANT_TTS_MODEL?.trim() || DEFAULT_TTS_MODEL, env.ASSISTANT_TTS_VOICE?.trim() || DEFAULT_TTS_VOICE);
}

/** A playable WAV file around mono 16-bit PCM. */
export function pcmToWav(pcm: Buffer, sampleRate: number): Buffer {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(sampleRate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Small LRU of finished WAVs, so pressing Listen again (or a second ranger) plays at once and costs nothing. */
export class SpeechCache {
  private map = new Map<string, Buffer>();
  constructor(private max = 60) {}
  static key(text: string) { return createHash('sha1').update(text).digest('hex'); }
  get(k: string) {
    const v = this.map.get(k);
    if (v) { this.map.delete(k); this.map.set(k, v); }
    return v;
  }
  set(k: string, v: Buffer) {
    this.map.set(k, v);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
}
