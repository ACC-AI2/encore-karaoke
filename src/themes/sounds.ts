/**
 * Theme sounds, synthesised with WebAudio: no files, nothing to license.
 *
 *   applause   filtered noise bursts, a short crowd clap (a song ended)
 *   sting      a few notes as the next singer's card comes up; the theme's key
 *              picks the timbre: "sting" neutral, "bells" Christmas, "fanfare"
 *              New Year brass, "chime", "pop"
 *   countdown  a tick (the New Year countdown's last seconds)
 *   flourish   the midnight moment
 *
 * Rules (the gate in `playThemeSound`):
 *   - never while a song is audibly playing (the TV says so with setMediaAudible);
 *   - silent until the page has had its start click (unlockThemeSounds, called in
 *     that click so the browser lets audio start), and silent if the audio context
 *     is still blocked;
 *   - muted by the TV's sound switch (`?sounds=off`, remembered in localStorage);
 *   - modest volume; never throws.
 * Every call is recorded (outside production) on `window.__encoreSounds`, which
 * Playwright reads; tests swap the backend with __setSoundBackendForTests.
 */
import type { Theme } from "./schema";

export type SoundSlot = keyof Theme["sounds"] | "flourish";

export type SoundOutcome = "played" | "muted" | "locked" | "media" | "blocked" | "none" | "error";

export interface SoundEvent {
  slot: SoundSlot;
  key: string | null;
  themeId: string;
  outcome: SoundOutcome;
  at: number;
}

/** What actually makes noise. The default is WebAudio; tests pass a fake. */
export interface SoundBackend {
  /** "running" when it can play now. */
  state(): "running" | "suspended" | "closed" | "none";
  /** Create or resume the audio context (inside a user gesture). */
  unlock(): void;
  play(key: string): void;
}

const MUTE_KEY = "encore:tv:sounds";
const MASTER_VOLUME = 0.28;

let backend: SoundBackend | null = null;
let unlocked = false;
let mediaAudible = false;
let muted: boolean | null = null;
const muteListeners = new Set<() => void>();

function readMuted(): boolean {
  if (muted !== null) return muted;
  try {
    muted = typeof localStorage !== "undefined" && localStorage.getItem(MUTE_KEY) === "off";
  } catch {
    muted = false;
  }
  return muted;
}

/** The TV's sound switch. Remembered on this device. */
export function setThemeSoundsMuted(on: boolean): void {
  muted = on;
  try {
    localStorage.setItem(MUTE_KEY, on ? "off" : "on");
  } catch {
    // private mode: this page load only
  }
  for (const l of muteListeners) l();
}

export function themeSoundsMuted(): boolean {
  return readMuted();
}

export function subscribeThemeSoundsMuted(listener: () => void): () => void {
  muteListeners.add(listener);
  return () => muteListeners.delete(listener);
}

/** `?sounds=off` or `?sounds=on` on the TV URL sets (and remembers) the switch. */
export function applySoundsParam(value: string | null): void {
  if (value === "off") setThemeSoundsMuted(true);
  else if (value === "on") setThemeSoundsMuted(false);
}

/** Call inside the TV's start click: the browser only lets audio start from a gesture. */
export function unlockThemeSounds(): void {
  unlocked = true;
  try {
    getBackend()?.unlock();
  } catch {
    // no audio here: stay silent
  }
}

/** The TV says whether a video or library song is audible right now. */
export function setMediaAudible(on: boolean): void {
  mediaAudible = on;
}

function record(event: SoundEvent): SoundEvent {
  if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
    const w = window as unknown as { __encoreSounds?: SoundEvent[] };
    (w.__encoreSounds ??= []).push(event);
    if (w.__encoreSounds.length > 200) w.__encoreSounds.shift();
  }
  return event;
}

/** The key a slot plays in this theme ("flourish" is the same for every theme). */
export function soundKeyFor(theme: Theme, slot: SoundSlot): string | null {
  return slot === "flourish" ? "flourish" : theme.sounds[slot];
}

/**
 * Play a theme's sound for a moment, if the rules allow. Returns what happened
 * (for tests); never throws.
 */
export function playThemeSound(theme: Theme, slot: SoundSlot): SoundEvent {
  const key = soundKeyFor(theme, slot);
  const event = (outcome: SoundOutcome) =>
    record({ slot, key, themeId: theme.id, outcome, at: Date.now() });
  try {
    if (!key) return event("none");
    if (readMuted()) return event("muted");
    if (!unlocked) return event("locked");
    if (mediaAudible) return event("media");
    const b = getBackend();
    if (!b || b.state() !== "running") {
      b?.unlock(); // maybe next time
      return event("blocked");
    }
    b.play(key);
    return event("played");
  } catch {
    return event("error");
  }
}

/** Tests: swap the backend (null puts the WebAudio one back) and reset the gate. */
export function __setSoundBackendForTests(next: SoundBackend | null): void {
  backend = next;
  unlocked = false;
  mediaAudible = false;
  muted = null;
}

function getBackend(): SoundBackend | null {
  if (backend) return backend;
  if (typeof window === "undefined") return null;
  const Ctx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  backend = webAudioBackend(() => new Ctx());
  return backend;
}

/* ------------------------------ synthesis ------------------------------ */

/** The WebAudio backend: one context, created on unlock. Exported for tests. */
export function webAudioBackend(create: () => AudioContext): SoundBackend {
  let ctx: AudioContext | null = null;
  let master: GainNode | null = null;
  let noise: AudioBuffer | null = null;
  return {
    state: () => (ctx ? (ctx.state as "running" | "suspended" | "closed") : "none"),
    unlock() {
      if (!ctx) {
        ctx = create();
        master = ctx.createGain();
        master.gain.value = MASTER_VOLUME;
        master.connect(ctx.destination);
      }
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
    },
    play(key) {
      if (!ctx || !master) return;
      noise ??= whiteNoise(ctx, 2);
      const t = ctx.currentTime + 0.02;
      SYNTHS[key]?.(ctx, master, t, noise);
    },
  };
}

type Synth = (ctx: AudioContext, out: AudioNode, t: number, noise: AudioBuffer) => void;

function whiteNoise(ctx: AudioContext, seconds: number): AudioBuffer {
  const buf = ctx.createBuffer(1, Math.floor(ctx.sampleRate * seconds), ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  return buf;
}

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

/** One enveloped oscillator note. */
function note(
  ctx: AudioContext,
  out: AudioNode,
  t: number,
  freq: number,
  dur: number,
  opts: { type?: OscillatorType; gain?: number; attack?: number; detune?: number } = {},
) {
  const osc = ctx.createOscillator();
  const g = ctx.createGain();
  osc.type = opts.type ?? "sine";
  osc.frequency.value = freq;
  if (opts.detune) osc.detune.value = opts.detune;
  const peak = opts.gain ?? 0.5;
  const attack = opts.attack ?? 0.008;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(peak, t + attack);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(out);
  osc.start(t);
  osc.stop(t + dur + 0.05);
}

/** A struck bell: inharmonic partials, long decay. */
function bell(ctx: AudioContext, out: AudioNode, t: number, freq: number, gain = 0.35) {
  for (const [ratio, g, dur] of [
    [1, 1, 1.6],
    [2.76, 0.45, 0.9],
    [5.4, 0.25, 0.5],
    [8.93, 0.12, 0.3],
  ] as const) {
    note(ctx, out, t, freq * ratio, dur, { gain: gain * g, attack: 0.003 });
  }
}

/** A burst of filtered noise: one clap, a shaker, a sparkle. */
function burst(
  ctx: AudioContext,
  out: AudioNode,
  noise: AudioBuffer,
  t: number,
  opts: { freq: number; q: number; dur: number; gain: number },
) {
  const src = ctx.createBufferSource();
  src.buffer = noise;
  const filter = ctx.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.value = opts.freq;
  filter.Q.value = opts.q;
  const g = ctx.createGain();
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(opts.gain, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + opts.dur);
  src.connect(filter).connect(g).connect(out);
  const offset = Math.random() * Math.max(0, noise.duration - opts.dur - 0.05);
  src.start(t, offset, opts.dur + 0.02);
}

/** A brassy note: detuned saws through a low-pass that opens on the attack. */
function brass(ctx: AudioContext, out: AudioNode, t: number, freq: number, dur: number) {
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 2;
  filter.frequency.setValueAtTime(600, t);
  filter.frequency.exponentialRampToValueAtTime(2600, t + 0.06);
  filter.frequency.exponentialRampToValueAtTime(1200, t + dur);
  filter.connect(out);
  for (const detune of [-7, 7]) {
    note(ctx, filter, t, freq, dur, { type: "sawtooth", gain: 0.16, attack: 0.04, detune });
  }
}

const SYNTHS: Record<string, Synth> = {
  /** About 2.5 s of a small room clapping: claps thicken, then thin out. */
  applause(ctx, out, t, noise) {
    const claps = 70;
    for (let i = 0; i < claps; i++) {
      const at = t + 2.4 * Math.sqrt(Math.random()) * (i / claps + Math.random() * 0.3);
      burst(ctx, out, noise, at, {
        freq: 900 + Math.random() * 1800,
        q: 0.9,
        dur: 0.05 + Math.random() * 0.05,
        gain: 0.25 + Math.random() * 0.35,
      });
    }
  },
  /** Stage: a neutral rising arpeggio. */
  sting(ctx, out, t) {
    [67, 72, 76, 79].forEach((m, i) =>
      note(ctx, out, t + i * 0.11, hz(m), 0.5 + i * 0.1, { type: "triangle", gain: 0.4 }),
    );
  },
  /** Christmas: a little bell tune with sleigh-bell shimmer. */
  bells(ctx, out, t, noise) {
    [84, 79, 76, 84].forEach((m, i) => bell(ctx, out, t + i * 0.18, hz(m)));
    for (let i = 0; i < 10; i++) {
      burst(ctx, out, noise, t + i * 0.07, { freq: 7000, q: 6, dur: 0.06, gain: 0.12 });
    }
  },
  /** New Year: a short brass fanfare. */
  fanfare(ctx, out, t) {
    [
      [60, 0, 0.16],
      [64, 0.16, 0.16],
      [67, 0.32, 0.16],
      [72, 0.5, 0.7],
    ].forEach(([m, at, dur]) => brass(ctx, out, t + at, hz(m), dur));
  },
  chime(ctx, out, t) {
    note(ctx, out, t, hz(84), 0.9, { gain: 0.35 });
    note(ctx, out, t + 0.15, hz(88), 1.1, { gain: 0.3 });
  },
  pop(ctx, out, t, noise) {
    burst(ctx, out, noise, t, { freq: 1500, q: 1.2, dur: 0.08, gain: 0.6 });
    note(ctx, out, t, hz(76), 0.25, { type: "triangle", gain: 0.3 });
  },
  /** One countdown tick. */
  countdown(ctx, out, t) {
    note(ctx, out, t, 1046, 0.09, { type: "sine", gain: 0.45, attack: 0.002 });
  },
  /** Midnight: a fanfare that climbs into a sparkle. */
  flourish(ctx, out, t, noise) {
    [60, 64, 67, 72, 76, 79, 84].forEach((m, i) => brass(ctx, out, t + i * 0.09, hz(m), 0.5));
    brass(ctx, out, t + 0.7, hz(72), 1.4);
    for (let i = 0; i < 24; i++) {
      bell(ctx, out, t + 0.7 + Math.random() * 1.6, hz(84 + Math.floor(Math.random() * 12)), 0.08);
      burst(ctx, out, noise, t + 0.7 + Math.random() * 1.8, {
        freq: 5000 + Math.random() * 4000,
        q: 4,
        dur: 0.05,
        gain: 0.15,
      });
    }
  },
};

/** Every key the synth knows (tests check each theme's keys are among them). */
export const SYNTH_KEYS = Object.keys(SYNTHS);
