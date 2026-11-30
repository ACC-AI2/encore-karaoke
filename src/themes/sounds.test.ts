import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEMES, getTheme } from "./index";
import {
  __setSoundBackendForTests,
  applySoundsParam,
  playThemeSound,
  setMediaAudible,
  setThemeSoundsMuted,
  soundKeyFor,
  SYNTH_KEYS,
  themeSoundsMuted,
  unlockThemeSounds,
  webAudioBackend,
  type SoundBackend,
} from "./sounds";

function fakeBackend(state: ReturnType<SoundBackend["state"]> = "running") {
  const played: string[] = [];
  const b: SoundBackend & { played: string[]; s: typeof state } = {
    played,
    s: state,
    state: () => b.s,
    unlock: vi.fn(() => {
      if (b.s === "none") b.s = "running";
    }),
    play: (key) => played.push(key),
  };
  return b;
}

const classic = getTheme("classic");
const christmas = getTheme("christmas");
const newYear = getTheme("new-year");

beforeEach(() => localStorage.clear());
afterEach(() => __setSoundBackendForTests(null));

describe("the gate", () => {
  it("silent until the start click, then plays", () => {
    const b = fakeBackend();
    __setSoundBackendForTests(b);
    expect(playThemeSound(classic, "applause").outcome).toBe("locked");
    unlockThemeSounds();
    expect(playThemeSound(classic, "applause").outcome).toBe("played");
    expect(b.played).toEqual(["applause"]);
  });

  it("never while a song is audible", () => {
    const b = fakeBackend();
    __setSoundBackendForTests(b);
    unlockThemeSounds();
    setMediaAudible(true);
    expect(playThemeSound(christmas, "sting").outcome).toBe("media");
    setMediaAudible(false);
    expect(playThemeSound(christmas, "sting").outcome).toBe("played");
    expect(b.played).toEqual(["bells"]);
  });

  it("a blocked audio context stays silent (and is asked to resume)", () => {
    const b = fakeBackend("suspended");
    __setSoundBackendForTests(b);
    unlockThemeSounds();
    expect(playThemeSound(classic, "applause").outcome).toBe("blocked");
    expect(b.played).toEqual([]);
    expect(b.unlock).toHaveBeenCalledTimes(2);
  });

  it("muted by the switch or ?sounds=off, remembered on the device", () => {
    const b = fakeBackend();
    __setSoundBackendForTests(b);
    unlockThemeSounds();
    applySoundsParam("off");
    expect(themeSoundsMuted()).toBe(true);
    expect(localStorage.getItem("encore:tv:sounds")).toBe("off");
    expect(playThemeSound(classic, "applause").outcome).toBe("muted");
    applySoundsParam("on");
    expect(playThemeSound(classic, "applause").outcome).toBe("played");
    setThemeSoundsMuted(true);
    // A fresh page load reads the stored choice.
    __setSoundBackendForTests(b);
    expect(themeSoundsMuted()).toBe(true);
  });

  it("a slot the theme has no sound for is a no-op; a backend that throws is swallowed", () => {
    const b = fakeBackend();
    b.play = () => {
      throw new Error("boom");
    };
    __setSoundBackendForTests(b);
    unlockThemeSounds();
    expect(playThemeSound(classic, "countdown").outcome).toBe("none");
    expect(() => playThemeSound(classic, "applause")).not.toThrow();
    expect(playThemeSound(classic, "applause").outcome).toBe("error");
  });

  it("records every call for the e2e tests", () => {
    __setSoundBackendForTests(fakeBackend());
    (window as unknown as { __encoreSounds?: unknown[] }).__encoreSounds = [];
    playThemeSound(newYear, "flourish");
    const log = (window as unknown as { __encoreSounds: { slot: string; outcome: string }[] })
      .__encoreSounds;
    expect(log.at(-1)).toMatchObject({ slot: "flourish", outcome: "locked", key: "flourish" });
  });
});

describe("the sounds", () => {
  it("each theme's keys exist in the synth, with the right sting per theme", () => {
    for (const theme of THEMES) {
      for (const slot of ["applause", "sting", "countdown", "flourish"] as const) {
        const key = soundKeyFor(theme, slot);
        if (key) expect(SYNTH_KEYS, `${theme.id} ${slot}`).toContain(key);
      }
    }
    expect(soundKeyFor(classic, "sting")).toBe("sting");
    expect(soundKeyFor(christmas, "sting")).toBe("bells");
    expect(soundKeyFor(newYear, "sting")).toBe("fanfare");
    expect(soundKeyFor(newYear, "countdown")).toBe("countdown");
  });

  it("every synth runs on a (fake) WebAudio context without throwing", () => {
    const param = () => ({
      value: 0,
      setValueAtTime: vi.fn(),
      exponentialRampToValueAtTime: vi.fn(),
      linearRampToValueAtTime: vi.fn(),
    });
    const node = () => {
      const n = {
        connect: vi.fn((next: unknown) => next),
        gain: param(),
        frequency: param(),
        detune: param(),
        Q: param(),
        type: "",
        buffer: null as unknown,
        start: vi.fn(),
        stop: vi.fn(),
      };
      return n;
    };
    const ctx = {
      state: "running",
      currentTime: 0,
      sampleRate: 8000,
      destination: node(),
      resume: vi.fn(async () => {}),
      createGain: node,
      createOscillator: node,
      createBiquadFilter: node,
      createBufferSource: node,
      createBuffer: (_c: number, length: number) => ({
        duration: length / 8000,
        getChannelData: () => new Float32Array(length),
      }),
    };
    const b = webAudioBackend(() => ctx as unknown as AudioContext);
    expect(b.state()).toBe("none");
    b.unlock();
    expect(b.state()).toBe("running");
    for (const key of SYNTH_KEYS) expect(() => b.play(key), key).not.toThrow();
    expect(() => b.play("no-such-sound")).not.toThrow();
  });
});
