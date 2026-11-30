/**
 * The midnight hook's own duties: its memory survives a TV reload (per room
 * and New Year), a failed resume is sent again every 3 seconds, resumes wait
 * for the sound click, and it ticks slowly until the last few minutes.
 */
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QueueItem, RoomSnapshot } from "@/lib/room/types";
import { getTheme } from "@/themes";
import { __resetClockForTests } from "@/themes/clock";
import { NO_MEMORY } from "@/themes/midnight";
import {
  FAST_TICK_MS,
  loadMemory,
  memoryKey,
  nextTickMs,
  saveMemory,
  SLOW_TICK_MS,
  useMidnight,
} from "./use-midnight";

const MIDNIGHT = new Date(2027, 0, 1).getTime();
const at = (h: number, m: number, s = 0) => new Date(2026, 11, 31, h, m, s).getTime();

function snap(playback: "playing" | "paused"): RoomSnapshot {
  return {
    room: {
      id: "room-1",
      code: "ABCD",
      themeId: "new-year",
      status: "open",
      locked: false,
      currentItemId: "long",
      playback,
      restartNonce: 0,
      hostKeyRotatedAt: null,
    },
    me: { id: "p-tv", role: "tv" } as RoomSnapshot["me"],
    participants: [],
    queue: [
      {
        id: "long",
        status: "playing",
        special: null,
        song: { durationSeconds: 600 },
      } as unknown as QueueItem,
    ],
    history: [],
  };
}

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  vi.useFakeTimers({ now: at(23, 59, 30) });
  __resetClockForTests(0);
  window.localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  __resetClockForTests(null);
});

describe("the pace", () => {
  it("slow all evening (never sleeping into the last five minutes), fast from 23:55 to just after the moment", () => {
    expect(nextTickMs(at(21, 0), true, false)).toBe(SLOW_TICK_MS);
    expect(nextTickMs(at(23, 54, 50), true, false)).toBe(10_000);
    expect(nextTickMs(at(23, 55), true, false)).toBe(FAST_TICK_MS);
    expect(nextTickMs(MIDNIGHT + 20_000, true, false)).toBe(FAST_TICK_MS);
    expect(nextTickMs(MIDNIGHT + 40_000, true, false)).toBe(SLOW_TICK_MS);
    expect(nextTickMs(new Date(2026, 11, 20).getTime(), true, false)).toBe(SLOW_TICK_MS);
    expect(nextTickMs(at(23, 58), false, false)).toBe(SLOW_TICK_MS);
    // Work to finish (a resume to see through): fast, whatever the time or theme.
    expect(nextTickMs(at(21, 0), false, true)).toBe(FAST_TICK_MS);
  });
});

describe("the memory", () => {
  it("is kept per room and New Year, and forgotten when there's nothing left to do", () => {
    expect(memoryKey("r", at(21, 0))).toBe("encore-midnight:r:2027");
    expect(memoryKey("r", MIDNIGHT + 60_000)).toBe("encore-midnight:r:2027");
    expect(memoryKey("r", new Date(2026, 5, 1).getTime())).toBeNull();
    const mem = { ...NO_MEMORY, midnight: MIDNIGHT, pausedId: "long", lastCurrent: "long" };
    saveMemory("r", at(23, 59), mem);
    expect(loadMemory("r", MIDNIGHT + 60_000)).toEqual({ ...mem, lastCurrent: undefined });
    expect(loadMemory("other", MIDNIGHT + 60_000)).toEqual(NO_MEMORY);
    saveMemory("r", MIDNIGHT + 60_000, NO_MEMORY);
    expect(window.localStorage.getItem("encore-midnight:r:2027")).toBeNull();
  });

  it("ignores junk in storage", () => {
    window.localStorage.setItem("encore-midnight:r:2027", '{"heldId": 5, "midnight": "x"}');
    expect(loadMemory("r", at(23, 0))).toEqual(NO_MEMORY);
    window.localStorage.setItem("encore-midnight:r:2027", "not json");
    expect(loadMemory("r", at(23, 0))).toEqual(NO_MEMORY);
  });
});

describe("useMidnight", () => {
  function mount(snapshot: RoomSnapshot, unlocked = true) {
    const setPlayback = vi.fn().mockResolvedValue(undefined);
    const actions = { setPlayback, moveInQueue: vi.fn().mockResolvedValue(undefined) };
    const view = renderHook(
      ({ s, u }) =>
        useMidnight({
          snapshot: s,
          actions,
          theme: getTheme("new-year"),
          interstitialMs: 1000,
          unlocked: u,
        }),
      { initialProps: { s: snapshot, u: unlocked } },
    );
    return { ...view, setPlayback };
  }

  it("a TV reloaded after 00:00:30 still resumes the song it paused for the countdown", async () => {
    const first = mount(snap("playing"));
    await wait(500);
    expect(first.setPlayback).toHaveBeenCalledWith("paused");
    first.unmount(); // the tab reloads...
    vi.setSystemTime(MIDNIGHT + 5 * 60_000); // ...and comes back at 00:05
    const second = mount(snap("paused"));
    await wait(500);
    expect(second.setPlayback).toHaveBeenCalledWith("playing");
  });

  it("resends a failed resume every 3 seconds until the room shows it playing, then stops", async () => {
    const view = mount(snap("playing"));
    await wait(500);
    vi.setSystemTime(MIDNIGHT + 31_000);
    view.rerender({ s: snap("paused"), u: true });
    await wait(500);
    expect(view.setPlayback).toHaveBeenLastCalledWith("playing");
    const sends = () => view.setPlayback.mock.calls.filter((c) => c[0] === "playing").length;
    expect(sends()).toBe(1);
    await wait(3100);
    expect(sends()).toBe(2); // still paused: again
    view.rerender({ s: snap("playing"), u: true });
    await wait(500);
    view.rerender({ s: snap("paused"), u: true }); // a host pauses on purpose
    await wait(10_000);
    expect(sends()).toBe(2);
  });

  it("holds a resume until the sound click, so phones never show a song the TV can't play", async () => {
    window.localStorage.setItem(
      "encore-midnight:room-1:2027",
      JSON.stringify({ midnight: MIDNIGHT, pausedId: "long" }),
    );
    vi.setSystemTime(MIDNIGHT + 60_000);
    const view = mount(snap("paused"), false);
    await wait(5000);
    expect(view.setPlayback).not.toHaveBeenCalled();
    view.rerender({ s: snap("paused"), u: true });
    await wait(500);
    expect(view.setPlayback).toHaveBeenCalledWith("playing");
  });
});
