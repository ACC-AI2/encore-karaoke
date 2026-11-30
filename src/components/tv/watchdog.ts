"use client";

import { useCallback, useEffect, useRef, useState } from "react";

/** Our own codes next to YouTube's (2, 5, 100, 101, 150, 153). */
export const PLAYER_ERRORS = {
  API_FAILED: -1, // the IFrame API script didn't load
  NOT_READY: -2, // the player didn't become ready in time
  STALLED: -3, // playing but not advancing, even after one reload
  MEDIA_FAILED: -4, // a library song's audio or CDG couldn't be fetched (missing, refused, expired, offline)
  DECODE_FAILED: -5, // a library song's audio or CDG was fetched but couldn't be decoded
  NOT_TRUSTED: -6, // this screen isn't allowed to play the household's files (Admin → Files)
} as const;

/** YouTube refused to play this video here (as opposed to "it didn't load"). */
export function isEmbedRefusal(code: number): boolean {
  return code === 100 || code === 101 || code === 150;
}

export interface WatchdogTimings {
  /** The player must become ready within this. */
  readyMs: number;
  /** Once the video has advanced, it may not freeze for longer than this. */
  stallMs: number;
  /**
   * Before it has advanced at all. Longer for YouTube, because it may run
   * pre-roll ads first, during which the song's own time stands still.
   */
  startMs: number;
}
export const DEFAULT_WATCHDOG: WatchdogTimings = {
  readyMs: 15_000,
  stallMs: 20_000,
  startMs: 60_000,
};
/** The household's own files: no adverts, so no long grace before the start. */
export const FILE_WATCHDOG: WatchdogTimings = {
  readyMs: 15_000,
  stallMs: 15_000,
  startMs: 15_000,
};

/**
 * Keeps the TV from sitting on a black or frozen player forever:
 * - not ready within `readyMs`: fail with NOT_READY;
 * - ready and unpaused, but time doesn't advance for `stallMs` (or `startMs`
 *   before it has started at all): reload once at the same point, and if it
 *   stalls again, fail with STALLED.
 * Paused time never counts, and neither does time while `holding` (the player
 * is waiting on someone, such as a click to allow sound). Returns the signals
 * the player feeds it.
 */
export function useWatchdog({
  playback,
  holding = false,
  timings,
  onFail,
  onReload,
}: {
  playback: "playing" | "paused" | "idle";
  holding?: boolean;
  timings: WatchdogTimings;
  onFail: (code: number, reason: string) => void;
  onReload: () => void;
}) {
  const ready = useRef(false);
  const lastTime = useRef(-1);
  const lastAdvance = useRef(0);
  const reloaded = useRef(false);
  const failed = useRef(false);
  const playbackRef = useRef(playback);
  const holdingRef = useRef(holding);
  const handlers = useRef({ onFail, onReload });
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    playbackRef.current = playback;
    holdingRef.current = holding;
    handlers.current = { onFail, onReload };
  });

  useEffect(() => {
    const fail = (code: number, reason: string) => {
      if (failed.current) return;
      failed.current = true;
      handlers.current.onFail(code, reason);
    };
    const notReady = setTimeout(() => {
      if (!ready.current) fail(PLAYER_ERRORS.NOT_READY, "the video didn't load");
    }, timings.readyMs);
    const check = setInterval(() => {
      const now = Date.now();
      if (!ready.current || failed.current) return;
      if (playbackRef.current !== "playing" || holdingRef.current) {
        lastAdvance.current = now; // paused or waiting time doesn't count
        return;
      }
      const started = lastTime.current > 0.5;
      if (now - lastAdvance.current < (started ? timings.stallMs : timings.startMs)) return;
      if (!reloaded.current) {
        reloaded.current = true;
        lastAdvance.current = now;
        setReloads((n) => n + 1);
        handlers.current.onReload();
      } else {
        fail(PLAYER_ERRORS.STALLED, "the video stopped and didn't recover");
      }
    }, 1000);
    return () => {
      clearTimeout(notReady);
      clearInterval(check);
    };
  }, [timings.readyMs, timings.stallMs, timings.startMs]);

  const markReady = useCallback(() => {
    ready.current = true;
    lastAdvance.current = Date.now();
  }, []);
  const markTime = useCallback((seconds: number) => {
    if (seconds !== lastTime.current) {
      lastTime.current = seconds;
      lastAdvance.current = Date.now();
    }
  }, []);
  const markFailed = useCallback(() => {
    failed.current = true;
  }, []);
  return { markReady, markTime, markFailed, reloads };
}
