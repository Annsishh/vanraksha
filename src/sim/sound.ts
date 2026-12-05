import type { Tool } from './tools';

// ---------------------------------------------------------------------------
// Simulator sounds, synthesised with WebAudio (no audio files to download or
// cache, so they work offline): a two-stroke chainsaw, the creak and thud of a
// falling tree, crackling fire, machinery rumble and the satellite's ping.
// The AudioContext is created on first use (browsers allow audio only after a
// user gesture — the first click on the forest).
// ---------------------------------------------------------------------------

export type SoundKind = 'chainsaw' | 'fire' | 'machinery';

export const soundForTool = (t: Tool): SoundKind | null =>
  t === 'chainsaw' || t === 'clearfell' ? 'chainsaw' : t === 'fire' ? 'fire' : t === 'mining' || t === 'road' ? 'machinery' : null;

const defaultFactory = (): AudioContext | null => {
  if (typeof window === 'undefined') return null;
  const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  return AC ? new AC() : null;
};

type Stoppable = { stop: () => void };

export class SimSound {
  private ctx: AudioContext | null | undefined;
  private muted = false;
  private loop: Stoppable | null = null;

  constructor(private factory: () => AudioContext | null = defaultFactory) {}

  get isMuted() { return this.muted; }
  setMuted(m: boolean) { this.muted = m; if (m) this.toolStop(); }

  private audio(): AudioContext | null {
    if (this.muted) return null;
    if (this.ctx === undefined) { try { this.ctx = this.factory(); } catch { this.ctx = null; } }
    if (this.ctx && this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
    return this.ctx ?? null;
  }

  private noise(ctx: AudioContext, seconds = 2): AudioBufferSourceNode {
    const n = Math.floor(ctx.sampleRate * seconds);
    const buf = ctx.createBuffer(1, n, ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < n; i++) data[i] = Math.random() * 2 - 1;
    const src = ctx.createBufferSource();
    src.buffer = buf;
    return src;
  }

  private gain(ctx: AudioContext, value: number): GainNode {
    const g = ctx.createGain();
    g.gain.setValueAtTime(value, ctx.currentTime);
    return g;
  }

  /** A looping sound with a quick fade-out when stopped. */
  private looping(ctx: AudioContext, sources: (OscillatorNode | AudioBufferSourceNode)[], out: GainNode): Stoppable {
    out.connect(ctx.destination);
    for (const s of sources) { if ('loop' in s) s.loop = true; s.start(); }
    return {
      stop: () => {
        const t = ctx.currentTime;
        out.gain.setTargetAtTime(0.0001, t, 0.03);
        for (const s of sources) { try { s.stop(t + 0.15); } catch { /* already stopped */ } }
      },
    };
  }

  private chainsaw(ctx: AudioContext): Stoppable {
    // Two-stroke engine: a sawtooth whose pitch wobbles at ~9 Hz, through a lowpass
    const engine = ctx.createOscillator(); engine.type = 'sawtooth'; engine.frequency.setValueAtTime(105, ctx.currentTime);
    const lfo = ctx.createOscillator(); lfo.frequency.setValueAtTime(9, ctx.currentTime);
    const depth = this.gain(ctx, 18); lfo.connect(depth); depth.connect(engine.frequency);
    const tone = ctx.createBiquadFilter(); tone.type = 'lowpass'; tone.frequency.setValueAtTime(1800, ctx.currentTime);
    const out = this.gain(ctx, 0.06);
    engine.connect(tone); tone.connect(out);
    return this.looping(ctx, [engine, lfo], out);
  }

  private fire(ctx: AudioContext): Stoppable {
    const hiss = this.noise(ctx);
    const band = ctx.createBiquadFilter(); band.type = 'bandpass'; band.frequency.setValueAtTime(2600, ctx.currentTime); band.Q.setValueAtTime(0.8, ctx.currentTime);
    const out = this.gain(ctx, 0.05);
    // Crackle: a fast square LFO on the level
    const crackle = ctx.createOscillator(); crackle.type = 'square'; crackle.frequency.setValueAtTime(13, ctx.currentTime);
    const amount = this.gain(ctx, 0.03); crackle.connect(amount); amount.connect(out.gain);
    hiss.connect(band); band.connect(out);
    return this.looping(ctx, [hiss, crackle], out);
  }

  private machinery(ctx: AudioContext): Stoppable {
    const rumble = this.noise(ctx);
    const low = ctx.createBiquadFilter(); low.type = 'lowpass'; low.frequency.setValueAtTime(240, ctx.currentTime);
    const diesel = ctx.createOscillator(); diesel.type = 'sawtooth'; diesel.frequency.setValueAtTime(52, ctx.currentTime);
    const dieselLevel = this.gain(ctx, 0.25);
    const out = this.gain(ctx, 0.12);
    rumble.connect(low); low.connect(out); diesel.connect(dieselLevel); dieselLevel.connect(out);
    return this.looping(ctx, [rumble, diesel], out);
  }

  /** Starts the tool's sound (replacing any other); it plays until toolStop(). */
  toolStart(tool: Tool) {
    this.toolStop();
    const kind = soundForTool(tool);
    const ctx = this.audio();
    if (!kind || !ctx) return;
    this.loop = kind === 'chainsaw' ? this.chainsaw(ctx) : kind === 'fire' ? this.fire(ctx) : this.machinery(ctx);
  }

  toolStop() { this.loop?.stop(); this.loop = null; }

  /** Creak as the tree starts to go, thud when it lands `fallMs` later. */
  treeFall(fallMs: number) {
    const ctx = this.audio();
    if (!ctx) return;
    const t0 = ctx.currentTime, land = t0 + fallMs / 1000;
    const creak = this.noise(ctx, fallMs / 1000);
    const band = ctx.createBiquadFilter(); band.type = 'bandpass'; band.Q.setValueAtTime(12, t0);
    band.frequency.setValueAtTime(420, t0); band.frequency.exponentialRampToValueAtTime(160, land);
    const creakLevel = this.gain(ctx, 0.0001); creakLevel.gain.exponentialRampToValueAtTime(0.25, t0 + 0.3); creakLevel.gain.exponentialRampToValueAtTime(0.0001, land);
    creak.connect(band); band.connect(creakLevel); creakLevel.connect(ctx.destination);
    creak.start(t0); creak.stop(land);
    // Thud: a falling low sine with a burst of noise
    const boom = ctx.createOscillator(); boom.type = 'sine';
    boom.frequency.setValueAtTime(75, land); boom.frequency.exponentialRampToValueAtTime(32, land + 0.5);
    const boomLevel = this.gain(ctx, 0.0001); boomLevel.gain.setValueAtTime(0.0001, t0);
    boomLevel.gain.exponentialRampToValueAtTime(0.7, land + 0.02); boomLevel.gain.exponentialRampToValueAtTime(0.0001, land + 0.6);
    boom.connect(boomLevel); boomLevel.connect(ctx.destination);
    boom.start(t0); boom.stop(land + 0.7);
  }

  /** Two soft tones when the satellite pass starts. */
  passPing() {
    const ctx = this.audio();
    if (!ctx) return;
    [880, 1320].forEach((f, k) => {
      const t = ctx.currentTime + k * 0.14;
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.setValueAtTime(f, t);
      const g = this.gain(ctx, 0.0001); g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.12, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      o.connect(g); g.connect(ctx.destination);
      o.start(t); o.stop(t + 0.55);
    });
  }
}
