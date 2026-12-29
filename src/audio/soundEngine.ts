/**
 * 100% procedural Web Audio synthesis engine for the game.
 *
 * Design constraints:
 * - No external audio files or URLs. Every cue is synthesized from oscillators
 *   and two cached procedural noise buffers (white + pink) generated once on
 *   unlock().
 * - Lazy AudioContext creation on first user gesture via unlock().
 * - Every public method is fail-safe: absence of AudioContext (Node / old
 *   browsers), suspended context, closed context, or any Web Audio exception
 *   results in a silent no-op and never throws into gameplay.
 */

interface AudioContextGlobals {
  AudioContext?: typeof AudioContext;
  webkitAudioContext?: typeof AudioContext;
}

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

interface LeatherTensionVoice {
  readonly gain: GainNode;
  readonly sources: readonly AudioScheduledSourceNode[];
  stopped: boolean;
}

interface AmbientVoice {
  readonly gain: GainNode;
  readonly filter: BiquadFilterNode;
  readonly harmonicOsc: OscillatorNode;
  readonly harmonicGain: GainNode;
  readonly sources: readonly AudioScheduledSourceNode[];
}

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private muted = false;
  private masterVolume = 0.85;
  private disposed = false;

  private whiteNoise: AudioBuffer | null = null;
  private pinkNoise: AudioBuffer | null = null;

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
        const master = ctx.createGain();
        master.gain.value = this.effectiveVolume();
        master.connect(ctx.destination);
        this.masterGain = master;
        this.ensureNoiseBuffers(ctx);
      }

      const ctx = this.ctx;
      if (!ctx) return;
      if (!this.whiteNoise || !this.pinkNoise) {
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
      if (!this.ctx || !this.masterGain) return;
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

  /** Deepens the ambient drone harmonic while Boss Phase 2 is active. */
  setPhase2Intensity(active: boolean): void {
    this.phase2Intensity = Boolean(active);
    try {
      const voice = this.ambient;
      const ctx = this.ctx;
      if (!voice || !ctx || this.disposed || ctx.state === 'closed') return;
      const now = ctx.currentTime;
      voice.harmonicGain.gain.cancelScheduledValues(now);
      voice.harmonicGain.gain.setTargetAtTime(
        this.phase2Intensity ? 0.18 : 0.0001,
        now,
        0.45,
      );
      voice.filter.frequency.cancelScheduledValues(now);
      voice.filter.frequency.setTargetAtTime(
        this.phase2Intensity ? 250 : 420,
        now,
        0.8,
      );
      voice.gain.gain.cancelScheduledValues(now);
      voice.gain.gain.setTargetAtTime(
        this.phase2Intensity ? 0.14 : 0.11,
        now,
        0.8,
      );
    } catch {
      // no-op
    }
  }

  /** Rising strained leather creak/tension sweep during RANDOM_HOLD. */
  playLeatherTension(holdSec: number): void {
    this.stopLeatherTension();
    this.withRunning((ctx, master) => {
      const duration = clampHoldSec(holdSec);
      const t = ctx.currentTime;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, t);
      gain.gain.exponentialRampToValueAtTime(0.85, t + duration);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + duration + 0.14);
      gain.connect(master);

      const sources: AudioScheduledSourceNode[] = [];

      const noise = this.createNoise(ctx, true);
      if (noise) {
        const band = ctx.createBiquadFilter();
        band.type = 'bandpass';
        band.Q.value = 4.5;
        band.frequency.setValueAtTime(180, t);
        band.frequency.exponentialRampToValueAtTime(560, t + duration);
        const noiseGain = ctx.createGain();
        noiseGain.gain.value = 0.24;
        noise.connect(band);
        band.connect(noiseGain);
        noiseGain.connect(gain);
        noise.start(t);
        noise.stop(t + duration + 0.22);
        sources.push(noise);
      }

      const creak = ctx.createOscillator();
      creak.type = 'sawtooth';
      creak.frequency.setValueAtTime(44, t);
      creak.frequency.exponentialRampToValueAtTime(104, t + duration);
      const creakFilter = ctx.createBiquadFilter();
      creakFilter.type = 'lowpass';
      creakFilter.Q.value = 2.2;
      creakFilter.frequency.setValueAtTime(260, t);
      creakFilter.frequency.exponentialRampToValueAtTime(640, t + duration);
      const creakGain = ctx.createGain();
      creakGain.gain.value = 0.16;
      creak.connect(creakFilter);
      creakFilter.connect(creakGain);
      creakGain.connect(gain);
      creak.start(t);
      creak.stop(t + duration + 0.22);
      sources.push(creak);

      const vibrato = ctx.createOscillator();
      vibrato.type = 'sine';
      vibrato.frequency.setValueAtTime(6.5, t);
      const vibratoGain = ctx.createGain();
      vibratoGain.gain.value = 4.5;
      vibrato.connect(vibratoGain);
      vibratoGain.connect(creak.frequency);
      vibrato.start(t);
      vibrato.stop(t + duration + 0.22);
      sources.push(vibrato);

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

  /** Sharp high-pitched whistle/spark warning during SNAP_TELL. */
  playBeltSnapTell(): void {
    this.stopLeatherTension();
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const whistle = scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 1500,
        freqEnd: 3550,
        attackSec: 0.004,
        peak: 0.22,
        decaySec: 0.22,
      });
      whistle.frequency.exponentialRampToValueAtTime(2400, t + 0.24);

      const spark = scheduleTone(ctx, master, t, {
        type: 'triangle',
        freqStart: 3100,
        freqEnd: 4200,
        attackSec: 0.002,
        peak: 0.07,
        decaySec: 0.1,
      });
      spark.detune.value = 14;

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'highpass',
        freqStart: 3900,
        q: 0.8,
        attackSec: 0.002,
        peak: 0.15,
        decaySec: 0.12,
        offsetSec: 0.1,
      });
    });
  }

  /** Loud whip crack transient plus deep sub-bass slam. */
  playBeltStrike(isReverse: boolean): void {
    this.stopLeatherTension();
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const pitch = isReverse ? 1.08 : 1;

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'highpass',
        freqStart: 1400 * pitch,
        freqEnd: 5200 * pitch,
        q: 1.1,
        attackSec: 0.003,
        peak: 0.82,
        decaySec: 0.14,
        offsetSec: 0.25,
      });

      scheduleTone(ctx, master, t, {
        type: 'sawtooth',
        freqStart: 1900 * pitch,
        freqEnd: 170,
        attackSec: 0.002,
        peak: 0.18,
        decaySec: 0.12,
      });

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 96 * pitch,
        freqEnd: 30,
        attackSec: 0.006,
        peak: 0.9,
        decaySec: 0.62,
      });

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 340,
        freqEnd: 85,
        q: 0.9,
        attackSec: 0.005,
        peak: 0.52,
        decaySec: 0.5,
        offsetSec: 0.4,
      });

      if (isReverse) {
        scheduleTone(ctx, master, t + 0.045, {
          type: 'triangle',
          freqStart: 260 * pitch,
          freqEnd: 70,
          attackSec: 0.003,
          peak: 0.28,
          decaySec: 0.22,
        });
      }
    });
  }

  /** Sharp metallic crimson warning sting when HEAL_PUNISH triggers. */
  playHealPunishAlert(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const bus = ctx.createGain();
      bus.gain.value = 0.75;
      bus.connect(master);

      const partials: ReadonlyArray<{ freq: number; type: OscillatorType; peak: number }> = [
        { freq: 740, type: 'sawtooth', peak: 0.14 },
        { freq: 932, type: 'sawtooth', peak: 0.11 },
        { freq: 1318, type: 'triangle', peak: 0.1 },
        { freq: 1760, type: 'sine', peak: 0.07 },
      ];
      for (const partial of partials) {
        const osc = scheduleTone(ctx, bus, t, {
          type: partial.type,
          freqStart: partial.freq,
          freqEnd: partial.freq * 0.89,
          attackSec: 0.004,
          peak: partial.peak,
          decaySec: 0.5,
        });
        osc.detune.value = -7;
      }

      scheduleNoise(ctx, bus, this.whiteNoise, t, {
        filterType: 'highpass',
        freqStart: 2800,
        freqEnd: 5200,
        q: 1.4,
        attackSec: 0.002,
        peak: 0.14,
        decaySec: 0.11,
        offsetSec: 0.35,
      });

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 92,
        freqEnd: 58,
        attackSec: 0.005,
        peak: 0.22,
        decaySec: 0.36,
      });
    });
  }

  /** Crisp metallic air cut for sword swings. */
  playSwordWhoosh(heavy: boolean): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const dur = heavy ? 0.34 : 0.22;
      const startFreq = heavy ? 620 : 900;
      const peakFreq = heavy ? 2400 : 3200;

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'bandpass',
        freqStart: startFreq,
        freqEnd: peakFreq,
        q: 1.7,
        attackSec: dur * 0.35,
        peak: heavy ? 0.27 : 0.17,
        decaySec: dur * 0.65,
        offsetSec: heavy ? 0.12 : 0.3,
      });

      const ring = scheduleTone(ctx, master, t, {
        type: 'triangle',
        freqStart: heavy ? 1750 : 2350,
        freqEnd: heavy ? 1050 : 1450,
        attackSec: dur * 0.3,
        peak: heavy ? 0.055 : 0.035,
        decaySec: dur * 0.7,
      });
      ring.detune.value = heavy ? -10 : 12;
    });
  }

  /** Heavy low whoosh plus deep thud for war hammer swings. */
  playHammerSwing(heavy: boolean): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const dur = heavy ? 0.5 : 0.36;
      const scale = heavy ? 1 : 0.88;

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 170 * scale,
        freqEnd: 540 * scale,
        q: 1.1,
        attackSec: dur * 0.4,
        peak: heavy ? 0.4 : 0.3,
        decaySec: dur * 0.6,
        offsetSec: 0.55,
      });

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'bandpass',
        freqStart: 720 * scale,
        freqEnd: 380 * scale,
        q: 1.4,
        attackSec: dur * 0.25,
        peak: heavy ? 0.09 : 0.06,
        decaySec: dur * 0.6,
        offsetSec: 0.18,
      });

      scheduleTone(ctx, master, t + 0.08, {
        type: 'sine',
        freqStart: 78 * scale,
        freqEnd: 34,
        attackSec: 0.01,
        peak: heavy ? 0.42 : 0.3,
        decaySec: heavy ? 0.34 : 0.26,
      });
    });
  }

  /** Meaty flesh/armor impact crunch. */
  playHitImpact(heavy: boolean): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: heavy ? 92 : 112,
        freqEnd: heavy ? 34 : 46,
        attackSec: 0.003,
        peak: heavy ? 0.68 : 0.46,
        decaySec: heavy ? 0.32 : 0.2,
      });

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: heavy ? 1250 : 1550,
        freqEnd: 260,
        q: 0.9,
        attackSec: 0.003,
        peak: heavy ? 0.55 : 0.36,
        decaySec: heavy ? 0.25 : 0.16,
        offsetSec: 0.6,
      });

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'bandpass',
        freqStart: heavy ? 780 : 1050,
        freqEnd: heavy ? 420 : 620,
        q: 1.3,
        attackSec: 0.002,
        peak: heavy ? 0.24 : 0.15,
        decaySec: heavy ? 0.12 : 0.08,
        offsetSec: 0.7,
      });

      if (heavy) {
        scheduleTone(ctx, master, t + 0.012, {
          type: 'triangle',
          freqStart: 180,
          freqEnd: 88,
          attackSec: 0.004,
          peak: 0.16,
          decaySec: 0.18,
        });
      }
    });
  }

  /** Resonant metallic shield ring, plus shatter crunch when broken. */
  playShieldClang(broken: boolean): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const bus = ctx.createGain();
      bus.gain.value = broken ? 0.68 : 0.82;
      bus.connect(master);

      const partials = broken ? [310, 525, 790, 1190, 1610] : [382, 612, 934, 1420];
      for (let i = 0; i < partials.length; i += 1) {
        const freq = partials[i] ?? 500;
        const osc = scheduleTone(ctx, bus, t + i * 0.003, {
          type: i % 2 === 0 ? 'triangle' : 'sine',
          freqStart: freq,
          freqEnd: broken ? freq * 0.86 : freq * 0.995,
          attackSec: 0.002,
          peak: (broken ? 0.24 : 0.28) / (i + 1),
          decaySec: (broken ? 0.38 : 0.8) / (1 + i * 0.12),
        });
        osc.detune.value = i % 2 === 0 ? -6 : 9;
      }

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'highpass',
        freqStart: 1900,
        q: 1,
        attackSec: 0.002,
        peak: broken ? 0.24 : 0.2,
        decaySec: 0.08,
        offsetSec: 0.2,
      });

      if (broken) {
        const shatterTimes = [0.025, 0.09, 0.16, 0.24];
        const shatterFreqs = [1450, 2350, 1150, 2800];
        for (let i = 0; i < shatterTimes.length; i += 1) {
          const offset = shatterTimes[i] ?? 0;
          const freq = shatterFreqs[i] ?? 1600;
          scheduleNoise(ctx, master, this.whiteNoise, t + offset, {
            filterType: 'bandpass',
            freqStart: freq,
            freqEnd: freq * 0.55,
            q: 2.8,
            attackSec: 0.003,
            peak: 0.17,
            decaySec: 0.075,
            offsetSec: 0.42 + i * 0.11,
          });
        }
        scheduleTone(ctx, master, t + 0.03, {
          type: 'sine',
          freqStart: 125,
          freqEnd: 44,
          attackSec: 0.006,
          peak: 0.42,
          decaySec: 0.3,
        });
        scheduleTone(ctx, master, t + 0.04, {
          type: 'sawtooth',
          freqStart: 920,
          freqEnd: 260,
          attackSec: 0.004,
          peak: 0.12,
          decaySec: 0.28,
        });
      }
    });
  }

  /** Soft liquid sip and warm shimmer for Estus flask use. */
  playEstusGulp(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      for (let i = 0; i < 2; i += 1) {
        const when = t + i * 0.17;
        const pitch = 1 - i * 0.16;
        scheduleTone(ctx, master, when, {
          type: 'sine',
          freqStart: 265 * pitch,
          freqEnd: 138 * pitch,
          attackSec: 0.02,
          peak: 0.17 - i * 0.02,
          decaySec: 0.11,
        });
        scheduleNoise(ctx, master, this.pinkNoise, when, {
          filterType: 'bandpass',
          freqStart: 620 * pitch,
          freqEnd: 300 * pitch,
          q: 2.2,
          attackSec: 0.015,
          peak: 0.055,
          decaySec: 0.1,
          offsetSec: 0.2 + i * 0.3,
        });
      }

      this.scheduleWarmShimmer(ctx, master, t + 0.28, 0.055);
    });
  }

  /** Warm heal completion chime (HEAL_APPLIED hook). */
  playHealChime(): void {
    this.withRunning((ctx, master) => {
      this.scheduleWarmShimmer(ctx, master, ctx.currentTime, 0.1);
    });
  }

  /** Cloth/armor rustle plus soft landing thump for dodge roll. */
  playRoll(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'bandpass',
        freqStart: 380,
        freqEnd: 950,
        q: 1.1,
        attackSec: 0.08,
        peak: 0.13,
        decaySec: 0.2,
        offsetSec: 0.3,
      });

      scheduleNoise(ctx, master, this.whiteNoise, t + 0.04, {
        filterType: 'highpass',
        freqStart: 2100,
        q: 0.8,
        attackSec: 0.06,
        peak: 0.045,
        decaySec: 0.16,
        offsetSec: 0.65,
      });

      scheduleTone(ctx, master, t + 0.26, {
        type: 'sine',
        freqStart: 88,
        freqEnd: 42,
        attackSec: 0.004,
        peak: 0.18,
        decaySec: 0.14,
      });
      scheduleNoise(ctx, master, this.pinkNoise, t + 0.26, {
        filterType: 'lowpass',
        freqStart: 420,
        freqEnd: 160,
        q: 0.8,
        attackSec: 0.004,
        peak: 0.1,
        decaySec: 0.12,
        offsetSec: 0.5,
      });
    });
  }

  /** Subtle muted stone footstep with pitch jitter. */
  playFootstep(sprinting: boolean): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const jitter = 0.85 + Math.random() * 0.3;
      const jitter2 = 0.9 + Math.random() * 0.2;

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'bandpass',
        freqStart: (sprinting ? 1320 : 1020) * jitter,
        freqEnd: (sprinting ? 760 : 640) * jitter,
        q: 0.9,
        attackSec: 0.003,
        peak: sprinting ? 0.09 : 0.055,
        decaySec: 0.055,
        offsetSec: Math.random() * 1.2,
      });

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: (sprinting ? 118 : 100) * jitter2,
        freqEnd: 52,
        attackSec: 0.002,
        peak: sprinting ? 0.06 : 0.04,
        decaySec: 0.045,
      });
    });
  }

  /** Warm hearth flame swell plus Souls chime on bonfire rest. */
  playBonfireRest(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 340,
        freqEnd: 760,
        q: 0.9,
        attackSec: 0.5,
        peak: 0.19,
        decaySec: 1.2,
        offsetSec: 0.15,
      });

      scheduleNoise(ctx, master, this.whiteNoise, t, {
        filterType: 'lowpass',
        freqStart: 620,
        freqEnd: 280,
        q: 0.7,
        attackSec: 0.3,
        peak: 0.08,
        decaySec: 1.3,
        offsetSec: 0.9,
      });

      const crackleTimes = [0.24, 0.45, 0.71, 0.94, 1.22];
      for (let i = 0; i < crackleTimes.length; i += 1) {
        const when = t + (crackleTimes[i] ?? 0);
        scheduleNoise(ctx, master, this.whiteNoise, when, {
          filterType: 'bandpass',
          freqStart: 1750 + i * 240,
          freqEnd: 950,
          q: 3.2,
          attackSec: 0.003,
          peak: 0.045,
          decaySec: 0.035,
          offsetSec: 0.2 + i * 0.17,
        });
      }

      const chimeFreqs = [392, 523.25, 659.25, 783.99];
      for (let i = 0; i < chimeFreqs.length; i += 1) {
        const freq = chimeFreqs[i] ?? 440;
        scheduleTone(ctx, master, t + 0.24 + i * 0.14, {
          type: 'triangle',
          freqStart: freq,
          attackSec: 0.03,
          peak: 0.075 / (1 + i * 0.18),
          decaySec: 1.25,
        });
      }
    });
  }

  /** Eerie low-pass wind wash when entering the fog gate. */
  playFogEnter(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 220,
        freqEnd: 880,
        q: 1.6,
        attackSec: 0.7,
        peak: 0.2,
        decaySec: 1.3,
        offsetSec: 0.05,
      });

      scheduleNoise(ctx, master, this.whiteNoise, t + 0.15, {
        filterType: 'bandpass',
        freqStart: 620,
        freqEnd: 280,
        q: 3.5,
        attackSec: 0.6,
        peak: 0.055,
        decaySec: 1.15,
        offsetSec: 0.45,
      });

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 110,
        freqEnd: 102,
        attackSec: 0.55,
        peak: 0.09,
        decaySec: 1.35,
      });
      scheduleTone(ctx, master, t, {
        type: 'triangle',
        freqStart: 164.8,
        freqEnd: 156,
        attackSec: 0.65,
        peak: 0.05,
        decaySec: 1.25,
      });
    });
  }

  /** Deep ominous brass/bell chord swell for Boss Phase 2. */
  playBossPhase2(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      const bus = ctx.createGain();
      bus.gain.setValueAtTime(0.0001, t);
      bus.gain.exponentialRampToValueAtTime(0.58, t + 0.8);
      bus.gain.exponentialRampToValueAtTime(0.0001, t + 3.1);
      bus.connect(master);

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.Q.value = 1.2;
      filter.frequency.setValueAtTime(170, t);
      filter.frequency.exponentialRampToValueAtTime(640, t + 0.9);
      filter.frequency.exponentialRampToValueAtTime(220, t + 3.0);
      filter.connect(bus);

      const chord = [36.71, 55, 73.42, 87.31];
      for (let i = 0; i < chord.length; i += 1) {
        const freq = chord[i] ?? 55;
        const osc = ctx.createOscillator();
        osc.type = 'sawtooth';
        osc.frequency.value = freq;
        osc.detune.value = i % 2 === 0 ? -6 : 7;
        const oscGain = ctx.createGain();
        oscGain.gain.value = 0.16;
        osc.connect(oscGain);
        oscGain.connect(filter);
        osc.start(t);
        osc.stop(t + 3.3);
      }

      const bellPartials = [146.83, 220, 293.66, 415.3];
      for (let i = 0; i < bellPartials.length; i += 1) {
        const freq = bellPartials[i] ?? 220;
        const osc = scheduleTone(ctx, filter, t + 0.08 + i * 0.02, {
          type: i % 2 === 0 ? 'triangle' : 'sine',
          freqStart: freq,
          attackSec: 0.05,
          peak: 0.14 / (1 + i * 0.35),
          decaySec: 2.3 - i * 0.25,
        });
        osc.detune.value = i % 2 === 0 ? -4 : 5;
      }

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 36.71,
        attackSec: 0.7,
        peak: 0.34,
        decaySec: 2.4,
      });
    });
  }

  /** Classic somber low descending bell toll for player death. */
  playPlayerDied(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const tollStarts = [0, 0.95];
      const fundamentals = [130.81, 98];

      for (let toll = 0; toll < tollStarts.length; toll += 1) {
        const when = t + (tollStarts[toll] ?? 0);
        const base = fundamentals[toll] ?? 98;
        const bus = ctx.createGain();
        bus.gain.setValueAtTime(0.0001, when);
        bus.gain.exponentialRampToValueAtTime(0.34, when + 0.015);
        bus.gain.exponentialRampToValueAtTime(0.0001, when + 2.5);
        bus.connect(master);

        const partialRatios = [1, 2.02, 2.74, 4.1];
        const partialGains = [0.55, 0.24, 0.14, 0.07];
        for (let i = 0; i < partialRatios.length; i += 1) {
          const ratio = partialRatios[i] ?? 1;
          const osc = ctx.createOscillator();
          osc.type = i === 0 ? 'triangle' : 'sine';
          osc.frequency.setValueAtTime(base * ratio, when);
          osc.frequency.exponentialRampToValueAtTime(base * ratio * 0.98, when + 2.4);
          osc.detune.value = i % 2 === 0 ? -5 : 6;
          const gain = ctx.createGain();
          applyEnvelope(gain.gain, when, 0.012, partialGains[i] ?? 0.1, 2.3 - i * 0.3);
          osc.connect(gain);
          gain.connect(bus);
          osc.start(when);
          osc.stop(when + 2.75);
        }
      }

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 49,
        freqEnd: 41,
        attackSec: 0.4,
        peak: 0.14,
        decaySec: 2.8,
      });
    });
  }

  /** Solemn resonant victory chord. */
  playVictory(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;
      const bus = ctx.createGain();
      bus.gain.setValueAtTime(0.0001, t);
      bus.gain.exponentialRampToValueAtTime(0.48, t + 0.28);
      bus.gain.exponentialRampToValueAtTime(0.0001, t + 3.25);
      bus.connect(master);

      const filter = ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(900, t);
      filter.frequency.exponentialRampToValueAtTime(1900, t + 0.6);
      filter.Q.value = 0.7;
      filter.connect(bus);

      const chord = [146.83, 220, 293.66, 369.99, 440];
      for (let i = 0; i < chord.length; i += 1) {
        const freq = chord[i] ?? 220;
        const osc = ctx.createOscillator();
        osc.type = i % 2 === 0 ? 'triangle' : 'sine';
        osc.frequency.value = freq;
        osc.detune.value = i % 2 === 0 ? -4 : 5;
        const gain = ctx.createGain();
        gain.gain.value = 0.19 / (1 + i * 0.15);
        osc.connect(gain);
        gain.connect(filter);
        osc.start(t + i * 0.025);
        osc.stop(t + 3.35);
      }

      const bells = [587.33, 739.99, 880];
      for (let i = 0; i < bells.length; i += 1) {
        const freq = bells[i] ?? 587;
        scheduleTone(ctx, master, t + 0.32 + i * 0.11, {
          type: 'triangle',
          freqStart: freq,
          attackSec: 0.03,
          peak: 0.06,
          decaySec: 1.6,
        });
      }
    });
  }

  /** Wooden splinter and clatter burst for destructible props. */
  playPropBreak(): void {
    this.withRunning((ctx, master) => {
      const t = ctx.currentTime;

      scheduleTone(ctx, master, t, {
        type: 'sine',
        freqStart: 148,
        freqEnd: 68,
        attackSec: 0.003,
        peak: 0.28,
        decaySec: 0.16,
      });

      scheduleNoise(ctx, master, this.pinkNoise, t, {
        filterType: 'lowpass',
        freqStart: 1300,
        freqEnd: 350,
        q: 0.9,
        attackSec: 0.003,
        peak: 0.3,
        decaySec: 0.22,
        offsetSec: 0.4,
      });

      const splinterTimes = [0, 0.045, 0.095, 0.155, 0.235];
      const splinterFreqs = [1120, 1720, 860, 2280, 1320];
      for (let i = 0; i < splinterTimes.length; i += 1) {
        const when = t + (splinterTimes[i] ?? 0);
        const freq = splinterFreqs[i] ?? 1200;
        scheduleNoise(ctx, master, this.whiteNoise, when, {
          filterType: 'bandpass',
          freqStart: freq,
          freqEnd: freq * 0.58,
          q: 3.4,
          attackSec: 0.002,
          peak: 0.17,
          decaySec: 0.07,
          offsetSec: 0.15 + i * 0.19,
        });
      }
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
    this.whiteNoise = null;
    this.pinkNoise = null;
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

  private withRunning(fn: (ctx: AudioContext, master: GainNode) => void): void {
    try {
      const ctx = this.ctx;
      const master = this.masterGain;
      if (!ctx || !master || this.disposed || this.muted) return;
      if (ctx.state !== 'running') return;
      fn(ctx, master);
    } catch {
      // Audio must never break gameplay.
    }
  }

  private ensureNoiseBuffers(ctx: AudioContext): void {
    if (this.whiteNoise && this.pinkNoise) return;
    const sampleRate = Math.max(8000, Number.isFinite(ctx.sampleRate) ? ctx.sampleRate : 44100);
    const length = Math.floor(sampleRate * 2);
    const white = ctx.createBuffer(1, length, sampleRate);
    const pink = ctx.createBuffer(1, length, sampleRate);
    const whiteData = white.getChannelData(0);
    const pinkData = pink.getChannelData(0);

    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let b3 = 0;
    let b4 = 0;
    let b5 = 0;
    let b6 = 0;

    for (let i = 0; i < length; i += 1) {
      const rand = Math.random() * 2 - 1;
      whiteData[i] = rand;

      // Paul Kellet's refined pink noise filter.
      b0 = 0.99886 * b0 + rand * 0.0555179;
      b1 = 0.99332 * b1 + rand * 0.0750759;
      b2 = 0.969 * b2 + rand * 0.153852;
      b3 = 0.8665 * b3 + rand * 0.3104856;
      b4 = 0.55 * b4 + rand * 0.5329522;
      b5 = -0.7616 * b5 - rand * 0.016898;
      const sample = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + rand * 0.5362) * 0.11;
      b6 = rand * 0.115926;
      pinkData[i] = Math.max(-1, Math.min(1, sample));
    }

    this.whiteNoise = white;
    this.pinkNoise = pink;
  }

  private createNoise(ctx: AudioContext, pink: boolean): AudioBufferSourceNode | null {
    const buffer = pink ? this.pinkNoise : this.whiteNoise;
    if (!buffer) return null;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    return source;
  }

  private scheduleWarmShimmer(
    ctx: AudioContext,
    master: GainNode,
    when: number,
    peak: number,
  ): void {
    const shimmer = [523.25, 659.25, 783.99, 1046.5];
    for (let i = 0; i < shimmer.length; i += 1) {
      const freq = shimmer[i] ?? 523.25;
      scheduleTone(ctx, master, when + i * 0.045, {
        type: 'triangle',
        freqStart: freq,
        attackSec: 0.04,
        peak: peak / (1 + i * 0.22),
        decaySec: 0.75 + i * 0.08,
      });
    }
    scheduleNoise(ctx, master, this.pinkNoise, when, {
      filterType: 'bandpass',
      freqStart: 720,
      freqEnd: 1250,
      q: 1.4,
      attackSec: 0.08,
      peak: peak * 0.55,
      decaySec: 0.55,
      offsetSec: 0.2,
    });
  }

  private buildAmbient(): void {
    const ctx = this.ctx;
    const master = this.masterGain;
    if (!ctx || !master || this.disposed || ctx.state === 'closed') return;
    const now = ctx.currentTime;

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = this.phase2Intensity ? 250 : 420;
    filter.Q.value = 0.8;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(this.phase2Intensity ? 0.14 : 0.11, now + 2.0);
    filter.connect(gain);
    gain.connect(master);

    const sources: AudioScheduledSourceNode[] = [];
    const specs: ReadonlyArray<{ type: OscillatorType; frequency: number; level: number }> = [
      { type: 'sine', frequency: 55, level: 0.3 },
      { type: 'sine', frequency: 55.35, level: 0.2 },
      { type: 'triangle', frequency: 36.71, level: 0.26 },
      { type: 'sine', frequency: 82.41, level: 0.1 },
    ];
    for (const spec of specs) {
      const osc = ctx.createOscillator();
      osc.type = spec.type;
      osc.frequency.value = spec.frequency;
      const oscGain = ctx.createGain();
      oscGain.gain.value = spec.level;
      osc.connect(oscGain);
      oscGain.connect(filter);
      osc.start(now);
      sources.push(osc);
    }

    const noise = this.createNoise(ctx, true);
    if (noise) {
      const noiseFilter = ctx.createBiquadFilter();
      noiseFilter.type = 'lowpass';
      noiseFilter.frequency.value = 280;
      noiseFilter.Q.value = 0.7;
      const noiseGain = ctx.createGain();
      noiseGain.gain.value = 0.09;
      noise.connect(noiseFilter);
      noiseFilter.connect(noiseGain);
      noiseGain.connect(filter);
      noise.start(now);
      sources.push(noise);
    }

    const harmonicOsc = ctx.createOscillator();
    harmonicOsc.type = 'triangle';
    harmonicOsc.frequency.value = 77.78;
    const harmonicFilter = ctx.createBiquadFilter();
    harmonicFilter.type = 'lowpass';
    harmonicFilter.frequency.value = 320;
    const harmonicGain = ctx.createGain();
    harmonicGain.gain.value = this.phase2Intensity ? 0.18 : 0.0001;
    harmonicOsc.connect(harmonicFilter);
    harmonicFilter.connect(harmonicGain);
    harmonicGain.connect(filter);
    harmonicOsc.start(now);
    sources.push(harmonicOsc);

    this.ambient = { gain, filter, harmonicOsc, harmonicGain, sources };
  }
}
