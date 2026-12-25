import { loadLocalAudioBlob } from './sync';

export interface SynthTrackSpec {
  mid: string;
  name: string;
  type?: string;
  bpm?: number | null;
  meter?: string | null;
  mood?: string | null;
  durationMs?: number;
  loudness?: number | null;
  synth?: {
    rootMidi?: number;
    scale?: 'major' | 'minor' | 'pentatonic' | 'latin';
    groove?: 'waltz' | 'slow4' | 'pingsi' | 'bingsi' | 'vwaltz' | 'rumba' | 'jive' | 'group';
    patternSeed?: number;
  } | null;
}

const SCALES: Record<string, number[]> = {
  major: [0, 2, 4, 5, 7, 9, 11, 12, 14, 16],
  minor: [0, 2, 3, 5, 7, 8, 10, 12, 14, 15],
  pentatonic: [0, 2, 4, 7, 9, 12, 14, 16, 19],
  latin: [0, 1, 4, 5, 7, 8, 10, 12, 13, 16],
};

function midiToFreq(m: number): number {
  return 440 * Math.pow(2, (m - 69) / 12);
}

type GrooveKind = 'waltz' | 'slow4' | 'pingsi' | 'bingsi' | 'vwaltz' | 'rumba' | 'jive' | 'group';

function grooveFromType(type?: string, explicit?: string): GrooveKind {
  if (explicit) return explicit as GrooveKind;
  switch (type) {
    case '慢三':
      return 'waltz';
    case '快三':
      return 'vwaltz';
    case '慢四':
      return 'slow4';
    case '平四':
      return 'pingsi';
    case '并四':
      return 'bingsi';
    case '伦巴':
      return 'rumba';
    case '吉特巴':
      return 'jive';
    default:
      return 'group';
  }
}

function defaultBpmForType(type?: string): number {
  switch (type) {
    case '慢四':
      return 68;
    case '慢三':
      return 86;
    case '伦巴':
      return 114;
    case '集体舞':
      return 126;
    case '平四':
      return 136;
    case '并四':
      return 156;
    case '快三':
      return 174;
    case '吉特巴':
      return 190;
    default:
      return 124;
  }
}

function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h);
}

/**
 * Procedural Web Audio ballroom synthesizer + IndexedDB local-file player.
 * Generates genuine style-accurate rhythm, bass, warm chords, and melody for any track.
 */
export class BallroomAudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private noiseBuf: AudioBuffer | null = null;
  private timer: number | null = null;

  private track: SynthTrackSpec | null = null;
  private playing = false;
  private volume = 0.8;
  private posSec = 0;
  private durSec = 180;
  private lastTickMs = 0;
  private nextStepTime = 0;
  private stepIdx = 0;

  private htmlAudio: HTMLAudioElement | null = null;
  private htmlObjectUrl: string | null = null;
  private loadSeq = 0;

  public onPlayChange?: (playing: boolean) => void;
  public onBeat?: (beatInBar: number, beatsPerBar: number) => void;
  public onEnded?: () => void;

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AC();
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.master.connect(this.ctx.destination);

      const len = Math.floor(this.ctx.sampleRate * 0.4);
      const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate);
      const ch = buf.getChannelData(0);
      for (let i = 0; i < len; i++) ch[i] = Math.random() * 2 - 1;
      this.noiseBuf = buf;
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.03);
    }
    if (this.htmlAudio) this.htmlAudio.volume = this.volume;
  }

  getVolume(): number {
    return this.volume;
  }

  isPlaying(): boolean {
    return this.playing;
  }

  getPosition(): number {
    if (this.htmlAudio) return this.htmlAudio.currentTime || 0;
    if (this.playing) {
      const now = performance.now();
      return Math.min(this.durSec, this.posSec + (now - this.lastTickMs) / 1000);
    }
    return this.posSec;
  }

  getDuration(): number {
    if (this.htmlAudio && Number.isFinite(this.htmlAudio.duration) && this.htmlAudio.duration > 0) {
      return this.htmlAudio.duration;
    }
    return this.durSec;
  }

  async loadAndPlay(track: SynthTrackSpec, autoPlay = true): Promise<void> {
    this.stopInternal(false);
    const seq = ++this.loadSeq;
    this.track = track;
    this.posSec = 0;
    this.durSec = track.durationMs && track.durationMs > 0 ? track.durationMs / 1000 : 180;
    this.stepIdx = 0;

    // Check if user imported a local audio blob into IndexedDB for this track
    const blob = await loadLocalAudioBlob(track.mid);
    if (seq !== this.loadSeq) return;

    if (blob) {
      const url = URL.createObjectURL(blob);
      this.htmlObjectUrl = url;
      const audio = new Audio(url);
      audio.volume = this.volume;
      audio.onplay = () => {
        this.playing = true;
        this.onPlayChange?.(true);
      };
      audio.onpause = () => {
        this.playing = false;
        this.onPlayChange?.(false);
      };
      audio.onended = () => {
        this.playing = false;
        this.onPlayChange?.(false);
        this.onEnded?.();
      };
      audio.onloadedmetadata = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) this.durSec = audio.duration;
      };
      this.htmlAudio = audio;
      if (autoPlay) {
        await audio.play().catch(() => {
          this.playing = false;
          this.onPlayChange?.(false);
        });
      }
      return;
    }

    if (autoPlay) {
      this.play();
    }
  }

  play(): void {
    if (this.htmlAudio) {
      void this.htmlAudio.play().catch(() => {});
      return;
    }
    if (!this.track) return;
    const ctx = this.ensureContext();
    if (this.playing) return;
    this.playing = true;
    this.lastTickMs = performance.now();
    this.nextStepTime = ctx.currentTime + 0.04;
    this.onPlayChange?.(true);
    if (this.timer) window.clearInterval(this.timer);
    this.timer = window.setInterval(() => this.schedulerTick(), 35);
    this.schedulerTick();
  }

  pause(): void {
    if (this.htmlAudio) {
      this.htmlAudio.pause();
      return;
    }
    if (!this.playing) return;
    this.posSec = this.getPosition();
    this.playing = false;
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.onPlayChange?.(false);
  }

  toggle(): void {
    if (this.playing) this.pause();
    else this.play();
  }

  seek(sec: number): void {
    const target = Math.max(0, Math.min(this.durSec, sec));
    if (this.htmlAudio) {
      this.htmlAudio.currentTime = target;
      return;
    }
    this.posSec = target;
    this.lastTickMs = performance.now();
    const bpm = this.track?.bpm || defaultBpmForType(this.track?.type);
    const eighthSec = 60 / bpm / 2;
    this.stepIdx = Math.floor(target / eighthSec);
  }

  fadeOutAndStop(ms = 400): Promise<void> {
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(0.0001, this.ctx.currentTime, Math.max(0.05, ms / 3000));
    }
    return new Promise((resolve) => {
      window.setTimeout(() => {
        this.stop();
        if (this.master && this.ctx) {
          this.master.gain.setValueAtTime(this.volume, this.ctx.currentTime);
        }
        resolve();
      }, ms);
    });
  }

  stop(): void {
    this.stopInternal(true);
  }

  private stopInternal(notify: boolean): void {
    this.playing = false;
    if (this.timer) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    if (this.htmlAudio) {
      try {
        this.htmlAudio.pause();
        this.htmlAudio.src = '';
      } catch {
        /* ignore */
      }
      this.htmlAudio = null;
    }
    if (this.htmlObjectUrl) {
      URL.revokeObjectURL(this.htmlObjectUrl);
      this.htmlObjectUrl = null;
    }
    if (notify) this.onPlayChange?.(false);
  }

  destroy(): void {
    this.loadSeq++;
    this.stopInternal(false);
    if (this.ctx) {
      void this.ctx.close().catch(() => {});
      this.ctx = null;
      this.master = null;
    }
  }

  private schedulerTick(): void {
    if (!this.playing || !this.ctx || !this.master || !this.track) return;
    const nowPerf = performance.now();
    this.posSec = Math.min(this.durSec, this.posSec + (nowPerf - this.lastTickMs) / 1000);
    this.lastTickMs = nowPerf;

    if (this.posSec >= this.durSec) {
      this.pause();
      this.posSec = this.durSec;
      this.onEnded?.();
      return;
    }

    const bpm = Math.max(55, Math.min(220, this.track.bpm || defaultBpmForType(this.track.type)));
    const eighthSec = 60 / bpm / 2;
    const groove = grooveFromType(this.track.type, this.track.synth?.groove);
    const isTriple = groove === 'waltz' || groove === 'vwaltz' || this.track.meter === '3/4';
    const stepsPerBar = isTriple ? 6 : 8; // 8th-note grid

    while (this.nextStepTime < this.ctx.currentTime + 0.14) {
      this.triggerStep(this.nextStepTime, this.stepIdx, stepsPerBar, eighthSec, groove);
      this.nextStepTime += eighthSec;
      this.stepIdx++;
    }
  }

  private triggerStep(t: number, step: number, stepsPerBar: number, eighthSec: number, groove: string): void {
    if (!this.ctx || !this.master || !this.track) return;
    const barStep = step % stepsPerBar;
    const bar = Math.floor(step / stepsPerBar);
    const seed = this.track.synth?.patternSeed ?? hashStr(this.track.mid || this.track.name || 'hbdc');
    const root = this.track.synth?.rootMidi ?? (58 + (seed % 7));
    const scaleName = this.track.synth?.scale ?? (this.track.mood === '舒缓' ? 'minor' : 'major');
    const scale = SCALES[scaleName] || SCALES.major;

    if (barStep % 2 === 0) {
      this.onBeat?.(barStep / 2, stepsPerBar / 2);
    }

    // Chord progression per bar (4-bar cycle)
    const prog = scaleName === 'minor' ? [0, 3, 5, 4] : scaleName === 'latin' ? [0, 3, 4, 0] : [0, 5, 3, 4];
    const deg = prog[bar % prog.length];
    const chordRoot = root + (scale[deg % scale.length] || 0);
    const third = chordRoot + (scaleName === 'minor' || deg === 5 ? 3 : 4);
    const fifth = chordRoot + 7;

    // 1. Percussion per ballroom groove
    if (groove === 'waltz' || groove === 'vwaltz') {
      // 3/4 Boom - Chick - Chick
      if (barStep === 0) this.kick(t, 0.52);
      if (barStep === 2 || barStep === 4) this.brush(t, 0.18);
      if (barStep % 2 === 1 && groove === 'vwaltz') this.hat(t, 0.08);
    } else if (groove === 'rumba') {
      // 4/4 Rumba Clave + soft kick + shaker
      if (barStep === 0 || barStep === 3 || barStep === 6) this.kick(t, 0.36);
      if (barStep === 0 || barStep === 3 || barStep === 6 || barStep === 10 % 8) this.clave(t, 0.22);
      if (barStep === 4) this.snare(t, 0.15);
      this.hat(t, barStep % 2 === 0 ? 0.12 : 0.07);
    } else if (groove === 'slow4') {
      // Blues / Slow Fox: 1,3 kick, 2,4 soft brush, gentle swing ride
      if (barStep === 0 || barStep === 4) this.kick(t, 0.44);
      if (barStep === 2 || barStep === 6) this.brush(t, 0.22);
      if (barStep % 2 === 0) this.hat(t, 0.1);
    } else if (groove === 'jive') {
      // Energetic Jitterbug swing
      if (barStep === 0 || barStep === 4) this.kick(t, 0.58);
      if (barStep === 2 || barStep === 6) this.snare(t, 0.34);
      if (barStep % 2 === 0 || barStep === 3 || barStep === 7) this.hat(t, 0.16);
    } else {
      // 平四 / 并四 / 集体舞
      if (barStep === 0 || barStep === 4) this.kick(t, 0.52);
      if (barStep === 2 || barStep === 6) this.snare(t, 0.26);
      this.hat(t, barStep % 2 === 0 ? 0.13 : 0.07);
    }

    // 2. Bassline
    if (barStep === 0) {
      this.bass(t, chordRoot - 12, eighthSec * 1.9, 0.24);
    } else if (groove === 'waltz' || groove === 'vwaltz') {
      if (barStep === 2 || barStep === 4) {
        this.chordTone(t, [chordRoot, third, fifth], eighthSec * 1.3, 0.08);
      }
    } else {
      if (barStep === 3 && (groove === 'rumba' || groove === 'pingsi' || groove === 'bingsi')) {
        this.bass(t, fifth - 12, eighthSec * 1.4, 0.16);
      }
      if (barStep === 4) {
        this.bass(t, fifth - 12, eighthSec * 1.8, 0.2);
      }
      if (barStep === 0 || barStep === 2 || barStep === 4 || barStep === 6) {
        this.chordTone(t, [chordRoot, third, fifth], eighthSec * 1.6, 0.075);
      }
    }

    // 3. Melodic motif
    const melStep = (bar * stepsPerBar + barStep + seed) % 16;
    const playNote =
      groove === 'slow4'
        ? barStep === 0 || barStep === 3 || barStep === 5
        : groove === 'waltz' || groove === 'vwaltz'
          ? barStep === 0 || barStep === 2 || barStep === 4
          : barStep % 2 === 0 || melStep % 5 === 0;
    if (playNote) {
      const idx = (seed + bar * 2 + Math.floor(barStep / 2) * 3 + (bar % 2 === 1 ? 1 : 0)) % scale.length;
      const noteMidi = root + 12 + scale[idx];
      this.lead(t, noteMidi, eighthSec * (groove === 'slow4' || groove === 'waltz' ? 2.4 : 1.5), 0.12);
    }
  }

  private kick(t: number, gainVal: number): void {
    if (!this.ctx || !this.master) return;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(125, t);
    osc.frequency.exponentialRampToValueAtTime(42, t + 0.11);
    g.gain.setValueAtTime(gainVal, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.18);
    osc.connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + 0.19);
  }

  private snare(t: number, gainVal: number): void {
    if (!this.ctx || !this.master || !this.noiseBuf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1800;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(gainVal, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.11);
    src.connect(filter).connect(g).connect(this.master);
    src.start(t);
    src.stop(t + 0.12);
  }

  private brush(t: number, gainVal: number): void {
    if (!this.ctx || !this.master || !this.noiseBuf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 3200;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.01, t);
    g.gain.linearRampToValueAtTime(gainVal, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.16);
    src.connect(filter).connect(g).connect(this.master);
    src.start(t);
    src.stop(t + 0.17);
  }

  private hat(t: number, gainVal: number): void {
    if (!this.ctx || !this.master || !this.noiseBuf) return;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuf;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = 6500;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(gainVal, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.045);
    src.connect(filter).connect(g).connect(this.master);
    src.start(t);
    src.stop(t + 0.05);
  }

  private clave(t: number, gainVal: number): void {
    if (!this.ctx || !this.master) return;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1420, t);
    g.gain.setValueAtTime(gainVal, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.055);
    osc.connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + 0.06);
  }

  private bass(t: number, midi: number, dur: number, gainVal: number): void {
    if (!this.ctx || !this.master) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const g = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(midiToFreq(midi), t);
    filter.type = 'lowpass';
    filter.frequency.value = 520;
    g.gain.setValueAtTime(0.005, t);
    g.gain.linearRampToValueAtTime(gainVal, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.001, t + Math.max(0.08, dur));
    osc.connect(filter).connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + Math.max(0.1, dur + 0.02));
  }

  private chordTone(t: number, midis: number[], dur: number, gainVal: number): void {
    if (!this.ctx || !this.master) return;
    for (const m of midis) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(midiToFreq(m), t);
      g.gain.setValueAtTime(0.002, t);
      g.gain.linearRampToValueAtTime(gainVal / midis.length, t + 0.025);
      g.gain.exponentialRampToValueAtTime(0.0008, t + Math.max(0.12, dur));
      osc.connect(g).connect(this.master);
      osc.start(t);
      osc.stop(t + Math.max(0.14, dur + 0.02));
    }
  }

  private lead(t: number, midi: number, dur: number, gainVal: number): void {
    if (!this.ctx || !this.master) return;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const g = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(midiToFreq(midi), t);
    filter.type = 'lowpass';
    filter.frequency.value = 2200;
    g.gain.setValueAtTime(0.002, t);
    g.gain.linearRampToValueAtTime(gainVal, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.001, t + Math.max(0.1, dur));
    osc.connect(filter).connect(g).connect(this.master);
    osc.start(t);
    osc.stop(t + Math.max(0.12, dur + 0.03));
  }
}

export interface AnalyzedLocalAudio {
  name: string;
  artists: string[];
  durationMs: number;
  bpm: number;
  meter: '3/4' | '4/4';
  type: string;
  energy: number;
  mood: '舒缓' | '中' | '欢快';
  stability: number;
}

/**
 * Lightweight in-browser Web Audio decoder & BPM + energy estimator for imported audio files.
 */
export async function analyzeAudioFile(file: File): Promise<AnalyzedLocalAudio> {
  const baseName = file.name.replace(/\.[^.]+$/, '');
  const parts = baseName.split(/[-－_]/).map((s) => s.trim()).filter(Boolean);
  let parsedType = '';
  let name = baseName;
  let artists: string[] = ['本地导入'];
  const knownTypes = new Set(['慢三', '慢四', '平四', '并四', '快三', '伦巴', '吉特巴', '集体舞']);
  if (parts.length >= 2 && knownTypes.has(parts[0])) {
    parsedType = parts[0];
    name = parts[1];
    if (parts[2]) artists = parts[2].split(/[、,，/]/).map((x) => x.trim()).filter(Boolean);
  } else if (parts.length >= 2) {
    artists = [parts[0]];
    name = parts.slice(1).join(' - ');
  }

  let durationMs = 180000;
  let bpm = 124;
  let energy = 0.6;

  try {
    const buf = await file.arrayBuffer();
    const AC = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AC();
    const audio = await ctx.decodeAudioData(buf);
    durationMs = Math.round(audio.duration * 1000);
    const ch = audio.getChannelData(0);
    const sr = audio.sampleRate;
    const maxSamples = Math.min(ch.length, sr * 45);

    // Compute frame energy envelope (~43 fps)
    const hop = Math.max(256, Math.floor(sr / 43));
    const env: number[] = [];
    let rmsSum = 0;
    for (let i = 0; i + hop <= maxSamples; i += hop) {
      let s = 0;
      for (let j = 0; j < hop; j++) {
        const v = ch[i + j];
        s += v * v;
      }
      const rms = Math.sqrt(s / hop);
      rmsSum += rms;
      env.push(rms);
    }
    const avgRms = env.length ? rmsSum / env.length : 0;
    energy = Math.max(0.15, Math.min(0.95, Number((avgRms * 3.2).toFixed(2))));

    // Positive onset difference
    const onset = new Float32Array(env.length);
    for (let i = 1; i < env.length; i++) onset[i] = Math.max(0, env[i] - env[i - 1]);

    // Autocorrelation for 60..200 BPM
    const fps = sr / hop;
    const minLag = Math.max(4, Math.floor((60 * fps) / 205));
    const maxLag = Math.min(env.length - 1, Math.ceil((60 * fps) / 58));
    let bestLag = Math.round((60 * fps) / 124);
    let bestScore = -1;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      for (let i = 0; i < onset.length - lag; i++) {
        sum += onset[i] * onset[i + lag];
      }
      if (sum > bestScore) {
        bestScore = sum;
        bestLag = lag;
      }
    }
    const est = Math.round((60 * fps) / bestLag);
    if (Number.isFinite(est) && est >= 55 && est <= 210) bpm = est;
    await ctx.close().catch(() => {});
  } catch {
    /* fallback to defaults if browser cannot decode exotic codec */
  }

  const mood: '舒缓' | '中' | '欢快' = energy < 0.42 || bpm < 92 ? '舒缓' : energy > 0.68 || bpm >= 132 ? '欢快' : '中';
  const type =
    parsedType ||
    (bpm < 78
      ? '慢四'
      : bpm < 98
        ? '慢三'
        : bpm < 122
          ? '伦巴'
          : bpm < 145
            ? '平四'
            : bpm < 166
              ? '并四'
              : bpm < 182
                ? '快三'
                : '吉特巴');
  const meter: '3/4' | '4/4' = type === '慢三' || type === '快三' ? '3/4' : '4/4';

  return {
    name,
    artists,
    durationMs,
    bpm,
    meter,
    type,
    energy,
    mood,
    stability: 0.88,
  };
}
