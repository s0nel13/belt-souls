/**
 * 100% procedural Web Audio synthesis engine for the game.
 *
 * Design constraints:
 * - No external audio files or URLs. Every cue is synthesized from oscillators
 *   and three cached deterministic noise buffers (white + pink + brown) generated
 *   once on unlock().
 * - Lazy AudioContext creation on first user gesture via unlock().
 * - Master chain: dryBus -> warm saturation -> compressor -> masterGain -> ctx.destination,
 *   plus reverbSend -> procedural 2.3s dark stone cathedral ConvolverNode -> lowpass ->
 *   reverbGain -> compressor.
 * - Every public method is fail-safe: absence of AudioContext (Node / old
 *   browsers), suspended context, closed context, or any Web Audio exception
 *   results in a silent no-op and never throws into gameplay.
 */

interface AudioContextGlobals {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

type NoiseKind = 'white' | 'pink' | 'brown';
type HitVariant = 'sword' | 'hammer' | 'player';

function resolveAudioContextCtor(): typeof AudioContext | null {
  const globals = globalThis as typeof globalThis & AudioContextGlobals;
  const ctor = globals.AudioContext ?? globals.webkitAudioContext;
  return typeof ctor === 'function' ? ctor : null;
}

function clampVolume(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function clampHoldSec(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0.6;
  return Math.min(8, Math.max(0.12, value));
}

/** Deterministic mulberry32 PRNG used for seeded procedural buffers. */
function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Small organic pitch/filter variation factor (±amount), e.g. ±7%. */
function jitterFactor(amount = 0.07): number {
  return 1 + (Math.random() * 2 - 1) * amount;
}

/** Smooth attack/decay envelope on a fresh AudioParam (avoids exponential ramp to 0). */
function applyEnvelope(
  param: AudioParam,
  when: number,
  attackSec: number,
  peak: number,
  decaySec: number,
): void {
  const attack = Math.max(0.002, attackSec);
  const decay = Math.max(0.01, decaySec);
  const level = Math.max(0.0002, peak);
  param.setValueAtTime(0.0001, when);
  param.exponentialRampToValueAtTime(level, when + attack);
  param.exponentialRampToValueAtTime(0.0001, when + attack + decay);
}

/** Soft warm analog saturation curve with slight even-harmonic asymmetry. */
function buildSaturationCurve() {
  const samples = 2048;
  const curve = new Float32Array(samples);
  const norm = Math.tanh(1.72);
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    const y = Math.tanh(1.6 * x + 0.12 * x * x);
    curve[i] = Math.max(-1, Math.min(1, y / norm));
  }
  return curve;
}

/** Aggressive hard-clipping curve for supersonic whip cracks and driven sub. */
function buildHardClipCurve() {
  const samples = 1024;
  const curve = new Float32Array(samples);
  for (let i = 0; i < samples; i += 1) {
    const x = (i / (samples - 1)) * 2 - 1;
    curve[i] = Math.max(-0.78, Math.min(0.78, x * 2.6));
  }
  return curve;
}

/** Creates a per-cue output node with independent dry and cathedral reverb sends. */
function createOutput(
  ctx: AudioContext,
  dryBus: AudioNode,
  reverbSend: AudioNode,
  dry: number,
  wet: number,
): GainNode {
  const out = ctx.createGain();
  if (dry > 0) {
    if (dry === 1) {
      out.connect(dryBus);
    } else {
      const dryGain = ctx.createGain();
      dryGain.gain.value = dry;
      out.connect(dryGain);
      dryGain.connect(dryBus);
    }
  }
  if (wet > 0) {
    if (wet === 1) {
      out.connect(reverbSend);
    } else {
      const wetGain = ctx.createGain();
      wetGain.gain.value = wet;
      out.connect(wetGain);
      wetGain.connect(reverbSend);
    }
  }
  return out;
}

interface ToneOptions {
  readonly type: OscillatorType;
  readonly freqStart: number;
  readonly freqEnd?: number;
  readonly attackSec: number;
  readonly peak: number;
  readonly decaySec: number;
  readonly detuneCents?: number;
}

/** Schedules a filtered-or-direct oscillator tone and returns the oscillator. */
function scheduleTone(
  ctx: AudioContext,
  destination: AudioNode,
  when: number,
  options: ToneOptions,
): OscillatorNode {
  const osc = ctx.createOscillator();
  osc.type = options.type;
  const startFreq = Math.max(1, options.freqStart);
  osc.frequency.setValueAtTime(startFreq, when);
  if (options.freqEnd !== undefined && Number.isFinite(options.freqEnd)) {
    const endFreq = Math.max(1, options.freqEnd);
    const sweepSec = Math.max(0.01, options.attackSec + options.decaySec);
    if (endFreq !== startFreq) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, when + sweepSec);
    }
  }
  if (options.detuneCents !== undefined) {
    osc.detune.value = options.detuneCents;
  }

  const gain = ctx.createGain();
  applyEnvelope(gain.gain, when, options.attackSec, options.peak, options.decaySec);
  osc.connect(gain);
  gain.connect(destination);
  osc.start(when);
  osc.stop(when + Math.max(0.002, options.attackSec) + Math.max(0.01, options.decaySec) + 0.06);
  return osc;
}

interface DrivenToneOptions extends ToneOptions {
  readonly drive?: number;
}

/** Schedules a soft-clipped driven tone for chest-punching sub impacts. */
function scheduleDrivenTone(
  ctx: AudioContext,
  destination: AudioNode,
  when: number,
  options: DrivenToneOptions,
): OscillatorNode {
  const osc = ctx.createOscillator();
  osc.type = options.type;
  const startFreq = Math.max(1, options.freqStart);
  osc.frequency.setValueAtTime(startFreq, when);
  if (options.freqEnd !== undefined && Number.isFinite(options.freqEnd)) {
    const endFreq = Math.max(1, options.freqEnd);
    const sweepSec = Math.max(0.01, options.attackSec + options.decaySec);
    if (endFreq !== startFreq) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, when + sweepSec);
    }
  }
  if (options.detuneCents !== undefined) {
    osc.detune.value = options.detuneCents;
  }

  const env = ctx.createGain();
  applyEnvelope(env.gain, when, options.attackSec, options.peak, options.decaySec);
  const drive = ctx.createGain();
  drive.gain.value = options.drive ?? 2;
  const shaper = ctx.createWaveShaper();
  shaper.curve = buildSaturationCurve();
  shaper.oversample = '2x';
  const post = ctx.createGain();
  post.gain.value = 0.72;

  osc.connect(env);
  env.connect(drive);
  drive.connect(shaper);
  shaper.connect(post);
  post.connect(destination);
  osc.start(when);
  osc.stop(when + Math.max(0.002, options.attackSec) + Math.max(0.01, options.decaySec) + 0.08);
  return osc;
}

interface NoiseOptions {
  readonly filterType: BiquadFilterType;
  readonly freqStart: number;
  readonly freqEnd?: number;
  readonly q?: number;
  readonly attackSec: number;
  readonly peak: number;
  readonly decaySec: number;
  readonly offsetSec?: number;
}

/** Schedules a one-shot noise burst from a cached buffer. */
function scheduleNoise(
  ctx: AudioContext,
  destination: AudioNode,
  buffer: AudioBuffer | null,
  when: number,
  options: NoiseOptions,
): AudioBufferSourceNode | null {
  if (!buffer) return null;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = options.filterType;
  const startFreq = Math.max(20, options.freqStart);
  filter.frequency.setValueAtTime(startFreq, when);
  if (options.freqEnd !== undefined && Number.isFinite(options.freqEnd)) {
    const endFreq = Math.max(20, options.freqEnd);
    const sweepSec = Math.max(0.01, options.attackSec + options.decaySec);
    if (endFreq !== startFreq) {
      filter.frequency.exponentialRampToValueAtTime(endFreq, when + sweepSec);
    }
  }
  if (options.q !== undefined) {
    filter.Q.value = options.q;
  }

  const gain = ctx.createGain();
  applyEnvelope(gain.gain, when, options.attackSec, options.peak, options.decaySec);

  src.connect(filter);
  filter.connect(gain);
  gain.connect(destination);
  src.start(when, options.offsetSec ?? 0);
  src.stop(when + Math.max(0.002, options.attackSec) + Math.max(0.01, options.decaySec) + 0.08);
  return src;
}

/** Schedules a heavily hard-clipped noise transient (whip crack, snap). */
function scheduleClippedNoise(
  ctx: AudioContext,
  destination: AudioNode,
  buffer: AudioBuffer | null,
  when: number,
  options: NoiseOptions,
  drive = 3,
): AudioBufferSourceNode | null {
  if (!buffer) return null;
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.loop = true;

  const filter = ctx.createBiquadFilter();
  filter.type = options.filterType;
  filter.frequency.setValueAtTime(Math.max(20, options.freqStart), when);
  if (options.freqEnd !== undefined && Number.isFinite(options.freqEnd)) {
    const endFreq = Math.max(20, options.freqEnd);
    const sweepSec = Math.max(0.01, options.attackSec + options.decaySec);
    if (endFreq !== options.freqStart) {
      filter.frequency.exponentialRampToValueAtTime(endFreq, when + sweepSec);
    }
  }
  if (options.q !== undefined) {
    filter.Q.value = options.q;
  }

  const env = ctx.createGain();
  applyEnvelope(env.gain, when, options.attackSec, options.peak, options.decaySec);
  const pre = ctx.createGain();
  pre.gain.value = drive;
  const shaper = ctx.createWaveShaper();
  shaper.curve = buildHardClipCurve();
  shaper.oversample = '2x';
  const post = ctx.createGain();
  post.gain.value = 0.55;

  src.connect(filter);
  filter.connect(env);
  env.connect(pre);
  pre.connect(shaper);
  shaper.connect(post);
  post.connect(destination);
  src.start(when, options.offsetSec ?? 0);
  src.stop(when + Math.max(0.002, options.attackSec) + Math.max(0.01, options.decaySec) + 0.1);
  return src;
}

interface LeatherTensionVoice {
  readonly gain: GainNode;
  readonly sources: readonly AudioScheduledSourceNode[];
  stopped: boolean;
}

interface AmbientVoice {
  readonly out: GainNode;
  readonly gain: GainNode;
  readonly filter: BiquadFilterNode;
  readonly phase2Gain: GainNode;
  readonly sources: readonly AudioScheduledSourceNode[];
}

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private dryBus: GainNode | null = null;
  private reverbSend: GainNode | null = null;
  private muted = false;
  private masterVolume = 0.85;
  private disposed = false;

  private whiteNoise: AudioBuffer | null = null;
  private pinkNoise: AudioBuffer | null = null;
  private brownNoise: AudioBuffer | null = null;

  private ambient: AmbientVoice | null = null;
  private ambientDesired = false;
  private phase2Intensity = false;

  private leatherTension: LeatherTensionVoice | null = null;

  /** Must be called from a user gesture; creates/resumes the AudioContext safely. */
  unlock(): void {
    if (this.disposed) return;
    try {
      if (!this.ctx) {
        const Ctor = resolveAudioContextCtor();
        if (!Ctor) return;
        const ctx = new Ctor();
        this.ctx = ctx;
        this.buildGraph(ctx);
        if (!this.dryBus || !this.reverbSend || !this.masterGain) {
          this.ctx = null;
          return;
        }
        this.ensureNoiseBuffers(ctx);
      }

      const ctx = this.ctx;
      if (!ctx) return;
      if (!this.whiteNoise || !this.pinkNoise || !this.brownNoise) {
        this.ensureNoiseBuffers(ctx);
      }
      if (this.ambientDesired && !this.ambient) {
        this.buildAmbient();
      }
      if (ctx.state === 'suspended') {
        const resumePromise = ctx.resume();
        if (resumePromise && typeof resumePromise.catch === 'function') {
          resumePromise.catch(() => {
            // Autoplay policy can still block; all cues remain safe no-ops.
          });
        }
      }
    } catch {
      // Audio is strictly optional; never propagate failures to gameplay.
    }
  }

  setMuted(muted: boolean): void {
    this.muted = Boolean(muted);
    this.applyMasterGain();
  }

  isMuted(): boolean {
    return this.muted;
  }

  setMasterVolume(vol: number): void {
    this.masterVolume = clampVolume(vol);
    this.applyMasterGain();
  }

  getMasterVolume(): number {
    return this.masterVolume;
  }

  startAmbient(): void {
    if (this.disposed) return;
    this.ambientDesired = true;
    try {
      if (!this.ctx || !this.masterGain || !this.dryBus || !this.reverbSend) return;
      if (this.ambient) return;
      this.buildAmbient();
    } catch {
      // no-op
    }
  }

  stopAmbient(): void {
    this.ambientDesired = false;
    try {
      const voice = this.ambient;
      this.ambient = null;
      const ctx = this.ctx;
      if (!voice || !ctx) return;
      const now = ctx.currentTime;
      voice.gain.gain.cancelScheduledValues(now);
      voice.gain.gain.setTargetAtTime(0.0001, now, 0.14);
      const stopAt = now + 0.8;
      for (const source of voice.sources) {
        try {
          source.stop(stopAt);
        } catch {
          // Already stopped/ended.
        }
      }
    } catch {
      // no-op
    }
  }

  /** Fades in the brooding Phase 2 minor-second string/organ bed. */
  setPhase2Intensity(active: boolean): void {
    this.phase2Intensity = Boolean(active);
    try {
      const voice = this.ambient;
      const ctx = this.ctx;
      if (!voice || !ctx || this.disposed || ctx.state === 'closed') return;
      const now = ctx.currentTime;
      voice.phase2Gain.gain.cancelScheduledValues(now);
      voice.phase2Gain.gain.setTargetAtTime(this.phase2Intensity ? 1 : 0.0001, now, 0.8);
      voice.filter.frequency.cancelScheduledValues(now);
      voice.filter.frequency.setTargetAtTime(this.phase2Intensity ? 215 : 295, now, 0.9);
      voice.gain.gain.cancelScheduledValues(now);
      voice.gain.gain.setTargetAtTime(this.phase2Intensity ? 0.15 : 0.12, now, 0.8);
    } catch {
      // no-op
    }
  }

  /** Organic stick-slip strained leather creak with rising dread rumble during RANDOM_HOLD. */
  playLeatherTension(holdSec: number): void {
    this.stopLeatherTension();
    this.withRunning((ctx, dry, reverb) => {
      const duration = clampHoldSec(holdSec);
      const t = ctx.currentTime;
      const out = createOutput(ctx, dry, reverb, 1, 0.42);
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.32, t + duration * 0.28);
      gain.gain.exponentialRampToValueAtTime(0.95, t + duration);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + duration + 0.14);
      gain.connect(out);

      const sources: AudioScheduledSourceNode[] = [];

      // Narrow-band pink-noise leather stickslip creak, rising in pitch.
      const creakNoise = this.createNoise(ctx, 'pink');
      if (creakNoise) {
        const band = ctx.createBiquadFilter();
        band.type = 'bandpass';
        band.Q.value = 7.5;
        band.frequency.setValueAtTime(320, t);
        band.frequency.exponentialRampToValueAtTime(780, t + duration);
        // Gritty stick-slip flutter modulated onto gain.
        const flutter = ctx.createGain();
        flutter.gain.value = 0.42;
        const lfo = ctx.createOscillator();
        lfo.type = 'sawtooth';
        lfo.frequency.setValueAtTime(7.5, t);
        lfo.frequency.exponentialRampToValueAtTime(17, t + duration);
        const lfoDepth = ctx.createGain();
        lfoDepth.gain.value = 0.36;
        lfo.connect(lfoDepth);
        lfoDepth.connect(flutter.gain);
        const level = ctx.createGain();
        level.gain.value = 0.5;
        creakNoise.connect(band);
        band.connect(flutter);
        flutter.connect(level);
        level.connect(gain);
        creakNoise.start(t);
        creakNoise.stop(t + duration + 0.22);
        lfo.start(t);
        lfo.stop(t + duration + 0.22);
        sources.push(creakNoise, lfo);
      }

      // Second strained fiber layer with faster gritty flutter.
      const fiberNoise = this.createNoise(ctx, 'pink');
      if (fiberNoise) {
        const band = ctx.createBiquadFilter();
        band.type = 'bandpass';
        band.Q.value = 9.5;
        band.frequency.setValueAtTime(430, t);
        band.frequency.exponentialRampToValueAtTime(700, t + duration);
        const flutter = ctx.createGain();
        flutter.gain.value = 0.18;
        const lfo = ctx.createOscillator();
        lfo.type = 'sawtooth';
        lfo.frequency.setValueAtTime(11, t);
        lfo.frequency.exponentialRampToValueAtTime(23, t + duration);
        const lfoDepth = ctx.createGain();
        lfoDepth.gain.value = 0.28;
        lfo.connect(lfoDepth);
        lfoDepth.connect(flutter.gain);
        const level = ctx.createGain();
        level.gain.value = 0.28;
        fiberNoise.connect(band);
        band.connect(flutter);
        flutter.connect(level);
        level.connect(gain);
        fiberNoise.start(t, 0.7);
        fiberNoise.stop(t + duration + 0.22);
        lfo.start(t);
        lfo.stop(t + duration + 0.22);
        sources.push(fiberNoise, lfo);
      }

      // Rising subterranean dread rumble 44 -> 66 Hz.
      const rumble = ctx.createOscillator();
      rumble.type = 'triangle';
      rumble.frequency.setValueAtTime(44, t);
      rumble.frequency.linearRampToValueAtTime(66, t + duration);
      const rumbleFilter = ctx.createBiquadFilter();
      rumbleFilter.type = 'lowpass';
      rumbleFilter.frequency.setValueAtTime(110, t);
      rumbleFilter.frequency.exponentialRampToValueAtTime(170, t + duration);
      rumbleFilter.Q.value = 1.4;
      const rumbleGain = ctx.createGain();
      rumbleGain.gain.setValueAtTime(0.08, t);
      rumbleGain.gain.exponentialRampToValueAtTime(0.32, t + duration);
      rumble.connect(rumbleFilter);
      rumbleFilter.connect(rumbleGain);
      rumbleGain.connect(gain);
      rumble.start(t);
      rumble.stop(t + duration + 0.22);
      sources.push(rumble);

      const subNoise = this.createNoise(ctx, 'brown');
      if (subNoise) {
        const subFilter = ctx.createBiquadFilter();
        subFilter.type = 'lowpass';
        subFilter.frequency.setValueAtTime(70, t);
        subFilter.frequency.exponentialRampToValueAtTime(130, t + duration);
        subFilter.Q.value = 1.1;
        const subGain = ctx.createGain();
        subGain.gain.setValueAtTime(0.05, t);
        subGain.gain.exponentialRampToValueAtTime(0.24, t + duration);
        subNoise.connect(subFilter);
        subFilter.connect(subGain);
        subGain.connect(gain);
        subNoise.start(t, 0.4);
        subNoise.stop(t + duration + 0.22);
        sources.push(subNoise);
      }

      const voice: LeatherTensionVoice = { gain, sources, stopped: false };
      this.leatherTension = voice;
      const firstSource = sources[0];
      if (firstSource) {
        firstSource.addEventListener('ended', () => {
          if (this.leatherTension === voice) {
            this.leatherTension = null;
          }
          try {
            gain.disconnect();
            out.disconnect();
          } catch {
            // no-op
          }
        });
      }
    });
  }

  stopLeatherTension(): void {
    try {
      const voice = this.leatherTension;
      this.leatherTension = null;
      if (!voice || voice.stopped) return;
      voice.stopped = true;
      const ctx = this.ctx;
      if (!ctx) return;
      const now = ctx.currentTime;
      try {
        voice.gain.gain.cancelScheduledValues(now);
        voice.gain.gain.setTargetAtTime(0.0001, now, 0.025);
      } catch {
        // no-op
      }
      const stopAt = now + 0.14;
      for (const source of voice.sources) {
        try {
          source.stop(stopAt);
        } catch {
          // Already stopped/ended.
        }
      }
    } catch {
      // no-op
    }
  }

  /** Chilling metallic buckle glint and sharp air intake warning during SNAP_TELL. */
  playBeltSnapTell(): void {
    this.stopLeatherTension();
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.05);
      const out = createOutput(ctx, dry, reverb, 0.72, 0.92);

      // Brief metallic buckle glint: 2.9 kHz + 4.35 kHz inharmonic sparkle.
      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: 2900 * p,
        freqEnd: 2870 * p,
        attackSec: 0.001,
        peak: 0.13,
        decaySec: 0.2,
        detuneCents: 4,
      });
      scheduleTone(ctx, out, t + 0.004, {
        type: 'sine',
        freqStart: 4350 * p,
        freqEnd: 4300 * p,
        attackSec: 0.001,
        peak: 0.085,
        decaySec: 0.13,
        detuneCents: -6,
      });
      scheduleNoise(ctx, out, this.whiteNoise, t, {
        filterType: 'bandpass',
        freqStart: 3700 * p,
        freqEnd: 3100 * p,
        q: 5,
        attackSec: 0.001,
        peak: 0.11,
        decaySec: 0.026,
        offsetSec: Math.random() * 2,
      });

      // High-tension air intake whistle: filtered noise sweep 2.8 -> 6.2 kHz.
      scheduleNoise(ctx, out, this.whiteNoise, t + 0.008, {
        filterType: 'bandpass',
        freqStart: 2800 * p,
        freqEnd: 6200 * p,
        q: 4.6,
        attackSec: 0.075,
        peak: 0.32,
        decaySec: 0.3,
        offsetSec: Math.random() * 1.2,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 1150 * p,
        freqEnd: 2500 * p,
        q: 3.1,
        attackSec: 0.05,
        peak: 0.14,
        decaySec: 0.22,
        offsetSec: Math.random() * 1.5,
      });
    });
  }

  /** Thunderous overhead whip-to-cobblestone slam. */
  playBeltStrike(isReverse: boolean): void {
    this.stopLeatherTension();
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.04) * (isReverse ? 1.08 : 1);

      const crackOut = createOutput(ctx, dry, reverb, 1, 0.38);

      // 0 ms: supersonic whip crack — 10 ms hard-clipped highpass 2.4 kHz white noise.
      scheduleClippedNoise(
        ctx,
        crackOut,
        this.whiteNoise,
        t,
        {
          filterType: 'highpass',
          freqStart: 2400 * p,
          q: 0.9,
          attackSec: 0.0008,
          peak: 0.95,
          decaySec: 0.012,
          offsetSec: Math.random() * 2,
        },
        3.4,
      );
      scheduleClippedNoise(
        ctx,
        crackOut,
        this.whiteNoise,
        t + 0.004,
        {
          filterType: 'bandpass',
          freqStart: 4700 * p,
          freqEnd: 1700 * p,
          q: 1.4,
          attackSec: 0.001,
          peak: 0.6,
          decaySec: 0.011,
          offsetSec: Math.random() * 2,
        },
        2.5,
      );

      // 18 ms: earth-shattering cobblestone impact boom echoing through cathedral.
      const impactOut = createOutput(ctx, dry, reverb, 1, 0.82);
      const hitAt = t + 0.018;
      scheduleDrivenTone(ctx, impactOut, hitAt, {
        type: 'sine',
        freqStart: 108 * p,
        freqEnd: 24,
        attackSec: 0.006,
        peak: 1,
        decaySec: 0.72,
        drive: 2.6,
      });
      scheduleTone(ctx, impactOut, hitAt + 0.004, {
        type: 'triangle',
        freqStart: 64 * p,
        freqEnd: 21,
        attackSec: 0.008,
        peak: 0.55,
        decaySec: 0.62,
      });
      scheduleNoise(ctx, impactOut, this.brownNoise, hitAt, {
        filterType: 'lowpass',
        freqStart: 320 * p,
        freqEnd: 60,
        q: 0.9,
        attackSec: 0.008,
        peak: 0.72,
        decaySec: 0.58,
        offsetSec: 0.3 + Math.random(),
      });
      scheduleNoise(ctx, impactOut, this.pinkNoise, hitAt, {
        filterType: 'bandpass',
        freqStart: 260 * p,
        freqEnd: 65,
        q: 1.1,
        attackSec: 0.006,
        peak: 0.52,
        decaySec: 0.9,
        offsetSec: 0.2 + Math.random(),
      });
      scheduleNoise(ctx, impactOut, this.whiteNoise, hitAt, {
        filterType: 'bandpass',
        freqStart: 1850 * p,
        freqEnd: 520,
        q: 1,
        attackSec: 0.002,
        peak: 0.36,
        decaySec: 0.09,
        offsetSec: Math.random() * 2,
      });

      // 40–220 ms: five staggered micro cobblestone-debris clicks.
      const debrisOut = createOutput(ctx, dry, reverb, 0.72, 0.55);
      const clickTimes = [0.048, 0.079, 0.118, 0.163, 0.212];
      const clickFreqs = [2200, 3150, 1900, 4550, 2700];
      for (let i = 0; i < clickTimes.length; i += 1) {
        const when = t + (clickTimes[i] ?? 0) + Math.random() * 0.006;
        const freq = (clickFreqs[i] ?? 2400) * jitterFactor(0.09);
        scheduleNoise(ctx, debrisOut, this.whiteNoise, when, {
          filterType: 'bandpass',
          freqStart: freq,
          freqEnd: freq * 0.58,
          q: 3.8,
          attackSec: 0.001,
          peak: 0.115 - i * 0.012,
          decaySec: 0.026,
          offsetSec: Math.random() * 2.2,
        });
      }
    });
  }

  /** Dark dissonant boss ambush sting during HEAL_PUNISH. */
  playHealPunishAlert(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.04);
      const out = createOutput(ctx, dry, reverb, 1, 0.72);

      // Dissonant low brass/iron tritone growl (110 + 155.5 Hz).
      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = 1.5;
      filter.frequency.setValueAtTime(120, t);
      filter.frequency.exponentialRampToValueAtTime(660, t + 0.18);
      filter.frequency.exponentialRampToValueAtTime(200, t + 1.1);
      const env = ctx.createGain();
      env.gain.setValueAtTime(0.0001, t);
      env.gain.exponentialRampToValueAtTime(0.72, t + 0.055);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 1.12);
      filter.connect(env);
      env.connect(out);

      const growlFreqs = [55 * p, 110 * p, 155.5 * p];
      for (let i = 0; i < growlFreqs.length; i += 1) {
        const base = growlFreqs[i] ?? 110;
        for (let voice = 0; voice < 2; voice += 1) {
          const osc = ctx.createOscillator();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(base, t);
          osc.frequency.exponentialRampToValueAtTime(base * 0.94, t + 1.05);
          osc.detune.value = voice === 0 ? -7 : 8;
          const voiceGain = ctx.createGain();
          voiceGain.gain.value = i === 0 ? 0.16 : 0.26;
          osc.connect(voiceGain);
          voiceGain.connect(filter);
          osc.start(t);
          osc.stop(t + 1.2);
        }
      }

      // Sharp metallic scrape into heavy reverb.
      const scrapeOut = createOutput(ctx, dry, reverb, 0.55, 0.95);
      scheduleNoise(ctx, scrapeOut, this.whiteNoise, t + 0.02, {
        filterType: 'bandpass',
        freqStart: 3200 * p,
        freqEnd: 5600 * p,
        q: 4.4,
        attackSec: 0.012,
        peak: 0.48,
        decaySec: 0.2,
        offsetSec: Math.random() * 2,
      });
      const ironModes = [620, 1100, 1740];
      for (let i = 0; i < ironModes.length; i += 1) {
        const freq = (ironModes[i] ?? 620) * p;
        scheduleTone(ctx, scrapeOut, t + 0.028 + i * 0.003, {
          type: i === 0 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: freq * 0.93,
          attackSec: 0.003,
          peak: 0.17 / (1 + i * 0.45),
          decaySec: 0.5 - i * 0.07,
          detuneCents: i % 2 === 0 ? -8 : 9,
        });
      }
    });
  }

  /** Pure turbulent air-cut for sword swings (no tonal beeps). */
  playSwordWhoosh(heavy: boolean, comboIndex = 0): void {
    const idx = Number.isFinite(comboIndex) ? Math.max(0, Math.floor(comboIndex)) : 0;
    const isBackhand = idx === 1;
    const isFinisher = idx === 2;
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const rand = 0.94 + Math.random() * 0.12;
      const dur = isBackhand
        ? 0.2 * rand
        : isFinisher
          ? (heavy ? 0.54 : 0.42) * rand
          : (heavy ? 0.36 : 0.24) * rand;
      const p =
        jitterFactor(0.075) *
        (heavy ? 0.82 : 1) *
        (isBackhand ? 1.14 : isFinisher ? 0.84 : 1);
      const out = createOutput(
        ctx,
        dry,
        reverb,
        1,
        isFinisher ? 0.42 : heavy ? 0.34 : 0.26,
      );

      // Main turbulent air-cut: pink noise bandpass 1250 -> 260 Hz.
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 1250 * p,
        freqEnd: 260 * p,
        q: 1.5,
        attackSec: dur * 0.33,
        peak: isFinisher ? (heavy ? 0.42 : 0.32) : heavy ? 0.36 : 0.25,
        decaySec: isBackhand ? 0.15 : isFinisher ? dur * 0.72 : dur * 0.67,
        offsetSec: Math.random() * 1.8,
      });

      // White noise air-cut body.
      scheduleNoise(ctx, out, this.whiteNoise, t + dur * 0.05, {
        filterType: 'bandpass',
        freqStart: 1600 * p,
        freqEnd: 320 * p,
        q: 1.15,
        attackSec: dur * 0.26,
        peak: isFinisher ? 0.18 : heavy ? 0.2 : 0.14,
        decaySec: isBackhand ? 0.14 : isFinisher ? dur * 0.68 : dur * 0.62,
        offsetSec: Math.random() * 1.8,
      });

      // Crisp blade-edge air hiss 2800 -> 1300 Hz.
      scheduleNoise(ctx, out, this.whiteNoise, t + dur * 0.08, {
        filterType: 'bandpass',
        freqStart: 2800 * p,
        freqEnd: 1300 * p,
        q: 2.4,
        attackSec: dur * 0.22,
        peak: isFinisher ? 0.16 : heavy ? 0.14 : isBackhand ? 0.11 : 0.095,
        decaySec: isBackhand ? 0.13 : isFinisher ? dur * 0.65 : dur * 0.58,
        offsetSec: Math.random() * 1.8,
      });
    });
  }

  /** Massive heavy-iron air tear with subtle chain/iron weight shift. */
  playHammerSwing(heavy: boolean): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const dur = (heavy ? 0.52 : 0.4) * (0.95 + Math.random() * 0.1);
      const p = jitterFactor(0.07) * (heavy ? 1 : 0.9);
      const out = createOutput(ctx, dry, reverb, 1, 0.38);

      // Deep resonant brown/pink sweep 380 -> 78 Hz.
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 380 * p,
        freqEnd: 78 * p,
        q: 1.8,
        attackSec: dur * 0.36,
        peak: heavy ? 0.46 : 0.36,
        decaySec: dur * 0.64,
        offsetSec: Math.random() * 1.2,
      });
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 260 * p,
        freqEnd: 82 * p,
        q: 1.1,
        attackSec: dur * 0.4,
        peak: heavy ? 0.38 : 0.3,
        decaySec: dur * 0.6,
        offsetSec: Math.random() * 1.2,
      });

      // Subtle heavy chain/iron weight shift rattling late in the arc.
      const shiftTimes = [dur * 0.28, dur * 0.58];
      for (let i = 0; i < shiftTimes.length; i += 1) {
        const when = t + (shiftTimes[i] ?? 0.1);
        scheduleNoise(ctx, out, this.whiteNoise, when, {
          filterType: 'bandpass',
          freqStart: (1450 + i * 780) * p,
          freqEnd: (1050 + i * 420) * p,
          q: 4.2,
          attackSec: 0.012,
          peak: 0.07 - i * 0.02,
          decaySec: 0.055,
          offsetSec: Math.random() * 2,
        });
        const freq = (450 + i * 330) * p;
        scheduleTone(ctx, out, when + 0.01, {
          type: 'sine',
          freqStart: freq,
          freqEnd: freq * 0.95,
          attackSec: 0.003,
          peak: 0.032,
          decaySec: 0.11,
          detuneCents: i % 2 === 0 ? -9 : 8,
        });
      }
    });
  }

  /** WET FLESH / BONE / ARMOR CRUNCH. Three-layer micro-staggered visceral Souls impact. */
  playHitImpact(heavy: boolean, variant: HitVariant = 'sword'): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.065);
      const isPlayer = variant === 'player';
      const isHammer = variant === 'hammer';
      const heavyHit = heavy || isHammer;

      const bodyOut = createOutput(ctx, dry, reverb, 1, isPlayer ? 0.38 : 0.5);
      const ringOut = createOutput(ctx, dry, reverb, 0.35, 0.92);

      // ---- Layer 1 (0 ms): chest-punching sub-bass thump ----
      if (isPlayer) {
        // Duller heavy breastplate dent thud + hollow knocked-wind sub impact.
        scheduleDrivenTone(ctx, bodyOut, t, {
          type: 'sine',
          freqStart: 118 * p,
          freqEnd: 27,
          attackSec: 0.004,
          peak: 0.9,
          decaySec: 0.42,
          drive: 2.2,
        });
        scheduleTone(ctx, bodyOut, t + 0.012, {
          type: 'triangle',
          freqStart: 190 * p,
          freqEnd: 68,
          attackSec: 0.004,
          peak: 0.34,
          decaySec: 0.16,
        });
        scheduleTone(ctx, bodyOut, t + 0.024, {
          type: 'sine',
          freqStart: 58,
          freqEnd: 24,
          attackSec: 0.01,
          peak: 0.48,
          decaySec: 0.38,
        });
      } else if (isHammer || heavy) {
        // Driven hard into the soft-clipper for hammer / heavy hits.
        scheduleDrivenTone(ctx, bodyOut, t, {
          type: 'sine',
          freqStart: (isHammer ? 115 : 128) * p,
          freqEnd: isHammer ? 26 : 30,
          attackSec: 0.004,
          peak: 0.94,
          decaySec: isHammer ? 0.5 : 0.4,
          drive: 2.6,
        });
        scheduleTone(ctx, bodyOut, t + 0.006, {
          type: 'triangle',
          freqStart: 118 * p,
          freqEnd: 46,
          attackSec: 0.004,
          peak: 0.36,
          decaySec: 0.2,
        });
      } else {
        scheduleTone(ctx, bodyOut, t, {
          type: 'sine',
          freqStart: 130 * p,
          freqEnd: 34,
          attackSec: 0.003,
          peak: 0.82,
          decaySec: 0.3,
        });
      }

      // ---- Layer 2 (4 ms): wet flesh/bone/armor crunch transient ----
      const crunchAt = t + 0.004 + (Math.random() * 0.0015);
      // Sculpted 780 Hz bandpass pink-noise crunch, razor attack 3 ms.
      scheduleNoise(ctx, bodyOut, this.pinkNoise, crunchAt, {
        filterType: 'bandpass',
        freqStart: (isPlayer ? 520 : 780) * p,
        freqEnd: (isPlayer ? 210 : 360) * p,
        q: 1.15,
        attackSec: 0.003,
        peak: isPlayer ? 0.46 : heavyHit ? 0.58 : 0.45,
        decaySec: isPlayer ? 0.065 : 0.054,
        offsetSec: Math.random() * 2.2,
      });
      // 2100 Hz white-noise bone/armor snap.
      scheduleNoise(ctx, bodyOut, this.whiteNoise, crunchAt + 0.001, {
        filterType: 'bandpass',
        freqStart: (isPlayer ? 1250 : 2100) * p,
        freqEnd: (isPlayer ? 600 : 980) * p,
        q: 1.6,
        attackSec: 0.002,
        peak: isPlayer ? 0.18 : heavyHit ? 0.35 : 0.27,
        decaySec: 0.045,
        offsetSec: Math.random() * 2.2,
      });
      // Low wet body thump.
      scheduleNoise(ctx, bodyOut, this.pinkNoise, crunchAt, {
        filterType: 'lowpass',
        freqStart: 900 * p,
        freqEnd: 230,
        q: 0.9,
        attackSec: 0.004,
        peak: heavyHit ? 0.42 : 0.3,
        decaySec: heavyHit ? 0.09 : 0.065,
        offsetSec: Math.random() * 2.2,
      });

      // ---- Layer 3 (10 ms): dark steel plate-armor scrape/ring ----
      const ringAt = t + 0.01;
      const modes: readonly number[] = isHammer
        ? [340, 670, 1180]
        : isPlayer
          ? [420, 760, 1320]
          : [640, 1190, 1940, 2890];
      let ringFilter: BiquadFilterNode | null = null;
      if (isPlayer) {
        ringFilter = ctx.createBiquadFilter();
        ringFilter.type = 'lowpass';
        ringFilter.frequency.value = 1450;
        ringFilter.Q.value = 0.8;
        ringFilter.connect(ringOut);
      }
      const metalTarget: AudioNode = ringFilter ?? ringOut;
      for (let i = 0; i < modes.length; i += 1) {
        const freq = (modes[i] ?? 640) * p * jitterFactor(0.025);
        const baseDecay = isPlayer ? 0.16 : isHammer ? 0.22 : 0.19;
        scheduleTone(ctx, metalTarget, ringAt + i * 0.0015, {
          type: i === 0 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: freq * 0.985,
          attackSec: 0.002,
          peak: (isPlayer ? 0.085 : heavyHit ? 0.14 : 0.115) / (1 + i * 0.62),
          decaySec: Math.max(0.06, baseDecay * (1 - i * 0.14)),
          detuneCents: (i % 2 === 0 ? -6 : 8) + (Math.random() * 8 - 4),
        });
      }
      // Metallic scrape noise across the plate.
      scheduleNoise(ctx, ringOut, this.whiteNoise, ringAt, {
        filterType: 'bandpass',
        freqStart: (isPlayer ? 2100 : 3100) * p,
        freqEnd: (isPlayer ? 1300 : 4300) * p,
        q: 3,
        attackSec: 0.003,
        peak: isPlayer ? 0.06 : 0.12,
        decaySec: isPlayer ? 0.06 : 0.075,
        offsetSec: Math.random() * 2,
      });
    });
  }

  /** Six-mode inharmonic forged-iron shield clang, plus guard shatter when broken. */
  playShieldClang(broken: boolean): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.04);
      const out = createOutput(ctx, dry, reverb, 0.9, 0.88);

      // True 6-mode inharmonic forged-iron ring.
      const modes = [430, 810, 1295, 1960, 2720, 3890];
      for (let i = 0; i < modes.length; i += 1) {
        const freq = (modes[i] ?? 500) * p * jitterFactor(0.02);
        scheduleTone(ctx, out, t + i * 0.0012, {
          type: i < 2 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: freq * (broken ? 0.94 : 0.994),
          attackSec: 0.002,
          peak: (broken ? 0.3 : 0.34) / (1 + i * 0.42),
          decaySec: (broken ? 0.3 : 1.0) / (1 + i * 0.17),
          detuneCents: i % 2 === 0 ? -5 : 8,
        });
      }

      // Sharp metallic strike transient.
      scheduleNoise(ctx, out, this.whiteNoise, t, {
        filterType: 'highpass',
        freqStart: 2200 * p,
        q: 0.9,
        attackSec: 0.001,
        peak: broken ? 0.5 : 0.55,
        decaySec: 0.045,
        offsetSec: Math.random() * 2,
      });
      scheduleNoise(ctx, out, this.whiteNoise, t + 0.002, {
        filterType: 'bandpass',
        freqStart: 3500 * p,
        freqEnd: 2100 * p,
        q: 3,
        attackSec: 0.0015,
        peak: 0.26,
        decaySec: 0.03,
        offsetSec: Math.random() * 2,
      });
      scheduleTone(ctx, out, t, {
        type: 'triangle',
        freqStart: 196 * p,
        freqEnd: 160 * p,
        attackSec: 0.003,
        peak: 0.2,
        decaySec: 0.2,
      });

      if (broken) {
        // Brutal sub-bass guard-shatter crack + metallic clatter cascade.
        const shatterOut = createOutput(ctx, dry, reverb, 1, 0.7);
        scheduleDrivenTone(ctx, shatterOut, t + 0.008, {
          type: 'sine',
          freqStart: 150 * p,
          freqEnd: 38,
          attackSec: 0.006,
          peak: 0.92,
          decaySec: 0.46,
          drive: 2.5,
        });
        scheduleNoise(ctx, shatterOut, this.brownNoise, t + 0.008, {
          filterType: 'lowpass',
          freqStart: 420 * p,
          freqEnd: 85,
          q: 0.9,
          attackSec: 0.005,
          peak: 0.52,
          decaySec: 0.38,
          offsetSec: Math.random() * 1.2,
        });

        const clatterTimes = [0.045, 0.082, 0.135, 0.2, 0.275, 0.36, 0.47];
        const clatterFreqs = [1850, 2680, 1450, 3120, 2150, 3550, 2440];
        for (let i = 0; i < clatterTimes.length; i += 1) {
          const when = t + (clatterTimes[i] ?? 0);
          const freq = (clatterFreqs[i] ?? 2000) * p * jitterFactor(0.08);
          scheduleNoise(ctx, shatterOut, this.whiteNoise, when, {
            filterType: 'bandpass',
            freqStart: freq,
            freqEnd: freq * 0.55,
            q: 4,
            attackSec: 0.0015,
            peak: 0.15 - i * 0.012,
            decaySec: 0.045,
            offsetSec: Math.random() * 2,
          });
        }
        const shardTones = [1180, 1720, 2380, 920];
        for (let i = 0; i < shardTones.length; i += 1) {
          const freq = (shardTones[i] ?? 1200) * p;
          scheduleTone(ctx, shatterOut, t + 0.055 + i * 0.06, {
            type: 'sine',
            freqStart: freq,
            freqEnd: freq * 0.88,
            attackSec: 0.002,
            peak: 0.07 / (1 + i * 0.3),
            decaySec: 0.16 - i * 0.02,
            detuneCents: i % 2 === 0 ? -10 : 11,
          });
        }
      }
    });
  }

  /** Iconic Souls/Elden Ring stance-break thunder boom with bronze gong echo. */
  playStaggerBreak(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.03);
      const out = createOutput(ctx, dry, reverb, 1, 0.86);

      // Massive resonant low-end drop 95 -> 24 Hz.
      scheduleDrivenTone(ctx, out, t, {
        type: 'sine',
        freqStart: 95 * p,
        freqEnd: 24,
        attackSec: 0.008,
        peak: 1,
        decaySec: 1.1,
        drive: 2.5,
      });
      scheduleTone(ctx, out, t + 0.03, {
        type: 'sine',
        freqStart: 62 * p,
        freqEnd: 20,
        attackSec: 0.01,
        peak: 0.56,
        decaySec: 0.95,
      });

      // Thunder crack and rolling stone rumble.
      scheduleNoise(ctx, out, this.whiteNoise, t, {
        filterType: 'bandpass',
        freqStart: 1800 * p,
        freqEnd: 300,
        q: 0.9,
        attackSec: 0.002,
        peak: 0.44,
        decaySec: 0.14,
        offsetSec: Math.random() * 2,
      });
      scheduleNoise(ctx, out, this.brownNoise, t + 0.02, {
        filterType: 'lowpass',
        freqStart: 520 * p,
        freqEnd: 65,
        q: 0.8,
        attackSec: 0.015,
        peak: 0.68,
        decaySec: 1.0,
        offsetSec: Math.random() * 1.5,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 260 * p,
        freqEnd: 65,
        q: 1.1,
        attackSec: 0.01,
        peak: 0.44,
        decaySec: 0.88,
        offsetSec: Math.random() * 1.5,
      });

      // Deep dark bronze gong overtones echoing 1.6s into cathedral.
      const gongModes = [82.4, 138.6, 196, 277.2, 415.3, 587.3, 830.6];
      for (let i = 0; i < gongModes.length; i += 1) {
        const freq = (gongModes[i] ?? 82.4) * p;
        scheduleTone(ctx, out, t + 0.012 + i * 0.008, {
          type: i < 2 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: freq * 0.94,
          attackSec: i < 2 ? 0.02 : 0.006,
          peak: 0.27 / (1 + i * 0.42),
          decaySec: Math.max(0.5, 1.72 - i * 0.17),
          detuneCents: i % 2 === 0 ? -4 : 6,
        });
      }
    });
  }

  /** Dark Souls-inspired muted flask unstopper, heavy swallow, and faint hearth intake. */
  playEstusGulp(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.03);
      const out = createOutput(ctx, dry, reverb, 0.34, 0.2);

      // Muted leather draw & cloth rustle as the knight reaches for the flask.
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 310 * p,
        freqEnd: 165 * p,
        q: 0.9,
        attackSec: 0.03,
        peak: 0.034,
        decaySec: 0.14,
        offsetSec: Math.random() * 1.6,
      });

      // Soft muffled cork / thick stoneware unstopper thump (no bright glass pings).
      scheduleNoise(ctx, out, this.brownNoise, t + 0.06, {
        filterType: 'lowpass',
        freqStart: 240 * p,
        freqEnd: 95 * p,
        q: 0.85,
        attackSec: 0.008,
        peak: 0.048,
        decaySec: 0.065,
        offsetSec: Math.random() * 1.6,
      });

      // Two heavy, damped organic swallows (low-Q filtered noise, downward settle).
      for (let i = 0; i < 2; i += 1) {
        const when = t + 0.24 + i * 0.2;
        const stepPitch = (1 - i * 0.09) * p;
        scheduleNoise(ctx, out, this.pinkNoise, when, {
          filterType: 'bandpass',
          freqStart: 290 * stepPitch,
          freqEnd: 155 * stepPitch,
          q: 1.75,
          attackSec: 0.032,
          peak: 0.064 - i * 0.012,
          decaySec: 0.125,
          offsetSec: 0.15 + i * 0.55,
        });
        scheduleNoise(ctx, out, this.brownNoise, when + 0.012, {
          filterType: 'lowpass',
          freqStart: 240 * stepPitch,
          freqEnd: 92 * stepPitch,
          q: 0.8,
          attackSec: 0.024,
          peak: 0.06 - i * 0.01,
          decaySec: 0.14,
          offsetSec: 0.45 + i * 0.4,
        });
      }

      // Faint warm hearth intake breath leading into HEAL_APPLIED at 0.65s.
      const breathOut = createOutput(ctx, dry, reverb, 0.22, 0.5);
      scheduleNoise(ctx, breathOut, this.brownNoise, t + 0.36, {
        filterType: 'lowpass',
        freqStart: 210 * p,
        freqEnd: 410 * p,
        q: 0.7,
        attackSec: 0.22,
        peak: 0.028,
        decaySec: 0.34,
        offsetSec: Math.random() * 1.5,
      });
    });
  }

  /** Dark Souls warm ember/hearth restoration swell in cathedral reverb. */
  playHealChime(): void {
    this.withRunning((ctx, dry, reverb) => {
      this.scheduleEstusShimmer(ctx, dry, reverb, ctx.currentTime, 0.058);
    });
  }

  /** Grounded leather/armor tumble and muted cobblestone landing for dodge roll. */
  playRoll(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.06);
      const out = createOutput(ctx, dry, reverb, 1, 0.28);

      // Low body/air whoosh into the roll (warm filtered noise only, zero pitched tones).
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 190 * p,
        freqEnd: 480 * p,
        q: 0.9,
        attackSec: 0.075,
        peak: 0.16,
        decaySec: 0.2,
        offsetSec: Math.random() * 1.8,
      });
      scheduleNoise(ctx, out, this.brownNoise, t + 0.015, {
        filterType: 'lowpass',
        freqStart: 420 * p,
        freqEnd: 130 * p,
        q: 0.75,
        attackSec: 0.09,
        peak: 0.18,
        decaySec: 0.24,
        offsetSec: Math.random() * 1.8,
      });

      // Muted shoulder/armor contact with cobblestone mid-roll (pure damped noise, no synth tones).
      const tumbleAt = t + 0.14;
      scheduleNoise(ctx, out, this.brownNoise, tumbleAt, {
        filterType: 'lowpass',
        freqStart: 250 * p,
        freqEnd: 85 * p,
        q: 0.75,
        attackSec: 0.008,
        peak: 0.22,
        decaySec: 0.12,
        offsetSec: Math.random() * 1.8,
      });
      scheduleNoise(ctx, out, this.pinkNoise, tumbleAt + 0.005, {
        filterType: 'bandpass',
        freqStart: 540 * p,
        freqEnd: 290 * p,
        q: 1.25,
        attackSec: 0.004,
        peak: 0.07,
        decaySec: 0.07,
        offsetSec: Math.random() * 1.8,
      });

      // Soft cobblestone foot-plant settle at the end of the roll.
      const landAt = t + 0.34;
      scheduleTone(ctx, out, landAt, {
        type: 'sine',
        freqStart: 64 * p,
        freqEnd: 36,
        attackSec: 0.006,
        peak: 0.13,
        decaySec: 0.095,
      });
      scheduleNoise(ctx, out, this.brownNoise, landAt, {
        filterType: 'lowpass',
        freqStart: 220 * p,
        freqEnd: 75,
        q: 0.75,
        attackSec: 0.005,
        peak: 0.2,
        decaySec: 0.13,
        offsetSec: Math.random() * 1.8,
      });
      scheduleNoise(ctx, out, this.pinkNoise, landAt + 0.006, {
        filterType: 'bandpass',
        freqStart: 760 * p,
        freqEnd: 380 * p,
        q: 1.4,
        attackSec: 0.003,
        peak: 0.032,
        decaySec: 0.04,
        offsetSec: Math.random() * 1.8,
      });
    });
  }

  /** Soft, deep leather-and-iron boot thud on damp cobblestones (no harsh highs). */
  playFootstep(sprinting: boolean): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.08);
      const p2 = jitterFactor(0.09);
      const out = createOutput(ctx, dry, reverb, 0.92, 0.22);

      // Deep muted boot-heel weight on stone (70–210 Hz).
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: (sprinting ? 215 : 175) * p,
        freqEnd: 72 * p,
        q: 0.75,
        attackSec: 0.005,
        peak: sprinting ? 0.13 : 0.085,
        decaySec: 0.055,
        offsetSec: Math.random() * 2,
      });

      // Soft damp-stone sole contact (170–420 Hz, warm roll-off).
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.003, {
        filterType: 'lowpass',
        freqStart: (sprinting ? 430 : 340) * p2,
        freqEnd: 165 * p2,
        q: 0.7,
        attackSec: 0.005,
        peak: sprinting ? 0.068 : 0.044,
        decaySec: 0.038,
        offsetSec: Math.random() * 2,
      });

      // Subtle low cobblestone grit settle (180–320 Hz).
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.006, {
        filterType: 'bandpass',
        freqStart: (sprinting ? 320 : 260) * p,
        freqEnd: 150 * p,
        q: 0.95,
        attackSec: 0.004,
        peak: sprinting ? 0.038 : 0.024,
        decaySec: 0.032,
        offsetSec: Math.random() * 2,
      });
    });
  }

  /** Iconic BONFIRE LIT: deep warm hearth flame surge plus solemn chime. */
  playBonfireRest(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.04);
      const out = createOutput(ctx, dry, reverb, 1, 0.55);
      const chimeOut = createOutput(ctx, dry, reverb, 0.5, 0.92);

      // Deep roaring low-passed fire swell.
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 175 * p,
        freqEnd: 690 * p,
        q: 0.85,
        attackSec: 0.46,
        peak: 0.38,
        decaySec: 1.6,
        offsetSec: 0.1 + Math.random() * 0.6,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.04, {
        filterType: 'lowpass',
        freqStart: 320 * p,
        freqEnd: 780 * p,
        q: 0.9,
        attackSec: 0.36,
        peak: 0.22,
        decaySec: 1.4,
        offsetSec: 0.3 + Math.random() * 0.6,
      });
      scheduleNoise(ctx, out, this.whiteNoise, t, {
        filterType: 'highpass',
        freqStart: 1900,
        q: 0.7,
        attackSec: 0.32,
        peak: 0.045,
        decaySec: 1.35,
        offsetSec: Math.random() * 1.2,
      });

      // Warm fire crackles.
      const crackleTimes = [0.24, 0.45, 0.71, 0.94, 1.22, 1.5];
      for (let i = 0; i < crackleTimes.length; i += 1) {
        const when = t + (crackleTimes[i] ?? 0);
        scheduleNoise(ctx, out, this.whiteNoise, when, {
          filterType: 'bandpass',
          freqStart: (1750 + i * 240) * jitterFactor(0.1),
          freqEnd: 950,
          q: 3.4,
          attackSec: 0.002,
          peak: 0.05,
          decaySec: 0.03,
          offsetSec: 0.2 + i * 0.17,
        });
      }

      // Warm hearth low hum.
      scheduleTone(ctx, out, t + 0.1, {
        type: 'triangle',
        freqStart: 55,
        freqEnd: 51,
        attackSec: 0.42,
        peak: 0.12,
        decaySec: 1.6,
      });

      // Solemn warm resonant chime (D-A-D-F#) echoing in cathedral reverb.
      const chimeFreqs = [293.66, 440, 587.33, 739.99];
      const chimeFilter = ctx.createBiquadFilter();
      chimeFilter.type = 'lowpass';
      chimeFilter.frequency.value = 2400;
      chimeFilter.Q.value = 0.6;
      chimeFilter.connect(chimeOut);
      for (let i = 0; i < chimeFreqs.length; i += 1) {
        const freq = (chimeFreqs[i] ?? 293.66) * p * jitterFactor(0.01);
        scheduleTone(ctx, chimeFilter, t + 0.26 + i * 0.14, {
          type: i % 2 === 0 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: freq * 0.998,
          attackSec: 0.035,
          peak: 0.08 / (1 + i * 0.18),
          decaySec: 1.35 + i * 0.18,
          detuneCents: i % 2 === 0 ? -4 : 5,
        });
      }
    });
  }

  /** Eerie low-pass wind wash through the cathedral reverb on fog gate entry. */
  playFogEnter(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.04);
      const out = createOutput(ctx, dry, reverb, 1, 0.86);

      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 215 * p,
        freqEnd: 780 * p,
        q: 1.35,
        attackSec: 0.72,
        peak: 0.27,
        decaySec: 1.62,
        offsetSec: Math.random() * 1.2,
      });
      scheduleNoise(ctx, out, this.brownNoise, t + 0.08, {
        filterType: 'lowpass',
        freqStart: 120 * p,
        freqEnd: 330 * p,
        q: 1.1,
        attackSec: 0.7,
        peak: 0.2,
        decaySec: 1.5,
        offsetSec: 0.2 + Math.random() * 0.8,
      });
      scheduleNoise(ctx, out, this.whiteNoise, t + 0.15, {
        filterType: 'bandpass',
        freqStart: 640 * p,
        freqEnd: 280 * p,
        q: 3.5,
        attackSec: 0.62,
        peak: 0.075,
        decaySec: 1.25,
        offsetSec: Math.random() * 1.5,
      });
      scheduleNoise(ctx, out, this.whiteNoise, t + 0.3, {
        filterType: 'bandpass',
        freqStart: 1450 * p,
        freqEnd: 880 * p,
        q: 2.2,
        attackSec: 0.55,
        peak: 0.04,
        decaySec: 1.15,
        offsetSec: Math.random() * 1.5,
      });

      // Eerie low stone-arch resonance.
      scheduleTone(ctx, out, t, {
        type: 'triangle',
        freqStart: 96 * p,
        freqEnd: 87,
        attackSec: 0.58,
        peak: 0.075,
        decaySec: 1.4,
      });
      scheduleTone(ctx, out, t + 0.05, {
        type: 'sine',
        freqStart: 142.5 * p,
        freqEnd: 131,
        attackSec: 0.65,
        peak: 0.045,
        decaySec: 1.3,
      });
    });
  }

  /** Deep ominous eclipse war-horn and cathedral bell toll for Boss Phase 2. */
  playBossPhase2(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.03);
      const out = createOutput(ctx, dry, reverb, 1, 0.78);
      const bellOut = createOutput(ctx, dry, reverb, 0.4, 0.95);

      // Dark brass swell: 55 + 82.4 + 164.8 Hz low-passed detuned saws.
      const hornBus = ctx.createGain();
      hornBus.gain.setValueAtTime(0.0001, t);
      hornBus.gain.exponentialRampToValueAtTime(0.56, t + 0.85);
      hornBus.gain.setValueAtTime(0.56, t + 1.8);
      hornBus.gain.exponentialRampToValueAtTime(0.0001, t + 3.4);
      hornBus.connect(out);

      const hornFilter = ctx.createBiquadFilter();
      hornFilter.type = 'lowpass';
      hornFilter.Q.value = 1.25;
      hornFilter.frequency.setValueAtTime(170, t);
      hornFilter.frequency.exponentialRampToValueAtTime(720, t + 0.9);
      hornFilter.frequency.exponentialRampToValueAtTime(190, t + 3.05);
      hornFilter.connect(hornBus);

      const hornFreqs = [55 * p, 82.4 * p, 164.8 * p];
      for (let i = 0; i < hornFreqs.length; i += 1) {
        const freq = hornFreqs[i] ?? 55;
        for (let voice = 0; voice < 2; voice += 1) {
          const osc = ctx.createOscillator();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(freq, t);
          osc.frequency.exponentialRampToValueAtTime(freq * 0.985, t + 3.1);
          osc.detune.value = voice === 0 ? -7 : 8;
          const voiceGain = ctx.createGain();
          voiceGain.gain.value = i === 0 ? 0.28 : i === 1 ? 0.22 : 0.12;
          osc.connect(voiceGain);
          voiceGain.connect(hornFilter);
          osc.start(t);
          osc.stop(t + 3.45);
        }
      }

      // Deep cathedral bell toll.
      const bellModes = [82.4, 123.5, 164.8, 247, 329.6, 415.3];
      for (let i = 0; i < bellModes.length; i += 1) {
        const freq = (bellModes[i] ?? 82.4) * p;
        scheduleTone(ctx, bellOut, t + 0.05 + i * 0.01, {
          type: i < 2 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: freq * 0.97,
          attackSec: i < 2 ? 0.025 : 0.01,
          peak: 0.26 / (1 + i * 0.4),
          decaySec: Math.max(0.7, 2.9 - i * 0.3),
          detuneCents: i % 2 === 0 ? -5 : 7,
        });
      }

      // Thunder rumble under the swell.
      scheduleNoise(ctx, out, this.brownNoise, t + 0.12, {
        filterType: 'lowpass',
        freqStart: 150 * p,
        freqEnd: 55,
        q: 0.9,
        attackSec: 0.38,
        peak: 0.52,
        decaySec: 1.9,
        offsetSec: Math.random() * 1.2,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.35, {
        filterType: 'bandpass',
        freqStart: 1500 * p,
        freqEnd: 340,
        q: 0.85,
        attackSec: 0.05,
        peak: 0.16,
        decaySec: 0.55,
        offsetSec: Math.random() * 1.2,
      });
    });
  }

  /** Iconic Dark Souls funeral toll: dark bronze gong overtones + slow bow drone. */
  playPlayerDied(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.025);
      const out = createOutput(ctx, dry, reverb, 1, 0.92);

      // Deep dark bronze bell/gong with somber dissonant overtones.
      const bellPartials = [65.4, 98, 138.6, 185];
      const bellGains = [0.36, 0.27, 0.2, 0.13];
      const tolls = [0, 1.15];
      for (let tollIndex = 0; tollIndex < tolls.length; tollIndex += 1) {
        const when = t + (tolls[tollIndex] ?? 0);
        const level = tollIndex === 0 ? 1 : 0.44;
        for (let i = 0; i < bellPartials.length; i += 1) {
          const freq = (bellPartials[i] ?? 65.4) * p;
          scheduleTone(ctx, out, when + i * 0.006, {
            type: i < 2 ? 'triangle' : 'sine',
            freqStart: freq,
            freqEnd: freq * 0.965,
            attackSec: 0.02,
            peak: (bellGains[i] ?? 0.15) * level,
            decaySec: Math.max(1.4, 3.3 - i * 0.35),
            detuneCents: i % 2 === 0 ? -6 : 7,
          });
        }
      }

      // Initial low funeral boom.
      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: 60,
        freqEnd: 28,
        attackSec: 0.012,
        peak: 0.38,
        decaySec: 1.2,
      });

      // Slow dark bow drone fading over 3.6s in cathedral reverb.
      const droneFilter = ctx.createBiquadFilter();
      droneFilter.type = 'lowpass';
      droneFilter.frequency.setValueAtTime(180, t);
      droneFilter.frequency.linearRampToValueAtTime(310, t + 1.8);
      droneFilter.frequency.linearRampToValueAtTime(130, t + 3.6);
      droneFilter.Q.value = 1.1;
      const droneEnv = ctx.createGain();
      droneEnv.gain.setValueAtTime(0.0001, t);
      droneEnv.gain.exponentialRampToValueAtTime(0.17, t + 0.55);
      droneEnv.gain.setValueAtTime(0.17, t + 1.9);
      droneEnv.gain.exponentialRampToValueAtTime(0.0001, t + 3.6);
      droneFilter.connect(droneEnv);
      droneEnv.connect(out);

      const droneFreqs = [49, 65.4, 49.4];
      for (let i = 0; i < droneFreqs.length; i += 1) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = (droneFreqs[i] ?? 49) * p;
        osc.detune.value = i === 2 ? 8 : -5;
        const voiceGain = ctx.createGain();
        voiceGain.gain.value = i === 2 ? 0.16 : 0.24;
        osc.connect(voiceGain);
        voiceGain.connect(droneFilter);
        osc.start(t);
        osc.stop(t + 3.75);
      }
      scheduleTone(ctx, out, t, {
        type: 'triangle',
        freqStart: 32.7,
        attackSec: 0.35,
        peak: 0.22,
        decaySec: 3.1,
      });
    });
  }

  /** Solemn haunting cathedral organ/choir chord for VICTORY ACHIEVED. */
  playVictory(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.015);
      const out = createOutput(ctx, dry, reverb, 0.9, 0.9);

      const bus = ctx.createGain();
      bus.gain.setValueAtTime(0.0001, t);
      bus.gain.exponentialRampToValueAtTime(0.5, t + 0.95);
      bus.gain.setValueAtTime(0.5, t + 2.5);
      bus.gain.exponentialRampToValueAtTime(0.0001, t + 5.1);
      bus.connect(out);

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = 0.8;
      filter.frequency.setValueAtTime(460, t);
      filter.frequency.exponentialRampToValueAtTime(1750, t + 1.0);
      filter.frequency.exponentialRampToValueAtTime(820, t + 4.8);
      filter.connect(bus);

      // D minor: D2, A2, D3, F3, A3.
      const chord = [73.42 * p, 110 * p, 146.83 * p, 174.61 * p, 220 * p];
      for (let i = 0; i < chord.length; i += 1) {
        const freq = chord[i] ?? 110;
        for (let voice = 0; voice < 2; voice += 1) {
          const osc = ctx.createOscillator();
          osc.type = 'sawtooth';
          osc.frequency.setValueAtTime(freq, t);
          osc.frequency.linearRampToValueAtTime(freq * 0.998, t + 4.9);
          osc.detune.value = voice === 0 ? -7 : 7;
          const voiceGain = ctx.createGain();
          voiceGain.gain.value = 0.135 / (1 + i * 0.12);
          osc.connect(voiceGain);
          voiceGain.connect(filter);
          osc.start(t + i * 0.028);
          osc.stop(t + 5.15);
        }
        // Warm triangle reinforcement for organ flute stop.
        scheduleTone(ctx, filter, t + i * 0.028, {
          type: 'triangle',
          freqStart: freq,
          attackSec: 0.45,
          peak: 0.06 / (1 + i * 0.15),
          decaySec: 4.2,
        });
      }

      // Ethereal choir breath.
      scheduleNoise(ctx, filter, this.pinkNoise, t + 0.2, {
        filterType: 'bandpass',
        freqStart: 820,
        freqEnd: 1180,
        q: 1.3,
        attackSec: 0.85,
        peak: 0.055,
        decaySec: 3.4,
        offsetSec: Math.random() * 1.2,
      });

      // Soft high cathedral shimmer notes.
      const shimmer = [293.66, 349.23, 440, 587.33];
      for (let i = 0; i < shimmer.length; i += 1) {
        const freq = (shimmer[i] ?? 293.66) * p;
        scheduleTone(ctx, out, t + 0.55 + i * 0.13, {
          type: 'sine',
          freqStart: freq,
          attackSec: 0.12,
          peak: 0.055 / (1 + i * 0.18),
          decaySec: 2.1,
          detuneCents: i % 2 === 0 ? -4 : 5,
        });
      }
    });
  }

  /** Realistic dry splintering wood crate cracks and hollow wood thud. */
  playPropBreak(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.06);
      const out = createOutput(ctx, dry, reverb, 1, 0.28);

      // Hollow wood thud.
      scheduleTone(ctx, out, t, {
        type: 'triangle',
        freqStart: 148 * p,
        freqEnd: 68,
        attackSec: 0.003,
        peak: 0.3,
        decaySec: 0.16,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 1250 * p,
        freqEnd: 320,
        q: 0.9,
        attackSec: 0.003,
        peak: 0.3,
        decaySec: 0.21,
        offsetSec: 0.4,
      });

      // Four staggered woody bandpass snaps (380–1450 Hz).
      const snapTimes = [0, 0.045, 0.105, 0.185];
      const snapFreqs = [420, 980, 640, 1380];
      for (let i = 0; i < snapTimes.length; i += 1) {
        const when = t + (snapTimes[i] ?? 0);
        const freq = (snapFreqs[i] ?? 800) * p * jitterFactor(0.07);
        scheduleNoise(ctx, out, this.whiteNoise, when, {
          filterType: 'bandpass',
          freqStart: freq,
          freqEnd: freq * 0.55,
          q: 3.4,
          attackSec: 0.002,
          peak: 0.44 - i * 0.04,
          decaySec: 0.065,
          offsetSec: 0.15 + i * 0.19,
        });
      }

      // Fibrous splinter crackle.
      const creakTimes = [0.07, 0.145, 0.245];
      for (let i = 0; i < creakTimes.length; i += 1) {
        const when = t + (creakTimes[i] ?? 0);
        const freq = (520 + i * 210) * p;
        scheduleNoise(ctx, out, this.pinkNoise, when, {
          filterType: 'bandpass',
          freqStart: freq,
          freqEnd: freq * 0.62,
          q: 4.5,
          attackSec: 0.003,
          peak: 0.1,
          decaySec: 0.055,
          offsetSec: 0.5 + i * 0.23,
        });
      }
    });
  }

  /** Heavy executioner cleaver steel cut and deep bass air cleave for boss close-range slashes. */
  playBossFistSwing(isHeavy: boolean): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.05);
      const out = createOutput(ctx, dry, reverb, 0.78, 0.45);

      // Deep air mass displaced by the 2.1m iron cleaver.
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: (isHeavy ? 420 : 340) * p,
        freqEnd: 75 * p,
        q: 0.9,
        attackSec: 0.032,
        peak: isHeavy ? 0.34 : 0.24,
        decaySec: isHeavy ? 0.28 : 0.2,
        offsetSec: Math.random() * 1.6,
      });
      // Thick dark-steel blade cut (no high tinny ring).
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.02, {
        filterType: 'bandpass',
        freqStart: (isHeavy ? 780 : 920) * p,
        freqEnd: 210 * p,
        q: 1.5,
        attackSec: 0.018,
        peak: isHeavy ? 0.16 : 0.12,
        decaySec: isHeavy ? 0.22 : 0.16,
        offsetSec: Math.random() * 1.6,
      });
      scheduleTone(ctx, out, t + 0.01, {
        type: 'triangle',
        freqStart: (isHeavy ? 132 : 165) * p,
        freqEnd: 62 * p,
        attackSec: 0.012,
        peak: isHeavy ? 0.11 : 0.08,
        decaySec: isHeavy ? 0.22 : 0.16,
      });
    });
  }

  /** Brutal overhead executioner cleaver slamming into cobblestone. */
  playBossCleaverSlam(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.05);
      const out = createOutput(ctx, dry, reverb, 0.85, 0.72);

      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: 112 * p,
        freqEnd: 36,
        attackSec: 0.004,
        peak: 0.34,
        decaySec: 0.38,
      });
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 580 * p,
        freqEnd: 95,
        q: 0.8,
        attackSec: 0.005,
        peak: 0.36,
        decaySec: 0.42,
        offsetSec: Math.random() * 1.5,
      });
      // Brief heavy iron-on-stone scrape (low-mid modal pair).
      scheduleTone(ctx, out, t + 0.006, {
        type: 'triangle',
        freqStart: 420 * p,
        freqEnd: 365 * p,
        attackSec: 0.002,
        peak: 0.075,
        decaySec: 0.22,
      });
    });
  }

  /** Heavy plate-armored boss backstep leap and landing thud. */
  playBossBackstep(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.05);
      const out = createOutput(ctx, dry, reverb, 0.65, 0.38);

      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 280 * p,
        freqEnd: 95 * p,
        q: 0.8,
        attackSec: 0.02,
        peak: 0.2,
        decaySec: 0.24,
        offsetSec: Math.random() * 1.6,
      });
      scheduleTone(ctx, out, t + 0.34, {
        type: 'triangle',
        freqStart: 92 * p,
        freqEnd: 46,
        attackSec: 0.006,
        peak: 0.18,
        decaySec: 0.2,
      });
    });
  }

  /** Dark crimson-eclipse summoning drone when boss casts Phase 2 magic. */
  playBossMagicCast(kind: 'spears' | 'pillars'): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.04);
      const out = createOutput(ctx, dry, reverb, 0.48, 0.88);
      const baseFreq = kind === 'spears' ? 110 : 82.41;

      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: baseFreq * p,
        freqEnd: baseFreq * 1.06 * p,
        attackSec: 0.18,
        peak: 0.14,
        decaySec: 0.72,
      });
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'bandpass',
        freqStart: kind === 'spears' ? 320 * p : 190 * p,
        freqEnd: kind === 'spears' ? 680 * p : 380 * p,
        q: 1.5,
        attackSec: 0.16,
        peak: 0.13,
        decaySec: 0.56,
        offsetSec: Math.random() * 1.5,
      });
    });
  }

  /** Sharp low-mid whoosh as a crimson eclipse spear launches toward the player. */
  playBossSpearFire(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.06);
      const out = createOutput(ctx, dry, reverb, 0.55, 0.48);

      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 920 * p,
        freqEnd: 240 * p,
        q: 1.9,
        attackSec: 0.012,
        peak: 0.15,
        decaySec: 0.24,
        offsetSec: Math.random() * 1.5,
      });
      scheduleTone(ctx, out, t, {
        type: 'triangle',
        freqStart: 280 * p,
        freqEnd: 98 * p,
        attackSec: 0.008,
        peak: 0.09,
        decaySec: 0.18,
      });
    });
  }

  /** Deep volcanic ground fissure boom as a Phase 2 pillar erupts. */
  playBossPillarErupt(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const p = jitterFactor(0.06);
      const out = createOutput(ctx, dry, reverb, 0.72, 0.78);

      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: 118 * p,
        freqEnd: 38,
        attackSec: 0.008,
        peak: 0.28,
        decaySec: 0.42,
      });
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 640 * p,
        freqEnd: 110,
        q: 0.8,
        attackSec: 0.01,
        peak: 0.34,
        decaySec: 0.55,
        offsetSec: Math.random() * 1.5,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.02, {
        filterType: 'bandpass',
        freqStart: 880 * p,
        freqEnd: 220,
        q: 1.2,
        attackSec: 0.015,
        peak: 0.16,
        decaySec: 0.42,
        offsetSec: Math.random() * 1.5,
      });
    });
  }

  /** Massive dark-eclipse shockwave detonation for the Phase 2 transition blast. */
  playBossPhase2Blast(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const out = createOutput(ctx, dry, reverb, 0.85, 1.0);

      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: 98,
        freqEnd: 32,
        attackSec: 0.012,
        peak: 0.42,
        decaySec: 0.85,
      });
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 920,
        freqEnd: 95,
        q: 0.7,
        attackSec: 0.01,
        peak: 0.44,
        decaySec: 0.92,
        offsetSec: Math.random() * 1.4,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.025, {
        filterType: 'bandpass',
        freqStart: 760,
        freqEnd: 165,
        q: 1.1,
        attackSec: 0.02,
        peak: 0.22,
        decaySec: 0.72,
        offsetSec: Math.random() * 1.4,
      });
    });
  }

  /** Eerie hushed whisper and muted pale bell for the NPC summoner ritual. */
  playSummonRitual(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const out = createOutput(ctx, dry, reverb, 0.35, 0.95);
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 420,
        freqEnd: 880,
        q: 1.8,
        attackSec: 0.22,
        peak: 0.085,
        decaySec: 0.75,
        offsetSec: Math.random() * 1.5,
      });
      scheduleTone(ctx, out, t + 0.08, {
        type: 'sine',
        freqStart: 196,
        freqEnd: 194,
        attackSec: 0.08,
        peak: 0.075,
        decaySec: 1.35,
      });
      scheduleTone(ctx, out, t + 0.14, {
        type: 'sine',
        freqStart: 293.66,
        freqEnd: 291,
        attackSec: 0.12,
        peak: 0.045,
        decaySec: 1.2,
      });
    });
  }

  /** Cold spectral wind breath as the ghostly player clone materializes. */
  playPhantomAppear(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const out = createOutput(ctx, dry, reverb, 0.42, 1.0);
      scheduleNoise(ctx, out, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 260,
        freqEnd: 1250,
        q: 1.4,
        attackSec: 0.35,
        peak: 0.095,
        decaySec: 0.95,
        offsetSec: Math.random() * 1.5,
      });
      scheduleTone(ctx, out, t + 0.08, {
        type: 'sine',
        freqStart: 146.83,
        freqEnd: 144,
        attackSec: 0.24,
        peak: 0.06,
        decaySec: 1.45,
      });
    });
  }

  /** Heavy armored lunge and brutal throat-grab crunch during the execution cutscene. */
  playExecutionDashGrab(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const out = createOutput(ctx, dry, reverb, 0.82, 0.55);
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 420,
        freqEnd: 90,
        q: 0.8,
        attackSec: 0.01,
        peak: 0.34,
        decaySec: 0.28,
        offsetSec: Math.random() * 1.5,
      });
      scheduleTone(ctx, out, t, {
        type: 'triangle',
        freqStart: 132,
        freqEnd: 52,
        attackSec: 0.006,
        peak: 0.26,
        decaySec: 0.22,
      });
    });
  }

  /** Fatal executioner cleaver cut + deep funeral sub-boom. */
  playExecutionCleave(): void {
    this.withRunning((ctx, dry, reverb) => {
      const t = ctx.currentTime;
      const out = createOutput(ctx, dry, reverb, 0.9, 0.95);
      scheduleNoise(ctx, out, this.brownNoise, t, {
        filterType: 'lowpass',
        freqStart: 780,
        freqEnd: 82,
        q: 0.75,
        attackSec: 0.008,
        peak: 0.42,
        decaySec: 0.65,
        offsetSec: Math.random() * 1.4,
      });
      scheduleTone(ctx, out, t, {
        type: 'sine',
        freqStart: 110,
        freqEnd: 34,
        attackSec: 0.008,
        peak: 0.4,
        decaySec: 0.85,
      });
      scheduleNoise(ctx, out, this.pinkNoise, t + 0.015, {
        filterType: 'bandpass',
        freqStart: 860,
        freqEnd: 190,
        q: 1.4,
        attackSec: 0.01,
        peak: 0.2,
        decaySec: 0.36,
        offsetSec: Math.random() * 1.4,
      });
    });
  }

  /** Stops ambient layers and closes the AudioContext safely. */
  dispose(): void {
    this.stopLeatherTension();
    this.stopAmbient();
    this.disposed = true;
    const ctx = this.ctx;
    this.ctx = null;
    this.masterGain = null;
    this.dryBus = null;
    this.reverbSend = null;
    this.whiteNoise = null;
    this.pinkNoise = null;
    this.brownNoise = null;
    this.leatherTension = null;
    this.ambient = null;
    if (ctx) {
      try {
        const closePromise = ctx.close();
        if (closePromise && typeof closePromise.catch === 'function') {
          closePromise.catch(() => {
            // Already closed.
          });
        }
      } catch {
        // no-op
      }
    }
  }

  private effectiveVolume(): number {
    return this.muted ? 0 : this.masterVolume;
  }

  private applyMasterGain(): void {
    try {
      if (!this.masterGain || !this.ctx || this.ctx.state === 'closed') return;
      const now = this.ctx.currentTime;
      const gain = this.masterGain.gain;
      gain.cancelScheduledValues(now);
      gain.setTargetAtTime(this.effectiveVolume(), now, 0.015);
    } catch {
      // no-op
    }
  }

  /** Builds the master stone-cathedral bus once per AudioContext. */
  private buildGraph(ctx: AudioContext): void {
    const master = ctx.createGain();
    master.gain.value = this.effectiveVolume();
    master.connect(ctx.destination);

    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -14;
    compressor.knee.value = 12;
    compressor.ratio.value = 4;
    compressor.attack.value = 0.004;
    compressor.release.value = 0.16;
    compressor.connect(master);

    const saturator = ctx.createWaveShaper();
    saturator.curve = buildSaturationCurve();
    saturator.oversample = '2x';
    saturator.connect(compressor);

    const dryBus = ctx.createGain();
    dryBus.gain.value = 1;
    dryBus.connect(saturator);

    // Procedural 2.3s stereo dark stone cathedral impulse response.
    const convolver = ctx.createConvolver();
    convolver.normalize = true;
    convolver.buffer = this.createCathedralImpulse(ctx, 2.3);

    const reverbLowpass = ctx.createBiquadFilter();
    reverbLowpass.type = 'lowpass';
    reverbLowpass.frequency.value = 2800;
    reverbLowpass.Q.value = 0.5;

    const reverbGain = ctx.createGain();
    reverbGain.gain.value = 0.42;

    const reverbSend = ctx.createGain();
    reverbSend.gain.value = 1;

    reverbSend.connect(convolver);
    convolver.connect(reverbLowpass);
    reverbLowpass.connect(reverbGain);
    reverbGain.connect(compressor);

    this.masterGain = master;
    this.dryBus = dryBus;
    this.reverbSend = reverbSend;
  }

  /** Builds the seeded stereo stone-cathedral impulse response. */
  private createCathedralImpulse(ctx: AudioContext, seconds: number): AudioBuffer {
    const sampleRate = Math.max(8000, Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : 44100);
    const length = Math.max(1, Math.floor(sampleRate * seconds));
    const buffer = ctx.createBuffer(2, length, sampleRate);
    const rng = createPrng(0x51c0ffee);

    for (let channel = 0; channel < 2; channel += 1) {
      const data = buffer.getChannelData(channel);

      // Dense early stone reflections between 10 and 65 ms.
      const earlyCount = 36;
      for (let i = 0; i < earlyCount; i += 1) {
        const delay = 0.01 + rng() * 0.055;
        const idx = Math.floor(delay * sampleRate);
        if (idx < length) {
          const falloff = 1 - (delay - 0.01) / 0.07;
          const amp = (0.3 + rng() * 0.55) * (0.35 + 0.65 * falloff);
          const sign = rng() < 0.5 ? -1 : 1;
          const panBias = channel === 0 ? 0.85 + rng() * 0.3 : 0.85 + rng() * 0.3;
          data[idx] = Math.max(-1, Math.min(1, data[idx] + sign * amp * panBias));
        }
      }

      // Exponentially decaying low-pass damped dark hall tail.
      let lp1 = 0;
      let lp2 = 0;
      const damp1 = 0.16 + channel * 0.012;
      const damp2 = 0.2 - channel * 0.012;
      for (let i = 0; i < length; i += 1) {
        const t = i / sampleRate;
        const noise = rng() * 2 - 1;
        lp1 += damp1 * (noise - lp1);
        lp2 += damp2 * (lp1 - lp2);
        const build = 1 - Math.exp(-t * 26);
        const decay = Math.exp(-t * 2.05);
        const fadeOut = Math.max(0, 1 - t / seconds);
        data[i] = Math.max(-1, Math.min(1, data[i] + lp2 * build * decay * fadeOut * 1.35));
      }
    }
    return buffer;
  }

  private withRunning(fn: (ctx: AudioContext, dry: GainNode, reverb: GainNode) => void): void {
    try {
      const ctx = this.ctx;
      const dry = this.dryBus;
      const reverb = this.reverbSend;
      if (!ctx || !dry || !reverb || !this.masterGain || this.disposed || this.muted) return;
      if (ctx.state !== 'running') return;
      fn(ctx, dry, reverb);
    } catch {
      // Audio must never break gameplay.
    }
  }

  /** Generates deterministic white, pink and brown noise buffers once on unlock(). */
  private ensureNoiseBuffers(ctx: AudioContext): void {
    if (this.whiteNoise && this.pinkNoise && this.brownNoise) return;
    const sampleRate = Math.max(8000, Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : 44100);
    const length = Math.floor(sampleRate * 3);
    const whiteBuffer = ctx.createBuffer(1, length, sampleRate);
    const pinkBuffer = ctx.createBuffer(1, length, sampleRate);
    const brownBuffer = ctx.createBuffer(1, length, sampleRate);
    const whiteData = whiteBuffer.getChannelData(0);
    const pinkData = pinkBuffer.getChannelData(0);
    const brownData = brownBuffer.getChannelData(0);
    const rng = createPrng(0x0d15ea5e);

    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;
    let brownState = 0;

    for (let i = 0; i < length; i += 1) {
      const rand = rng() * 2 - 1;
      whiteData[i] = rand;

      // Paul Kellet's refined pink noise filter.
      b0 = 0.99886 * b0 + rand * 0.0555179;
      b1 = 0.99332 * b1 + rand * 0.0750759;
      b2 = 0.969 * b2 + rand * 0.153852;
      b3 = 0.8665 * b3 + rand * 0.3104856;
      b4 = 0.55 * b4 + rand * 0.5329522;
      b5 = -0.7616 * b5 - rand * 0.016898;
      const pinkSample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + rand * 0.5362) * 0.11;
      b6 = rand * 0.115926;
      pinkData[i] = Math.max(-1, Math.min(1, pinkSample));

      // Leaky-integrator brown noise.
      brownState = (brownState + 0.02 * rand) / 1.02;
      brownData[i] = Math.max(-1, Math.min(1, brownState * 3.5));
    }

    this.whiteNoise = whiteBuffer;
    this.pinkNoise = pinkBuffer;
    this.brownNoise = brownBuffer;
  }

  private createNoise(ctx: AudioContext, kind: NoiseKind): AudioBufferSourceNode | null {
    const buffer =
      kind === 'white'
        ? this.whiteNoise
        : kind === 'pink'
          ? this.pinkNoise
          : this.brownNoise;
    if (!buffer) return null;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    return source;
  }

  /** Grounded Dark Souls liquid-fire Estus swell (warm low fifth + hearth whoosh + faint ember crackles). */
  private scheduleEstusShimmer(
    ctx: AudioContext,
    dry: GainNode,
    reverb: GainNode,
    when: number,
    peak: number,
  ): void {
    const out = createOutput(ctx, dry, reverb, 0.38, 1.05);
    const lowpass = ctx.createBiquadFilter();
    lowpass.type = 'lowpass';
    lowpass.frequency.setValueAtTime(920, when);
    lowpass.frequency.exponentialRampToValueAtTime(420, when + 1.85);
    lowpass.Q.value = 0.6;
    lowpass.connect(out);

    // Layer A: Deep, subdued warm hearth open fifth (D2, A2, D3, faint A3) — no bright bells.
    const chordNotes = [73.42, 110.0, 146.83, 220.0];
    const chordWeights = [0.75, 0.52, 0.46, 0.2];
    const chordDelays = [0, 0.04, 0.08, 0.14];
    for (let i = 0; i < chordNotes.length; i += 1) {
      const freq = (chordNotes[i] ?? 110.0) * jitterFactor(0.005);
      const amp = peak * (chordWeights[i] ?? 0.3);
      const noteAt = when + (chordDelays[i] ?? i * 0.04);
      scheduleTone(ctx, lowpass, noteAt, {
        type: 'sine',
        freqStart: freq,
        freqEnd: freq * 0.996,
        attackSec: 0.18 + i * 0.03,
        peak: amp,
        decaySec: 1.55 + (chordNotes.length - i) * 0.15,
        detuneCents: i % 2 === 0 ? -3.5 : 4.0,
      });
      scheduleTone(ctx, lowpass, noteAt + 0.008, {
        type: 'sine',
        freqStart: freq,
        freqEnd: freq * 0.996,
        attackSec: 0.22 + i * 0.03,
        peak: amp * 0.42,
        decaySec: 1.65 + (chordNotes.length - i) * 0.15,
        detuneCents: i % 2 === 0 ? 4.5 : -3.5,
      });
    }

    // Layer B: Soft warm liquid-fire hearth wash (brown noise lowpass).
    scheduleNoise(ctx, lowpass, this.brownNoise, when, {
      filterType: 'lowpass',
      freqStart: 360,
      freqEnd: 115,
      q: 0.65,
      attackSec: 0.16,
      peak: peak * 0.95,
      decaySec: 0.95,
      offsetSec: Math.random() * 1.5,
    });
    scheduleNoise(ctx, lowpass, this.pinkNoise, when + 0.04, {
      filterType: 'bandpass',
      freqStart: 320,
      freqEnd: 190,
      q: 1.1,
      attackSec: 0.18,
      peak: peak * 0.34,
      decaySec: 0.85,
      offsetSec: Math.random() * 1.5,
    });

    // Layer C: Faint muffled ember crackles (organic filtered noise bursts, zero sine pings).
    const crackleDelays = [0.06, 0.21, 0.37, 0.56];
    for (let i = 0; i < crackleDelays.length; i += 1) {
      const whenCrackle = when + (crackleDelays[i] ?? 0.1) + Math.random() * 0.04;
      scheduleNoise(ctx, lowpass, this.pinkNoise, whenCrackle, {
        filterType: 'bandpass',
        freqStart: 620 + i * 95 * jitterFactor(0.15),
        freqEnd: 380,
        q: 2.2,
        attackSec: 0.002,
        peak: peak * (0.22 - i * 0.025),
        decaySec: 0.028,
        offsetSec: Math.random() * 2.0,
      });
    }
  }

  /** Gothic wind-through-stone-arches ambient bed with Phase 2 minor-second tension. */
  private buildAmbient(): void {
    const ctx = this.ctx;
    const dry = this.dryBus;
    const reverb = this.reverbSend;
    if (!ctx || !dry || !reverb || this.disposed || ctx.state === 'closed') return;
    const now = ctx.currentTime;

    const out = createOutput(ctx, dry, reverb, 1, 0.6);
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(this.phase2Intensity ? 0.15 : 0.12, now + 2.2);
    gain.connect(out);

    const sources: AudioScheduledSourceNode[] = [];

    // Wind bed A: slowly breathing bandpass pink noise (arch draft).
    const filter = ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = this.phase2Intensity ? 215 : 295;
    filter.Q.value = 1.2;
    const noiseA = this.createNoise(ctx, 'pink');
    if (noiseA) {
      const windGainA = ctx.createGain();
      windGainA.gain.value = 0.22;
      noiseA.connect(filter);
      filter.connect(windGainA);
      windGainA.connect(gain);
      noiseA.start(now, 0.1);
      sources.push(noiseA);

      const lfoA = ctx.createOscillator();
      lfoA.type = 'sine';
      lfoA.frequency.value = 0.061;
      const lfoAGain = ctx.createGain();
      lfoAGain.gain.value = 145;
      lfoA.connect(lfoAGain);
      lfoAGain.connect(filter.frequency);
      lfoA.start(now);
      sources.push(lfoA);

      const lfoAmp = ctx.createOscillator();
      lfoAmp.type = 'sine';
      lfoAmp.frequency.value = 0.037;
      const lfoAmpGain = ctx.createGain();
      lfoAmpGain.gain.value = 0.085;
      lfoAmp.connect(lfoAmpGain);
      lfoAmpGain.connect(windGainA.gain);
      lfoAmp.start(now);
      sources.push(lfoAmp);
    }

    // Wind bed B: higher narrow stone-whistle draft.
    const noiseB = this.createNoise(ctx, 'pink');
    if (noiseB) {
      const filterB = ctx.createBiquadFilter();
      filterB.type = 'bandpass';
      filterB.frequency.value = 680;
      filterB.Q.value = 2.5;
      const windGainB = ctx.createGain();
      windGainB.gain.value = 0.052;
      noiseB.connect(filterB);
      filterB.connect(windGainB);
      windGainB.connect(gain);
      noiseB.start(now, 1.4);
      sources.push(noiseB);

      const lfoB = ctx.createOscillator();
      lfoB.type = 'sine';
      lfoB.frequency.value = 0.113;
      const lfoBGain = ctx.createGain();
      lfoBGain.gain.value = 230;
      lfoB.connect(lfoBGain);
      lfoBGain.connect(filterB.frequency);
      lfoB.start(now);
      sources.push(lfoB);

      const lfoBAmp = ctx.createOscillator();
      lfoBAmp.type = 'sine';
      lfoBAmp.frequency.value = 0.083;
      const lfoBAmpGain = ctx.createGain();
      lfoBAmpGain.gain.value = 0.024;
      lfoBAmp.connect(lfoBAmpGain);
      lfoBAmpGain.connect(windGainB.gain);
      lfoBAmp.start(now);
      sources.push(lfoBAmp);
    }

    // Faint 46 Hz cathedral sub-drone.
    const subDrone = ctx.createOscillator();
    subDrone.type = 'sine';
    subDrone.frequency.value = 46;
    const subDroneGain = ctx.createGain();
    subDroneGain.gain.value = 0.2;
    subDrone.connect(subDroneGain);
    subDroneGain.connect(gain);
    subDrone.start(now);
    sources.push(subDrone);

    const subDroneBeat = ctx.createOscillator();
    subDroneBeat.type = 'sine';
    subDroneBeat.frequency.value = 46.45;
    const subDroneBeatGain = ctx.createGain();
    subDroneBeatGain.gain.value = 0.1;
    subDroneBeat.connect(subDroneBeatGain);
    subDroneBeatGain.connect(gain);
    subDroneBeat.start(now);
    sources.push(subDroneBeat);

    const subTriangle = ctx.createOscillator();
    subTriangle.type = 'triangle';
    subTriangle.frequency.value = 92.3;
    const subTriangleFilter = ctx.createBiquadFilter();
    subTriangleFilter.type = 'lowpass';
    subTriangleFilter.frequency.value = 120;
    const subTriangleGain = ctx.createGain();
    subTriangleGain.gain.value = 0.035;
    subTriangle.connect(subTriangleFilter);
    subTriangleFilter.connect(subTriangleGain);
    subTriangleGain.connect(gain);
    subTriangle.start(now);
    sources.push(subTriangle);

    // Phase 2 brooding dark minor-second cello/organ tension bed (D2 + Eb2).
    const phase2Gain = ctx.createGain();
    phase2Gain.gain.value = this.phase2Intensity ? 1 : 0.0001;
    phase2Gain.connect(gain);

    const phaseFilter = ctx.createBiquadFilter();
    phaseFilter.type = 'lowpass';
    phaseFilter.frequency.value = 230;
    phaseFilter.Q.value = 1;
    const phaseSwell = ctx.createGain();
    phaseSwell.gain.value = 0.55;
    phaseFilter.connect(phaseSwell);
    phaseSwell.connect(phase2Gain);

    const swellLfo = ctx.createOscillator();
    swellLfo.type = 'sine';
    swellLfo.frequency.value = 0.19;
    const swellLfoGain = ctx.createGain();
    swellLfoGain.gain.value = 0.2;
    swellLfo.connect(swellLfoGain);
    swellLfoGain.connect(phaseSwell.gain);
    swellLfo.start(now);
    sources.push(swellLfo);

    const phaseNotes = [73.42, 77.78, 110, 146.83];
    for (let i = 0; i < phaseNotes.length; i += 1) {
      const freq = phaseNotes[i] ?? 73.42;
      for (let voice = 0; voice < 2; voice += 1) {
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = freq;
        osc.detune.value = voice === 0 ? -6 : 7;
        const oscGain = ctx.createGain();
        oscGain.gain.value = i === 0 ? 0.26 : i === 1 ? 0.22 : i === 2 ? 0.12 : 0.07;
        osc.connect(oscGain);
        oscGain.connect(phaseFilter);
        osc.start(now);
        sources.push(osc);
      }
    }

    const phaseDrone = ctx.createOscillator();
    phaseDrone.type = 'triangle';
    phaseDrone.frequency.value = 36.71;
    const phaseDroneGain = ctx.createGain();
    phaseDroneGain.gain.value = 0.16;
    phaseDrone.connect(phaseDroneGain);
    phaseDroneGain.connect(phaseFilter);
    phaseDrone.start(now);
    sources.push(phaseDrone);

    const voice: AmbientVoice = { out, gain, filter, phase2Gain, sources };
    this.ambient = voice;
    const firstSource = sources[0];
    if (firstSource) {
      firstSource.addEventListener('ended', () => {
        if (this.ambient === voice) {
          this.ambient = null;
        }
        try {
          gain.disconnect();
          out.disconnect();
        } catch {
          // no-op
        }
      });
    }
  }
}
