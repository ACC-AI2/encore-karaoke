"use client";

import { useEffect, useRef, useState } from "react";
import { DEFAULT_WATCHDOG, PLAYER_ERRORS, useWatchdog, type WatchdogTimings } from "./watchdog";
import { loadYouTubeApi, YT_ERRORS, type YTPlayer } from "./youtube-api";

export {
  DEFAULT_WATCHDOG,
  FILE_WATCHDOG,
  PLAYER_ERRORS,
  isEmbedRefusal,
  type WatchdogTimings,
} from "./watchdog";

/**
 * One song's player. The TV mounts a fresh player per queue item (keyed by
 * item id), so a player only ever plays one video. Nothing is drawn over it.
 */
export interface PlayerProps {
  videoId: string;
  title: string;
  /** Room playback: obey pause and resume. */
  playback: "playing" | "paused" | "idle";
  /** Bumped by "restart": seek to 0 when it changes after mount. */
  restartNonce: number;
  onEnded(): void;
  /** Removed, private, embedding refused, never loaded, or stalled. See PLAYER_ERRORS. */
  onError(code: number, reason: string): void;
  /** Elapsed seconds, about once a second while playing. */
  onProgress?(elapsed: number): void;
  /** Watchdog timings; the defaults suit a real TV. */
  watchdog?: WatchdogTimings;
}

export function YouTubePlayer(props: PlayerProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<YTPlayer | null>(null);
  const latest = useRef(props);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    latest.current = props;
  });

  const watchdog = useWatchdog({
    playback: props.playback,
    timings: props.watchdog ?? DEFAULT_WATCHDOG,
    onFail: (code, reason) => latest.current.onError(code, reason),
    onReload: () => {
      const p = playerRef.current;
      if (!p) return;
      const at = typeof p.getCurrentTime === "function" ? p.getCurrentTime() : 0;
      p.loadVideoById({ videoId: latest.current.videoId, startSeconds: at });
    },
  });
  const { markReady, markTime, markFailed } = watchdog;

  // Create the player once per mount.
  useEffect(() => {
    let cancelled = false;
    let progressTimer: ReturnType<typeof setInterval> | undefined;
    const host = hostRef.current;
    if (!host) return;
    const mountPoint = document.createElement("div");
    host.appendChild(mountPoint);

    loadYouTubeApi()
      .then((YT) => {
        if (cancelled) return;
        playerRef.current = new YT.Player(mountPoint, {
          videoId: latest.current.videoId,
          width: "100%",
          height: "100%",
          playerVars: {
            autoplay: latest.current.playback === "paused" ? 0 : 1,
            controls: 0,
            disablekb: 1,
            fs: 0,
            iv_load_policy: 3,
            playsinline: 1,
            rel: 0,
            origin: window.location.origin,
          },
          events: {
            onReady: (e) => {
              if (cancelled) return;
              markReady();
              setReady(true);
              if (latest.current.playback === "paused") e.target.pauseVideo();
              else e.target.playVideo();
            },
            onStateChange: (e) => {
              if (e.data === 0) {
                markFailed(); // finished: the watchdog has nothing left to do
                latest.current.onEnded();
              }
            },
            onError: (e) => {
              markFailed();
              latest.current.onError(e.data, YT_ERRORS[e.data] ?? `error ${e.data}`);
            },
          },
        });
        progressTimer = setInterval(() => {
          const p = playerRef.current;
          if (!p || typeof p.getCurrentTime !== "function") return;
          const t = p.getCurrentTime();
          markTime(t);
          if (p.getPlayerState?.() === 1) latest.current.onProgress?.(t);
        }, 1000);
      })
      .catch((err: Error) => {
        markFailed();
        latest.current.onError(PLAYER_ERRORS.API_FAILED, err.message);
      });

    return () => {
      cancelled = true;
      clearInterval(progressTimer);
      try {
        playerRef.current?.destroy();
      } catch {
        /* already gone */
      }
      playerRef.current = null;
      host.replaceChildren();
    };
  }, [markReady, markTime, markFailed]);

  useEffect(() => {
    const p = playerRef.current;
    if (!ready || !p) return;
    if (props.playback === "paused") p.pauseVideo();
    else if (props.playback === "playing") p.playVideo();
  }, [props.playback, ready]);

  const firstNonce = useRef(props.restartNonce);
  useEffect(() => {
    const p = playerRef.current;
    if (!ready || !p || props.restartNonce === firstNonce.current) return;
    firstNonce.current = props.restartNonce;
    p.seekTo(0, true);
    p.playVideo();
  }, [props.restartNonce, ready]);

  return (
    <div
      ref={hostRef}
      className="h-full w-full [&_iframe]:h-full [&_iframe]:w-full"
      data-testid="youtube-player"
      data-video-id={props.videoId}
      data-ready={ready}
      data-reloads={watchdog.reloads}
      title={props.title}
    />
  );
}

/**
 * TEST SEAM. Stands in for YouTube when the TV URL has `?player=fake`.
 * It "plays" for `fakeSeconds` of unpaused time, then calls onEnded, and obeys
 * pause, resume and restart like the real player. Comma-separated id lists:
 * `fakeFail` reports error 150; `fakeHang` never becomes ready; `fakeStall`
 * becomes ready but never advances. The last two exercise the watchdog.
 */
export function FakePlayer({
  seconds,
  failIds,
  hangIds = [],
  stallIds = [],
  ...props
}: PlayerProps & { seconds: number; failIds: string[]; hangIds?: string[]; stallIds?: string[] }) {
  const [elapsed, setElapsed] = useState(0);
  const latest = useRef(props);
  useEffect(() => {
    latest.current = props;
  });
  const hangs = hangIds.includes(props.videoId);
  const stalls = stallIds.includes(props.videoId);
  const fails = failIds.includes(props.videoId);

  const watchdog = useWatchdog({
    playback: props.playback,
    timings: props.watchdog ?? DEFAULT_WATCHDOG,
    onFail: (code, reason) => latest.current.onError(code, reason),
    onReload: () => {},
  });
  const { markReady, markTime, markFailed } = watchdog;

  useEffect(() => {
    if (!hangs) markReady();
  }, [hangs, markReady]);

  const firstNonce = useRef(props.restartNonce);
  useEffect(() => {
    if (props.restartNonce === firstNonce.current) return;
    firstNonce.current = props.restartNonce;
    const t = setTimeout(() => setElapsed(0), 0);
    return () => clearTimeout(t);
  }, [props.restartNonce]);

  useEffect(() => {
    if (!fails) return;
    const t = setTimeout(() => {
      markFailed();
      latest.current.onError(150, YT_ERRORS[150]);
    }, 300);
    return () => clearTimeout(t);
  }, [fails, markFailed]);

  const playing = props.playback === "playing" && !fails && !hangs && !stalls;
  const done = elapsed >= seconds;
  useEffect(() => {
    if (!playing || done) return;
    const step = 100;
    const t = setInterval(() => setElapsed((e) => Math.min(seconds, e + step / 1000)), step);
    return () => clearInterval(t);
  }, [playing, done, seconds]);

  useEffect(() => {
    if (!done) return;
    markFailed();
    latest.current.onEnded();
  }, [done, markFailed]);

  useEffect(() => {
    markTime(elapsed);
    latest.current.onProgress?.(elapsed);
  }, [elapsed, markTime]);

  const state = done
    ? "ended"
    : hangs
      ? "loading"
      : stalls
        ? "stalled"
        : props.playback === "paused"
          ? "paused"
          : "playing";
  return (
    <div
      data-testid="fake-player"
      data-video-id={props.videoId}
      data-state={state}
      data-reloads={watchdog.reloads}
      className="grid h-full w-full place-items-center bg-[#111] text-center text-white"
    >
      <div>
        <p className="text-[1.2em] opacity-70">Test player, no video</p>
        <p className="mt-[0.4em] text-[2em] font-bold">{props.title}</p>
        <p className="mt-[0.4em] text-[1.4em] tabular-nums">
          {state === "paused"
            ? "Paused"
            : state === "ended"
              ? "Ended"
              : state === "loading"
                ? "Loading"
                : state === "stalled"
                  ? "Stuck"
                  : "Playing"}{" "}
          {elapsed.toFixed(1)} / {seconds}s
        </p>
      </div>
    </div>
  );
}
