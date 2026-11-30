/**
 * The TV's whole New Year night (useTvLoop: playback + midnight) against a fake
 * room that follows the server's rules (0016: the midnight song is passed over
 * unless advanceQueue allows it), on a fake clock.
 */
import { act, renderHook } from "@testing-library/react";
import { useEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdvanceOptions, QueueItem, RoomSnapshot } from "@/lib/room/types";
import { getTheme } from "@/themes";
import { __resetClockForTests } from "@/themes/clock";
import { useTvLoop } from "./use-tv-loop";

const at = (h: number, m: number, s = 0) => new Date(2026, 11, 31, h, m, s);

class FakeRoom {
  themeId = "new-year";
  currentItemId: string | null = null;
  playback: "idle" | "playing" | "paused" = "idle";
  items: QueueItem[] = [];
  private listeners = new Set<() => void>();
  private n = 0;

  add(id: string, special: QueueItem["special"] = null, seconds = 200) {
    this.items.push({
      id,
      status: "queued",
      special,
      position: ++this.n,
      singerName: "Nok",
      participantId: "p-guest",
      singerParticipantId: null,
      song: { videoId: id, song: `Song ${id}`, durationSeconds: seconds },
    } as unknown as QueueItem);
    this.changed();
  }
  /** Start one as the current song (the party was already going). */
  play(id: string) {
    const item = this.items.find((i) => i.id === id)!;
    item.status = "playing";
    this.currentItemId = id;
    this.playback = "playing";
    this.changed();
  }
  setTheme(themeId: string) {
    this.themeId = themeId;
    this.changed();
  }
  status(id: string) {
    return this.items.find((i) => i.id === id)?.status;
  }

  snapshot(): RoomSnapshot {
    const queue = [
      ...this.items.filter((i) => i.status === "playing"),
      ...this.items.filter((i) => i.status === "queued").sort((a, b) => a.position - b.position),
    ].map((i) => ({ ...i }));
    return {
      room: {
        id: "room-1",
        code: "ABCD",
        themeId: this.themeId,
        status: "open",
        locked: false,
        currentItemId: this.currentItemId,
        playback: this.playback,
        restartNonce: 0,
        hostKeyRotatedAt: null,
      },
      me: { id: "p-tv", role: "tv" } as RoomSnapshot["me"],
      participants: [],
      queue,
      history: this.items.filter((i) => ["done", "skipped", "failed"].includes(i.status)),
    };
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }
  private changed() {
    this.listeners.forEach((fn) => fn());
  }

  actions = {
    advanceQueue: vi.fn(
      async (expected: string | null, outcome: "done" | "failed", options?: AdvanceOptions) => {
        if (this.currentItemId !== expected) return;
        const cur = this.items.find((i) => i.id === expected);
        if (cur) cur.status = outcome;
        const next = this.items
          .filter(
            (i) =>
              i.status === "queued" && (options?.allowMidnightSong || i.special !== "midnight"),
          )
          .sort((a, b) => a.position - b.position)[0];
        if (next) {
          next.status = "playing";
          this.currentItemId = next.id;
          this.playback = "playing";
        } else {
          this.currentItemId = null;
          this.playback = "idle";
        }
        this.changed(); // the server touches the room on every call
      },
    ),
    setPlayback: vi.fn(async (state: "playing" | "paused") => {
      if (this.currentItemId) this.playback = state;
      this.changed();
    }),
    moveInQueue: vi.fn(async (id: string, before: string | null) => {
      const waiting = this.items
        .filter((i) => i.status === "queued" && i.id !== id)
        .sort((a, b) => a.position - b.position);
      const item = this.items.find((i) => i.id === id)!;
      const idx = before ? waiting.findIndex((i) => i.id === before) : waiting.length;
      waiting.splice(idx, 0, item);
      waiting.forEach((i, k) => (i.position = k + 1));
      this.changed();
    }),
  };
}

function tv(room: FakeRoom) {
  return renderHook(() => {
    const [snapshot, setSnapshot] = useState(() => room.snapshot());
    useEffect(() => room.subscribe(() => setSnapshot(room.snapshot())), []);
    return useTvLoop({
      snapshot,
      actions: room.actions,
      theme: getTheme(snapshot.room.themeId),
      unlocked: true,
      interstitialMs: 1000,
    });
  });
}

const wait = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
/** Jump the clock (nothing in between matters), then let the TV tick. */
const jump = async (to: Date) => {
  vi.setSystemTime(to);
  await wait(31_000);
};

beforeEach(() => {
  vi.useFakeTimers({ now: at(21, 30) });
  __resetClockForTests(0);
  window.localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  __resetClockForTests(null);
});

describe("the TV's New Year night with the server keeping the midnight song back", () => {
  it("21:30, A ends with only the midnight song waiting: nothing plays, and the TV doesn't keep asking", async () => {
    const room = new FakeRoom();
    room.add("a");
    room.add("m", "midnight");
    room.play("a");
    const { result } = tv(room);
    await wait(1000);
    act(() => result.current.finish("a", "done"));
    await wait(10 * 60_000);
    expect(room.actions.advanceQueue).toHaveBeenCalledTimes(1);
    expect(room.actions.advanceQueue).toHaveBeenCalledWith("a", "done", {
      allowMidnightSong: false,
    });
    expect(room.currentItemId).toBeNull();
    expect(room.status("m")).toBe("queued");
    expect(room.actions.moveInQueue).not.toHaveBeenCalled();
  });

  it("21:30 with [midnight, X] waiting: X plays next, nothing is moved, the midnight song keeps its place", async () => {
    const room = new FakeRoom();
    room.add("a");
    room.add("m", "midnight");
    room.add("x");
    room.play("a");
    const { result } = tv(room);
    await wait(1000);
    act(() => result.current.finish("a", "done"));
    await wait(5000);
    expect(room.currentItemId).toBe("x");
    expect(room.status("m")).toBe("queued");
    expect(room.actions.moveInQueue).not.toHaveBeenCalled();
  });

  it("an idle room with only the midnight song: idle all evening, then held from 23:57, plays first after the moment", async () => {
    const room = new FakeRoom();
    room.add("m", "midnight");
    const { result } = tv(room);
    await wait(60_000);
    expect(room.actions.advanceQueue).not.toHaveBeenCalled();
    // A guest adds a song during the evening: it plays; the midnight song waits.
    room.add("x");
    await wait(1000);
    expect(room.currentItemId).toBe("x");
    act(() => result.current.finish("x", "done"));
    await wait(1000);
    expect(room.currentItemId).toBeNull();

    await jump(at(23, 57, 0));
    room.add("y"); // added in the hold, behind the midnight song
    await wait(2000);
    expect(room.currentItemId).toBe("m");
    expect(room.actions.advanceQueue).toHaveBeenLastCalledWith(null, "done", {
      allowMidnightSong: true,
    });
    expect(room.playback).toBe("paused"); // held for midnight
    expect(result.current.midnight?.screen).toBe("hold");

    await jump(at(23, 59, 0)); // the tick lands at 23:59:31
    expect(result.current.midnight?.screen).toBe("countdown");
    expect(room.playback).toBe("paused");
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 5));
    await wait(1000);
    expect(result.current.midnight?.screen).toBe("moment");
    expect(room.playback).toBe("paused");
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 31));
    await wait(1000);
    expect(room.currentItemId).toBe("m");
    expect(room.playback).toBe("playing");
    expect(room.status("y")).toBe("queued");
  });

  it("[X playing, midnight waiting behind Y] at the hold: the midnight song moves up and plays first after the moment", async () => {
    const room = new FakeRoom();
    room.add("x", null, 600);
    room.add("y");
    room.add("m", "midnight");
    room.play("x");
    vi.setSystemTime(at(23, 56, 50));
    const { result } = tv(room);
    await wait(1000);
    await jump(at(23, 57, 5));
    expect(room.actions.moveInQueue).toHaveBeenCalledWith("m", "y");
    await jump(at(23, 59, 30)); // the countdown pauses X
    expect(room.playback).toBe("paused");
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 31));
    await wait(1000);
    expect(room.playback).toBe("playing"); // X resumes and finishes...
    act(() => result.current.finish("x", "done"));
    await wait(1000);
    expect(room.currentItemId).toBe("m"); // ...then the midnight song, before Y
    expect(room.playback).toBe("playing");
  });

  it("several midnight songs: none before the hold; after midnight they play in queue order", async () => {
    const room = new FakeRoom();
    room.add("m1", "midnight");
    room.add("x");
    room.add("m2", "midnight");
    const { result } = tv(room);
    await wait(1000);
    expect(room.currentItemId).toBe("x");
    act(() => result.current.finish("x", "done"));
    await wait(60_000);
    expect(room.currentItemId).toBeNull();
    await jump(at(23, 57, 0));
    await wait(1000);
    expect(room.currentItemId).toBe("m1");
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 31));
    await wait(1000);
    expect(room.playback).toBe("playing");
    act(() => result.current.finish("m1", "done"));
    await wait(1000);
    expect(room.currentItemId).toBe("m2");
    expect(room.playback).toBe("playing");
  });

  it("a room opened after midnight plays a marked song in its turn", async () => {
    vi.setSystemTime(new Date(2027, 0, 1, 0, 10));
    const room = new FakeRoom();
    room.add("m", "midnight");
    tv(room);
    await wait(1000);
    expect(room.currentItemId).toBe("m");
    expect(room.playback).toBe("playing");
    expect(room.actions.setPlayback).not.toHaveBeenCalled();
  });

  it("the theme changed away from New Year during the evening: the marked song plays at once", async () => {
    const room = new FakeRoom();
    room.add("m", "midnight");
    tv(room);
    await wait(60_000);
    expect(room.currentItemId).toBeNull();
    act(() => room.setTheme("classic"));
    await wait(1000);
    expect(room.currentItemId).toBe("m");
    expect(room.playback).toBe("playing");
  });

  it("the theme changed away during the hold: the hold is released and the held song resumes", async () => {
    vi.setSystemTime(at(23, 57, 30));
    const room = new FakeRoom();
    room.add("b", null, 300);
    tv(room);
    await wait(2000);
    expect(room.currentItemId).toBe("b");
    expect(room.playback).toBe("paused"); // it wouldn't finish before the countdown
    act(() => room.setTheme("classic"));
    await wait(1000);
    expect(room.playback).toBe("playing");
    await jump(at(23, 59, 30));
    expect(room.playback).toBe("playing"); // no countdown on another theme
  });

  it("ticks slowly all evening: about twice a minute, not four times a second", async () => {
    const room = new FakeRoom();
    room.add("a");
    room.play("a");
    let renders = 0;
    renderHook(() => {
      renders++;
      const [snapshot] = useState(() => room.snapshot());
      return useTvLoop({
        snapshot,
        actions: room.actions,
        theme: getTheme("new-year"),
        unlocked: true,
        interstitialMs: 1000,
      });
    });
    const before = renders;
    await wait(10 * 60_000);
    expect(renders - before).toBeLessThan(60); // 4 a second would be 2,400
  });
});
