"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toRoomError } from "@/lib/room/errors";
import type {
  AdvanceOutcome,
  ConnectionState,
  RoomActions,
  RoomErrorCode,
  RoomSnapshot,
} from "@/lib/room/types";

/** Errors that retrying can't fix: the room is gone or this screen isn't its TV. */
const FINAL_ERRORS: RoomErrorCode[] = ["room_ended", "not_allowed", "not_joined"];
const isFinal = (error: unknown) => FINAL_ERRORS.includes(toRoomError(error).code);

/**
 * Backoff for retries: quick at first, then every 30 seconds for as long as
 * the call still matters (the song is still current, the room still open).
 */
export const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 15_000, 30_000];
export const RETRY_EVERY_MS = 30_000;
export function retryDelay(attempt: number): number {
  return RETRY_DELAYS_MS[attempt] ?? RETRY_EVERY_MS;
}

export type TvPhase =
  | { kind: "loading" }
  | { kind: "lobby" }
  | { kind: "needs-start" }
  | { kind: "interstitial"; itemId: string }
  | { kind: "playing"; itemId: string }
  | { kind: "idle" }
  | { kind: "ended" };

/**
 * What the TV shows. Pure, so it is unit-tested.
 * - `unlocked`: someone clicked on this page load (browsers need that for sound).
 * - `introDoneFor`: the item whose interstitial has finished.
 */
export function tvPhase(
  snapshot: RoomSnapshot | null,
  unlocked: boolean,
  introDoneFor: string | null,
): TvPhase {
  if (!snapshot) return { kind: "loading" };
  const { room } = snapshot;
  if (room.status === "ended") return { kind: "ended" };
  if (room.status === "lobby") return { kind: "lobby" };
  if (!unlocked) return { kind: "needs-start" };
  const current = room.currentItemId;
  if (current && introDoneFor !== current) return { kind: "interstitial", itemId: current };
  if (current) return { kind: "playing", itemId: current };
  return { kind: "idle" };
}

/**
 * Should the TV start the next song from an idle room? Only when a waiting
 * song can start: the server passes over the midnight song unless the TV
 * allows it (0016), so asking with only that one waiting would change nothing.
 */
export function shouldAutoStart(
  snapshot: RoomSnapshot | null,
  unlocked: boolean,
  allowMidnightSong = true,
): boolean {
  if (!snapshot || !unlocked) return false;
  const { room } = snapshot;
  return (
    snapshot.me.role === "tv" &&
    room.status === "open" &&
    room.currentItemId === null &&
    snapshot.queue.some(
      (i) => i.status === "queued" && (allowMidnightSong || i.special !== "midnight"),
    )
  );
}

/**
 * The advanceQueue flag to send: allowed, and only when a midnight song is
 * waiting (otherwise it changes nothing). Sent so sparingly that an app built
 * with 0016 still advances on a database without it, except with a midnight
 * song waiting (the Supabase client leaves out a false flag).
 */
export function midnightFlag(snapshot: RoomSnapshot | null, allowed: boolean): boolean {
  return (
    allowed && !!snapshot?.queue.some((i) => i.status === "queued" && i.special === "midnight")
  );
}

/**
 * The TV's playback loop (docs/ARCHITECTURE.md "Playback loop"):
 * - starts the queue when the room is open and idle,
 * - shows the interstitial for each new current item, then plays it,
 * - on end or error, advances exactly once per item (a stale or repeated
 *   call is also a no-op on the server, so this is belt and braces).
 */
export function useTvPlayback({
  snapshot,
  actions,
  unlocked,
  interstitialMs,
  onAdvance,
  holdStart = false,
  allowMidnightSong = true,
  connection = "live",
}: {
  snapshot: RoomSnapshot | null;
  actions: Pick<RoomActions, "advanceQueue">;
  unlocked: boolean;
  interstitialMs: number;
  onAdvance?: (outcome: AdvanceOutcome) => void;
  /** Don't start a song from an idle room just now (New Year: the midnight song is moving up). */
  holdStart?: boolean;
  /** The midnight song may start (src/themes/midnight.ts midnightSongAllowed); passed to advanceQueue. */
  allowMidnightSong?: boolean;
  /** The room's connection: a failed finish is retried at once when it is live again. */
  connection?: ConnectionState;
}) {
  const [introDoneFor, setIntroDoneFor] = useState<string | null>(null);
  const advanced = useRef(new Set<string>());
  const starting = useRef(false);
  const current = snapshot?.room.currentItemId ?? null;
  const autoStart = shouldAutoStart(snapshot, unlocked, allowMidnightSong) && !holdStart;

  // What the retries read when they fire (the render that scheduled them is old by then).
  const live = useRef({ snapshot, allowMidnightSong });
  useEffect(() => {
    live.current = { snapshot, allowMidnightSong };
  }, [snapshot, allowMidnightSong]);

  // Every retry timer, so none outlives the TV page.
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const later = useCallback((fn: () => void, ms: number) => {
    const t = setTimeout(() => {
      timers.current.delete(t);
      fn();
    }, ms);
    timers.current.add(t);
    return t;
  }, []);
  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const t of pending) clearTimeout(t);
      pending.clear();
    };
  }, []);

  // Start from idle. A failed call is retried on a timer: the room may not
  // change again for a while, so waiting for the next snapshot could strand it.
  const [startTick, setStartTick] = useState(0);
  const startAttempts = useRef(0);
  useEffect(() => {
    if (!autoStart) {
      startAttempts.current = 0;
      return;
    }
    if (starting.current) return;
    starting.current = true;
    actions
      .advanceQueue(null, "done", { allowMidnightSong: midnightFlag(snapshot, allowMidnightSong) })
      .then(
        () => {
          startAttempts.current = 0;
        },
        (error) => {
          if (isFinal(error)) return;
          later(() => setStartTick((n) => n + 1), retryDelay(startAttempts.current++));
        },
      )
      .finally(() => {
        starting.current = false;
      });
  }, [autoStart, actions, snapshot, startTick, later, allowMidnightSong]);

  const phase = tvPhase(snapshot, unlocked, introDoneFor);
  const inIntro = phase.kind === "interstitial";

  useEffect(() => {
    if (!inIntro || !current) return;
    const timer = setTimeout(() => setIntroDoneFor(current), interstitialMs);
    return () => clearTimeout(timer);
  }, [inIntro, current, interstitialMs]);

  /**
   * The finish being retried, if any: one at a time (only the current item is
   * ever finished). `timer` is the scheduled retry; `inFlight` a call on its way.
   */
  const retrying = useRef<{
    itemId: string;
    outcome: AdvanceOutcome;
    attempt: number;
    timer: ReturnType<typeof setTimeout> | null;
    inFlight: boolean;
  } | null>(null);

  /** Is `itemId` still worth finishing: the current item of an open room? */
  const stillCurrent = useCallback((itemId: string) => {
    const s = live.current.snapshot;
    return !!s && s.room.status === "open" && s.room.currentItemId === itemId;
  }, []);

  /** Send the waiting finish now (unless one is on its way); on failure, schedule the next try. */
  const attempt = useCallback(() => {
    const send = () => {
      const r = retrying.current;
      if (!r || r.inFlight) return;
      if (r.timer) {
        clearTimeout(r.timer);
        timers.current.delete(r.timer);
        r.timer = null;
      }
      r.inFlight = true;
      actions
        .advanceQueue(r.itemId, r.outcome, {
          allowMidnightSong: midnightFlag(live.current.snapshot, live.current.allowMidnightSong),
        })
        .then(
          () => {
            if (retrying.current === r) retrying.current = null;
          },
          (error) => {
            r.inFlight = false;
            if (retrying.current !== r) return;
            if (isFinal(error)) {
              retrying.current = null;
              return;
            }
            r.timer = later(() => {
              r.timer = null;
              if (retrying.current !== r) return;
              // The host skipped it, the room ended: nothing left to finish.
              if (!stillCurrent(r.itemId)) {
                retrying.current = null;
                return;
              }
              send();
            }, retryDelay(r.attempt++));
          },
        );
    };
    send();
  }, [actions, later, stillCurrent]);

  /**
   * Finish an item exactly once. Any error except a final one is retried: with
   * backoff, then every 30 seconds for as long as the item is still the
   * current item and the room is open, and at once when the connection comes
   * back (a dropped connection, a 500, a statement timeout must never leave the
   * TV on a finished song; the players' watchdogs are done once it has ended).
   */
  const finish = useCallback(
    (itemId: string, outcome: AdvanceOutcome) => {
      if (advanced.current.has(itemId)) return;
      advanced.current.add(itemId);
      onAdvance?.(outcome);
      const old = retrying.current;
      if (old?.timer) {
        clearTimeout(old.timer);
        timers.current.delete(old.timer);
      }
      retrying.current = { itemId, outcome, attempt: 0, timer: null, inFlight: false };
      attempt();
    },
    [onAdvance, attempt],
  );

  // Back online: retry a waiting finish now rather than at its next timer.
  const wasLive = useRef(connection === "live");
  useEffect(() => {
    const isLive = connection === "live";
    if (isLive && !wasLive.current) {
      const r = retrying.current;
      if (r && !r.inFlight) {
        if (stillCurrent(r.itemId)) attempt();
        else retrying.current = null;
      }
    }
    wasLive.current = isLive;
  }, [connection, attempt, stillCurrent]);

  return { phase, finish };
}
