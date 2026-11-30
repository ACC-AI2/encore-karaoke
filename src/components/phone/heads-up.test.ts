import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Participant, QueueItem, RoomSnapshot } from "@/lib/room/types";
import { HEADS_UP_SECONDS, headsUpPlan, headsUpTarget, headsUpText, useHeadsUp } from "./heads-up";

const T0 = Date.parse("2026-12-24T20:00:00Z");

function item(id: string, over: Partial<QueueItem> = {}, duration: number | null = 200): QueueItem {
  return {
    id,
    roomId: "r",
    song: {
      videoId: `v-${id}`,
      song: `Song ${id}`,
      artist: null,
      versionTags: [],
      rawTitle: "",
      channelId: null,
      channelTitle: null,
      durationSeconds: duration,
      language: "en",
      thumbnailUrl: null,
      source: "sync",
      starredChannel: false,
    },
    participantId: "other",
    singerName: "Nok",
    position: 1,
    status: "queued",
    createdAt: "",
    startedAt: null,
    crowdScore: null,
    ratingCount: 0,
    myRating: null,
    finishedAt: null,
    ratingOpen: false,
    singerParticipantId: null,
    special: null,
    ...over,
  };
}

const me: Participant = {
  id: "me",
  roomId: "r",
  userId: "u",
  displayName: "Ploy",
  avatar: "mic",
  colour: "#fff",
  role: "guest",
};

function snap(queue: QueueItem[]): RoomSnapshot {
  const playing = queue.find((q) => q.status === "playing");
  return {
    room: {
      id: "r",
      code: "ABCD",
      themeId: "classic",
      status: "open",
      locked: false,
      currentItemId: playing?.id ?? null,
      playback: playing ? "playing" : "idle",
      restartNonce: 0,
      hostKeyRotatedAt: null,
    },
    me,
    participants: [me],
    queue,
    history: [],
  };
}

const playing = (duration: number | null = 200, startedAt = T0) =>
  item("a", { status: "playing", startedAt: new Date(startedAt).toISOString() }, duration);
const mineNext = item("b", { participantId: "me", singerName: "Ploy" });

describe("headsUpPlan (injected clock)", () => {
  it("fires 30 s before the estimated end of the playing song", () => {
    const s = snap([playing(200), mineNext]);
    expect(headsUpTarget(s)).toEqual({ itemId: "b", endsAt: T0 + 200_000 });
    expect(headsUpPlan(s, T0)).toEqual({ kind: "fire", itemId: "b", delayMs: 170_000 });
    expect(headsUpPlan(s, T0 + 100_000)).toEqual({ kind: "fire", itemId: "b", delayMs: 70_000 });
  });

  it("fires at once when the phone opens inside the last 30 s, not after the estimated end", () => {
    const s = snap([playing(200), mineNext]);
    expect(headsUpPlan(s, T0 + 185_000)).toEqual({ kind: "fire", itemId: "b", delayMs: 0 });
    expect(headsUpPlan(s, T0 + 200_000)).toEqual({ kind: "none" });
    // A pause makes the real end later; the estimate doesn't know, so nothing fires late.
    expect(headsUpPlan(s, T0 + 260_000)).toEqual({ kind: "none" });
  });

  it("a song shorter than 30 s fires as it starts", () => {
    expect(headsUpPlan(snap([playing(20), mineNext]), T0)).toEqual({
      kind: "fire",
      itemId: "b",
      delayMs: 0,
    });
  });

  it("no known duration, no start time, or nothing playing: no heads-up (the up-next banner is the fallback)", () => {
    expect(headsUpPlan(snap([playing(null), mineNext]), T0)).toEqual({ kind: "none" });
    expect(headsUpPlan(snap([playing(0), mineNext]), T0)).toEqual({ kind: "none" });
    expect(
      headsUpPlan(snap([item("a", { status: "playing", startedAt: null }), mineNext]), T0),
    ).toEqual({ kind: "none" });
    expect(headsUpPlan(snap([mineNext]), T0)).toEqual({ kind: "none" });
  });

  it("for the singer's phone when the host queued the song for them, not the host's", () => {
    const forMe = item("b", {
      participantId: "host",
      singerParticipantId: "me",
      singerName: "Gran",
    });
    expect(headsUpPlan(snap([playing(200), forMe]), T0)).toEqual({
      kind: "fire",
      itemId: "b",
      delayMs: 170_000,
    });
    // Added from this phone for someone else in the room: their phone buzzes, not this one.
    const forNok = item("b", { participantId: "me", singerParticipantId: "nok" });
    expect(headsUpPlan(snap([playing(200), forNok]), T0)).toEqual({ kind: "none" });
  });

  it("only for the phone whose song is next", () => {
    const later = item("c", { participantId: "me" });
    expect(headsUpPlan(snap([playing(), item("b"), later]), T0)).toEqual({ kind: "none" });
    // My song playing now is not a heads-up either.
    const mine = item("a", {
      status: "playing",
      startedAt: new Date(T0).toISOString(),
      participantId: "me",
    });
    expect(headsUpPlan(snap([mine, item("b")]), T0)).toEqual({ kind: "none" });
  });

  it("never for an item already fired", () => {
    expect(headsUpPlan(snap([playing(), mineNext]), T0, new Set(["b"]))).toEqual({ kind: "none" });
  });
});

describe("headsUpText", () => {
  it("says about 30 seconds, rounded to fives, a few seconds near the end", () => {
    expect(headsUpText(HEADS_UP_SECONDS)).toBe("about 30 seconds");
    expect(headsUpText(29)).toBe("about 30 seconds");
    expect(headsUpText(17)).toBe("about 15 seconds");
    expect(headsUpText(9)).toBe("about 10 seconds");
    expect(headsUpText(3)).toBe("a few seconds");
  });
});

describe("useHeadsUp (fake timers)", () => {
  const vibrate = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    sessionStorage.clear();
    vibrate.mockReset();
    Object.defineProperty(navigator, "vibrate", { value: vibrate, configurable: true });
  });
  afterEach(() => vi.useRealTimers());

  it("buzzes once at the 30 s mark, through re-renders and snapshot refreshes", () => {
    const { result, rerender } = renderHook((s: RoomSnapshot) => useHeadsUp(s), {
      initialProps: snap([playing(200), mineNext]),
    });
    expect(result.current).toBeNull();
    act(() => vi.advanceTimersByTime(169_000));
    expect(result.current).toBeNull();
    expect(vibrate).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1_000));
    expect(result.current).toEqual({ itemId: "b", secondsLeft: 30 });
    expect(vibrate).toHaveBeenCalledTimes(1);

    // A fresh snapshot (new objects, same items) and more time: no second buzz.
    rerender(snap([playing(200), { ...mineNext }]));
    act(() => vi.advanceTimersByTime(20_000));
    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(result.current?.itemId).toBe("b");

    // My song starts: the heads-up is over.
    rerender(
      snap([{ ...mineNext, status: "playing", startedAt: new Date(Date.now()).toISOString() }]),
    );
    expect(result.current).toBeNull();
  });

  it("does not fire again after a remount (sessionStorage)", () => {
    const first = renderHook(() => useHeadsUp(snap([playing(200), mineNext])));
    act(() => vi.advanceTimersByTime(171_000));
    expect(vibrate).toHaveBeenCalledTimes(1);
    first.unmount();
    const second = renderHook(() => useHeadsUp(snap([playing(200), mineNext])));
    act(() => vi.advanceTimersByTime(60_000));
    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(second.result.current).toBeNull();
  });

  it("cancels when the queue changes before the mark", () => {
    const { rerender } = renderHook((s: RoomSnapshot) => useHeadsUp(s), {
      initialProps: snap([playing(200), mineNext]),
    });
    act(() => vi.advanceTimersByTime(100_000));
    // The host moved someone else ahead of me.
    rerender(snap([playing(200), item("x"), mineNext]));
    act(() => vi.advanceTimersByTime(100_000));
    expect(vibrate).not.toHaveBeenCalled();
  });

  it("re-times when the song restarts (a new startedAt)", () => {
    const { result, rerender } = renderHook((s: RoomSnapshot) => useHeadsUp(s), {
      initialProps: snap([playing(200), mineNext]),
    });
    act(() => vi.advanceTimersByTime(100_000));
    rerender(snap([playing(200, T0 + 100_000), mineNext]));
    act(() => vi.advanceTimersByTime(100_000));
    expect(vibrate).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(70_000));
    expect(vibrate).toHaveBeenCalledTimes(1);
    expect(result.current?.itemId).toBe("b");
  });

  it("no duration: never fires", () => {
    renderHook(() => useHeadsUp(snap([playing(null), mineNext])));
    act(() => vi.advanceTimersByTime(600_000));
    expect(vibrate).not.toHaveBeenCalled();
  });
});
