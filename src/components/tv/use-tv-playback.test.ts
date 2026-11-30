import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RoomError, type RoomSnapshot } from "@/lib/room/types";
import {
  midnightFlag,
  RETRY_DELAYS_MS,
  RETRY_EVERY_MS,
  shouldAutoStart,
  tvPhase,
  useTvPlayback,
} from "./use-tv-playback";

function snap(over: Partial<RoomSnapshot["room"]> = {}, queued = 0, role = "tv"): RoomSnapshot {
  return {
    room: {
      id: "r",
      code: "ABCD",
      themeId: "classic",
      status: "open",
      locked: false,
      currentItemId: null,
      playback: "idle",
      restartNonce: 0,
      hostKeyRotatedAt: null,
      ...over,
    },
    me: { role } as RoomSnapshot["me"],
    participants: [],
    queue: Array.from({ length: queued }, (_, i) => ({
      id: `q${i}`,
      status: "queued",
    })) as RoomSnapshot["queue"],
    history: [],
  };
}

describe("tvPhase", () => {
  it("walks lobby, needs-start, interstitial, playing, idle, ended", () => {
    expect(tvPhase(null, false, null).kind).toBe("loading");
    expect(tvPhase(snap({ status: "lobby" }), true, null).kind).toBe("lobby");
    expect(tvPhase(snap(), false, null).kind).toBe("needs-start");
    expect(tvPhase(snap({ currentItemId: "a" }), true, null)).toEqual({
      kind: "interstitial",
      itemId: "a",
    });
    expect(tvPhase(snap({ currentItemId: "a" }), true, "a")).toEqual({
      kind: "playing",
      itemId: "a",
    });
    expect(tvPhase(snap({ currentItemId: "b" }), true, "a").kind).toBe("interstitial"); // a skip
    expect(tvPhase(snap(), true, "a").kind).toBe("idle");
    expect(tvPhase(snap({ status: "ended" }), false, null).kind).toBe("ended");
  });

  it("auto-starts only an open, idle room with songs, on the tv, after the click", () => {
    expect(shouldAutoStart(snap({}, 1), true)).toBe(true);
    expect(shouldAutoStart(snap({}, 1), false)).toBe(false);
    expect(shouldAutoStart(snap({}, 0), true)).toBe(false);
    expect(shouldAutoStart(snap({ status: "lobby" }, 1), true)).toBe(false);
    expect(shouldAutoStart(snap({ currentItemId: "x" }, 1), true)).toBe(false);
    expect(shouldAutoStart(snap({}, 1, "host"), true)).toBe(false);
  });

  it("sends the midnight flag only when allowed and a midnight song is waiting", () => {
    const withMidnight = snap({}, 2);
    withMidnight.queue[1].special = "midnight";
    expect(midnightFlag(withMidnight, true)).toBe(true);
    expect(midnightFlag(withMidnight, false)).toBe(false);
    // Nothing to allow: left out, so the call works on a database before 0016.
    expect(midnightFlag(snap({}, 2), true)).toBe(false);
    expect(midnightFlag(null, true)).toBe(false);
  });

  it("doesn't auto-start for a midnight song the server would pass over", () => {
    const onlyMidnight = snap({}, 1);
    onlyMidnight.queue[0].special = "midnight";
    expect(shouldAutoStart(onlyMidnight, true, false)).toBe(false);
    expect(shouldAutoStart(onlyMidnight, true, true)).toBe(true);
    const withOther = snap({}, 2);
    withOther.queue[0].special = "midnight";
    expect(shouldAutoStart(withOther, true, false)).toBe(true);
  });
});

describe("useTvPlayback", () => {
  it("advances once per item however often the player reports the end", async () => {
    const advanceQueue = vi.fn().mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useTvPlayback({
        snapshot: snap({ currentItemId: "a", playback: "playing" }),
        actions: { advanceQueue },
        unlocked: true,
        interstitialMs: 10,
      }),
    );
    act(() => {
      result.current.finish("a", "done");
      result.current.finish("a", "done");
      result.current.finish("a", "failed");
    });
    expect(advanceQueue).toHaveBeenCalledTimes(1);
    expect(advanceQueue).toHaveBeenCalledWith("a", "done", { allowMidnightSong: false });
  });

  it("shows the interstitial, then plays", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() =>
      useTvPlayback({
        snapshot: snap({ currentItemId: "a", playback: "playing" }),
        actions: { advanceQueue: vi.fn().mockResolvedValue(undefined) },
        unlocked: true,
        interstitialMs: 8000,
      }),
    );
    expect(result.current.phase.kind).toBe("interstitial");
    act(() => vi.advanceTimersByTime(8000));
    expect(result.current.phase.kind).toBe("playing");
    vi.useRealTimers();
  });

  it("starts the queue from idle exactly once while the call is in flight", () => {
    const advanceQueue = vi.fn(() => new Promise<void>(() => {}));
    const { rerender } = renderHook(
      ({ s }) =>
        useTvPlayback({
          snapshot: s,
          actions: { advanceQueue },
          unlocked: true,
          interstitialMs: 10,
        }),
      { initialProps: { s: snap({}, 2) } },
    );
    rerender({ s: snap({}, 3) });
    expect(advanceQueue).toHaveBeenCalledTimes(1);
    expect(advanceQueue).toHaveBeenCalledWith(null, "done", { allowMidnightSong: false });
  });

  it("retries a failed finish with backoff for any error but a final one", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi
      .fn()
      .mockRejectedValueOnce(new RoomError("unknown", "500"))
      .mockRejectedValueOnce(new RoomError("network"))
      .mockResolvedValue(undefined);
    const { result } = renderHook(() =>
      useTvPlayback({
        snapshot: snap({ currentItemId: "a", playback: "playing" }),
        actions: { advanceQueue },
        unlocked: true,
        interstitialMs: 10,
      }),
    );
    act(() => result.current.finish("a", "done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] + RETRY_DELAYS_MS[1] + 10);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("does not retry a final error", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi.fn().mockRejectedValue(new RoomError("room_ended"));
    const { result } = renderHook(() =>
      useTvPlayback({
        snapshot: snap({ currentItemId: "a", playback: "playing" }),
        actions: { advanceQueue },
        unlocked: true,
        interstitialMs: 10,
      }),
    );
    act(() => result.current.finish("a", "done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("clears its retry timers when the TV page goes away", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi.fn().mockRejectedValue(new RoomError("unknown"));
    const { result, unmount } = renderHook(() =>
      useTvPlayback({
        snapshot: snap({ currentItemId: "a", playback: "playing" }),
        actions: { advanceQueue },
        unlocked: true,
        interstitialMs: 10,
      }),
    );
    act(() => result.current.finish("a", "done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("retries starting from idle on a timer, without waiting for a new snapshot", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi
      .fn()
      .mockRejectedValueOnce(new RoomError("network"))
      .mockResolvedValue(undefined);
    renderHook(() =>
      useTvPlayback({
        snapshot: snap({}, 2),
        actions: { advanceQueue },
        unlocked: true,
        interstitialMs: 10,
      }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] + 10);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(2);
    expect(advanceQueue).toHaveBeenLastCalledWith(null, "done", { allowMidnightSong: false });
    vi.useRealTimers();
  });

  it("never gives up a finish while the item is current: after the backoff, every 30 s", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi.fn().mockRejectedValue(new RoomError("unknown", "500"));
    const { result } = renderHook(() =>
      useTvPlayback({
        snapshot: snap({ currentItemId: "a", playback: "playing" }),
        actions: { advanceQueue },
        unlocked: true,
        interstitialMs: 10,
      }),
    );
    act(() => result.current.finish("a", "done"));
    const backoff = RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(backoff + 10);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 1);
    // Ten minutes more: twenty more tries, still for the same item.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20 * RETRY_EVERY_MS);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(RETRY_DELAYS_MS.length + 21);
    expect(advanceQueue).toHaveBeenLastCalledWith("a", "done", { allowMidnightSong: false });
    vi.useRealTimers();
  });

  it("stops retrying once the item is no longer current (a host skipped it) or the room closed", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi.fn().mockRejectedValue(new RoomError("network"));
    const { result, rerender } = renderHook(
      ({ s }) =>
        useTvPlayback({
          snapshot: s,
          actions: { advanceQueue },
          unlocked: true,
          interstitialMs: 10,
        }),
      { initialProps: { s: snap({ currentItemId: "a", playback: "playing" }) } },
    );
    act(() => result.current.finish("a", "done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ s: snap({ currentItemId: "b", playback: "playing" }) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(1);

    // The same for an ended room.
    advanceQueue.mockClear();
    act(() => result.current.finish("b", "done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    rerender({ s: snap({ currentItemId: "b", status: "ended" }) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("retries a waiting finish at once when the connection is live again", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi
      .fn()
      .mockRejectedValueOnce(new RoomError("network"))
      .mockRejectedValueOnce(new RoomError("network"))
      .mockRejectedValueOnce(new RoomError("network"))
      .mockRejectedValueOnce(new RoomError("network"))
      .mockResolvedValue(undefined);
    const s = snap({ currentItemId: "a", playback: "playing" });
    const { result, rerender } = renderHook(
      ({ c }) =>
        useTvPlayback({
          snapshot: s,
          actions: { advanceQueue },
          unlocked: true,
          interstitialMs: 10,
          connection: c,
        }),
      { initialProps: { c: "live" as "live" | "reconnecting" } },
    );
    act(() => result.current.finish("a", "done"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(
        RETRY_DELAYS_MS[0] + RETRY_DELAYS_MS[1] + RETRY_DELAYS_MS[2] + 10,
      );
    });
    expect(advanceQueue).toHaveBeenCalledTimes(4); // the next try is 8 s away
    rerender({ c: "reconnecting" });
    rerender({ c: "live" });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(5);
    // Done: nothing more, even past the old timer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    expect(advanceQueue).toHaveBeenCalledTimes(5);
    vi.useRealTimers();
  });

  it("passes the midnight flag as it is when the call is made, retries included", async () => {
    vi.useFakeTimers();
    const advanceQueue = vi
      .fn()
      .mockRejectedValueOnce(new RoomError("network"))
      .mockResolvedValue(undefined);
    const s = snap({ currentItemId: "a", playback: "playing" }, 1);
    s.queue[0].special = "midnight";
    const { result, rerender } = renderHook(
      ({ allow }) =>
        useTvPlayback({
          snapshot: s,
          actions: { advanceQueue },
          unlocked: true,
          interstitialMs: 10,
          allowMidnightSong: allow,
        }),
      { initialProps: { allow: false } },
    );
    act(() => result.current.finish("a", "done"));
    expect(advanceQueue).toHaveBeenLastCalledWith("a", "done", { allowMidnightSong: false });
    rerender({ allow: true }); // the hold began while the call was failing
    await act(async () => {
      await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] + 10);
    });
    expect(advanceQueue).toHaveBeenLastCalledWith("a", "done", { allowMidnightSong: true });
    vi.useRealTimers();
  });
});
