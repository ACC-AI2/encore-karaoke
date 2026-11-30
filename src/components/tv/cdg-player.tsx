"use client";

import { useEffect, useRef, useState } from "react";
import { CDG_SCREEN, createCdgDecoder, type CdgDecoder, type CdgFrame } from "@/lib/cdg/decoder";
import { cdgLayout, type CdgLayout } from "@/lib/cdg/layout";
import type { MediaUrls } from "@/lib/room/types";
import {
  audioFailure,
  cdgFailure,
  MediaTooLarge,
  mediaRequestFailure,
  readLimited,
  type MediaFailure,
} from "./cdg-media";
import { MEDIA_LIMITS } from "@/lib/library/limits";
import type { PlayerProps } from "./players";
import { FILE_WATCHDOG, PLAYER_ERRORS, useWatchdog } from "./watchdog";

export type CdgPlayerState =
  "loading" | "ready" | "playing" | "paused" | "blocked" | "ended" | "error";

export interface CdgPlayerProps extends PlayerProps {
  /** Fresh short-lived URLs for this song (the room's getMedia for this item). Called again for the one retry. */
  loadMedia(): Promise<MediaUrls>;
}

/** What the player does to the page; one per mount. */
interface Controller {
  applyPlayback(): void;
  restart(): void;
  startFromClick(): void;
  retryOrFail(failure: MediaFailure): void;
  failFromWatchdog(code: number, reason: string): void;
}

const { visible } = CDG_SCREEN;

function cssColour([r, g, b, a]: readonly number[]): string {
  return a === 0 ? "#000" : `rgb(${r} ${g} ${b})`;
}

/**
 * Plays one library (MP3+CDG) song: the MP3 in an `<audio>` element, the CD+G
 * graphics drawn on a canvas in step with `audio.currentTime`.
 *
 * Obeys the room like the YouTube player: pause and resume, restart, one
 * onEnded, onProgress about once a second, and onError (MEDIA_FAILED,
 * DECODE_FAILED, NOT_READY, STALLED). A failed load or a stall gets one retry
 * with fresh URLs from `loadMedia()`, carrying on from the same point.
 *
 * The picture is the 288 x 192 visible area at the largest whole-number scale
 * that fits (every CD+G pixel an even square of device pixels), centred, with
 * the letterbox in the disc's border colour. Black until the first graphics.
 *
 * For tests: `data-state`, `data-reloads`, and `data-frame` (repaints so far)
 * on the root; `data-scale`, `data-x`, `data-y` (device pixels) on the canvas,
 * so a test can read the CD+G pixel (vx, vy) at canvas
 * (x + vx * scale, y + vy * scale).
 */
export function CdgPlayer(props: CdgPlayerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const latest = useRef(props);
  const controller = useRef<Controller | null>(null);
  const [state, setState] = useState<CdgPlayerState>("loading");
  const [reloads, setReloads] = useState(0);

  useEffect(() => {
    latest.current = props;
  });

  const watchdog = useWatchdog({
    playback: props.playback,
    holding: state === "blocked",
    timings: props.watchdog ?? FILE_WATCHDOG,
    onFail: (code, reason) => controller.current?.failFromWatchdog(code, reason),
    onReload: () =>
      controller.current?.retryOrFail({
        code: PLAYER_ERRORS.STALLED,
        reason: "the song stopped and didn't recover",
        final: false,
      }),
  });
  const { markReady, markTime, markFailed } = watchdog;

  useEffect(() => {
    const root = rootRef.current;
    const canvas = canvasRef.current;
    const audio = audioRef.current;
    if (!root || !canvas || !audio) return;

    let disposed = false;
    let done = false; // ended or failed: nothing more to report
    let retried = false;
    let generation = 0;
    let fetchAbort: AbortController | null = null;
    let decoder: CdgDecoder | null = null;
    let audioReadyFor = 0; // the generation whose audio fired canplay
    let readyFor = 0; // the generation that finished loading
    let expectedSrc = "";
    let resumeAt = 0;
    let lastGoodTime = 0;
    let blocked = false;

    // ---- drawing
    const ctx = canvas.getContext("2d");
    const offscreen = document.createElement("canvas");
    offscreen.width = CDG_SCREEN.width;
    offscreen.height = CDG_SCREEN.height;
    const offCtx = offscreen.getContext("2d");
    let layout: CdgLayout | null = null;
    let layoutDirty = true;
    let lastFrame: CdgFrame | null = null;
    let repaints = 0;
    let raf = 0;
    root.dataset.frame = "0";

    const paint = () => {
      if (!ctx || !layout) return;
      if (canvas.width !== layout.canvasWidth) canvas.width = layout.canvasWidth;
      if (canvas.height !== layout.canvasHeight) canvas.height = layout.canvasHeight;
      ctx.imageSmoothingEnabled = false;
      const { x, y, width, height } = layout;
      ctx.fillStyle = lastFrame ? cssColour(lastFrame.border) : "#000";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      // Under the transparent colour, if the disc keys one: black, as on a player with no video.
      ctx.fillStyle = "#000";
      ctx.fillRect(x, y, width, height);
      if (lastFrame && offCtx) {
        offCtx.putImageData(lastFrame.image, 0, 0);
        ctx.drawImage(
          offscreen,
          visible.x,
          visible.y,
          visible.width,
          visible.height,
          x,
          y,
          width,
          height,
        );
        repaints += 1;
        root.dataset.frame = String(repaints);
      }
      // Where the picture is, written with the pixels it describes (never ahead of them).
      canvas.dataset.scale = String(layout.scale);
      canvas.dataset.x = String(layout.x);
      canvas.dataset.y = String(layout.y);
      layoutDirty = false;
    };

    const tick = () => {
      raf = requestAnimationFrame(tick);
      if (decoder && readyFor === generation && !done) {
        try {
          const frame = decoder.render(audio.currentTime);
          if (frame.changed) {
            lastFrame = frame;
            layoutDirty = true;
          }
        } catch (error) {
          decoder = null; // fetch and decode it afresh on the retry
          retryOrFail(cdgFailure(error));
          return;
        }
      }
      if (layoutDirty) paint();
    };

    const measure = (entry?: ResizeObserverEntry) => {
      const dpr = window.devicePixelRatio || 1;
      const css = { width: canvas.clientWidth, height: canvas.clientHeight };
      const exact = entry?.devicePixelContentBoxSize?.[0];
      // The exact device size avoids rounding blur, but only when it agrees with
      // CSS size x devicePixelRatio (emulated ratios, as in Playwright, report CSS pixels).
      const agrees =
        exact &&
        Math.abs(exact.inlineSize - css.width * dpr) <= 1 &&
        Math.abs(exact.blockSize - css.height * dpr) <= 1;
      const next = agrees
        ? cdgLayout({ width: exact.inlineSize, height: exact.blockSize }, 1)
        : cdgLayout(css, dpr);
      layout = next;
      layoutDirty = true;
      // Repaint now, not on the next animation frame: ResizeObserver callbacks run after
      // this frame's rAF and before the browser paints, so waiting would show one frame
      // of the old bitmap stretched to the new size.
      paint();
    };
    const resize = new ResizeObserver((entries) => measure(entries[entries.length - 1]));
    try {
      resize.observe(canvas, { box: "device-pixel-content-box" });
    } catch {
      resize.observe(canvas); // older browsers: CSS size times devicePixelRatio
    }
    measure();
    raf = requestAnimationFrame(tick);

    // ---- outcomes
    const fail = (code: number, reason: string) => {
      if (done || disposed) return;
      done = true;
      markFailed();
      fetchAbort?.abort();
      audio.pause();
      setState("error");
      latest.current.onError(code, reason);
    };

    const retryOrFail = (failure: MediaFailure): void => {
      if (done || disposed) return;
      if (failure.final || retried) {
        fail(failure.code, failure.reason);
        return;
      }
      retried = true;
      console.warn(`[encore] library song: ${failure.reason}; trying once more with fresh links`);
      resumeAt = lastGoodTime;
      setReloads((n) => n + 1);
      void load();
    };

    const play = () => {
      audio.play().then(
        () => {
          if (blocked) {
            blocked = false;
            setState(audio.paused ? "paused" : "playing");
          }
        },
        (error: DOMException) => {
          if (disposed || done) return;
          if (error?.name === "NotAllowedError") {
            blocked = true;
            setState("blocked");
          }
          // AbortError: a pause or a new source came first. Load failures arrive as `error` events.
        },
      );
    };

    const applyPlayback = () => {
      if (done || readyFor !== generation) return;
      const { playback } = latest.current;
      if (playback === "paused") {
        audio.pause();
        blocked = false;
        setState("paused");
      } else if (playback === "playing") {
        play();
      }
    };

    const becomeReady = (gen: number) => {
      if (gen !== generation || readyFor === gen || !decoder || audioReadyFor !== gen) return;
      readyFor = gen;
      if (resumeAt > 0) audio.currentTime = resumeAt;
      markReady();
      setState("ready");
      applyPlayback();
    };

    // ---- loading
    const load = async (): Promise<void> => {
      const gen = ++generation;
      fetchAbort?.abort();
      const abort = new AbortController();
      fetchAbort = abort;
      setState("loading");
      // Let go of the previous attempt's audio first, so its late events can't count against this one.
      expectedSrc = "";
      if (audio.hasAttribute("src")) {
        audio.removeAttribute("src");
        audio.load();
      }
      let urls: MediaUrls;
      try {
        urls = await latest.current.loadMedia();
      } catch (error) {
        if (gen === generation && !disposed) retryOrFail(mediaRequestFailure(error));
        return;
      }
      if (gen !== generation || disposed) return;
      // The audio starts loading while the CDG downloads.
      audio.src = urls.audioUrl;
      expectedSrc = audio.src;
      audio.load();
      if (!decoder) {
        try {
          const response = await fetch(urls.cdgUrl, { signal: abort.signal });
          if (response.status === 413) throw new MediaTooLarge(MEDIA_LIMITS.cdgBytes);
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const bytes = await readLimited(response, MEDIA_LIMITS.cdgBytes);
          if (gen !== generation || disposed) return;
          decoder = createCdgDecoder(bytes);
        } catch (error) {
          if (gen !== generation || disposed || abort.signal.aborted) return;
          retryOrFail(cdgFailure(error));
          return;
        }
      }
      becomeReady(gen);
    };

    // ---- audio events
    const onCanPlay = () => {
      if (audio.src !== expectedSrc || audioReadyFor === generation) return;
      audioReadyFor = generation;
      becomeReady(generation);
    };
    const onError = () => {
      if (disposed || done || !expectedSrc || audio.src !== expectedSrc) return;
      const failure = audioFailure(audio.error?.code, audio.error?.message);
      retryOrFail(failure);
    };
    const onEnded = () => {
      if (done || disposed) return;
      done = true;
      markFailed(); // finished: the watchdog has nothing left to do
      setState("ended");
      latest.current.onEnded();
    };
    const onPlaying = () => {
      if (done || readyFor !== generation) return;
      blocked = false;
      setState("playing");
    };
    const onPause = () => {
      if (done || readyFor !== generation || blocked || audio.ended) return;
      setState("paused");
    };
    const onTimeUpdate = () => {
      if (readyFor === generation) lastGoodTime = audio.currentTime;
    };
    audio.addEventListener("canplay", onCanPlay);
    audio.addEventListener("error", onError);
    audio.addEventListener("ended", onEnded);
    audio.addEventListener("playing", onPlaying);
    audio.addEventListener("pause", onPause);
    audio.addEventListener("timeupdate", onTimeUpdate);

    const progress = setInterval(() => {
      if (done || readyFor !== generation) return;
      const t = audio.currentTime;
      markTime(t);
      if (!audio.paused) latest.current.onProgress?.(t);
    }, 1000);

    controller.current = {
      applyPlayback,
      restart() {
        if (done || readyFor !== generation) return;
        audio.currentTime = 0;
        lastGoodTime = 0;
        if (latest.current.playback === "playing") play();
      },
      startFromClick: play,
      retryOrFail,
      failFromWatchdog(code, reason) {
        // The watchdog has already marked itself failed.
        if (done || disposed) return;
        done = true;
        fetchAbort?.abort();
        audio.pause();
        setState("error");
        latest.current.onError(code, reason);
      },
    };

    // Start on the next task, not now: React's development double mount
    // (StrictMode) unmounts at once, and this way that first mount never asks
    // the server for a media ticket it would throw away.
    const begin = setTimeout(() => void load(), 0);

    return () => {
      disposed = true;
      clearTimeout(begin);
      controller.current = null;
      cancelAnimationFrame(raf);
      clearInterval(progress);
      resize.disconnect();
      fetchAbort?.abort();
      audio.removeEventListener("canplay", onCanPlay);
      audio.removeEventListener("error", onError);
      audio.removeEventListener("ended", onEnded);
      audio.removeEventListener("playing", onPlaying);
      audio.removeEventListener("pause", onPause);
      audio.removeEventListener("timeupdate", onTimeUpdate);
      audio.pause();
      audio.removeAttribute("src");
      audio.load(); // let go of the stream
      offscreen.width = 0;
      offscreen.height = 0;
    };
  }, [markReady, markTime, markFailed]);

  // Room playback: pause and resume.
  useEffect(() => {
    controller.current?.applyPlayback();
  }, [props.playback]);

  // Restart: back to 0 when the nonce changes after mount.
  const firstNonce = useRef(props.restartNonce);
  useEffect(() => {
    if (props.restartNonce === firstNonce.current) return;
    firstNonce.current = props.restartNonce;
    controller.current?.restart();
  }, [props.restartNonce]);

  return (
    <div
      ref={rootRef}
      className="relative h-full w-full bg-black"
      data-testid="cdg-player"
      data-video-id={props.videoId}
      data-state={state}
      data-reloads={reloads}
    >
      <canvas
        ref={canvasRef}
        role="img"
        aria-label={`Lyrics for ${props.title}`}
        className="block h-full w-full [image-rendering:pixelated]"
        data-testid="cdg-canvas"
      />
      <audio ref={audioRef} preload="auto" hidden />
      {state === "blocked" && (
        <div className="absolute inset-0 grid place-items-center bg-black/70">
          <button
            type="button"
            autoFocus
            onClick={() => controller.current?.startFromClick()}
            className="rounded-[0.6em] bg-accent px-[1.4em] py-[0.7em] text-[2em] font-bold text-on-accent outline-offset-[0.2em] focus-visible:outline-[0.15em] focus-visible:outline-spotlight"
            data-testid="cdg-start-sound"
          >
            Click to start the sound
          </button>
        </div>
      )}
    </div>
  );
}
