"use client";

import { useEffect, useRef, useSyncExternalStore } from "react";

const QUERY = "(prefers-reduced-motion: reduce)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(QUERY).matches,
    () => false,
  );
}

export interface LoopContext {
  ctx: CanvasRenderingContext2D;
  width: number;
  height: number;
  /** Seconds since the last frame (capped). */
  dt: number;
  /** Resolved theme colours. */
  colours: { bg: string; ink: string; accent: string; spotlight: string };
}

export interface CanvasScene {
  /** Called on start and after every resize. */
  init(c: LoopContext): void;
  frame(c: LoopContext): void;
  /** Drawn once instead of animating when reduced motion is on. */
  still(c: LoopContext): void;
}

const FPS = 30;

/**
 * Runs a canvas scene at up to 30 fps at CSS-pixel resolution (cheap on TV
 * browsers), pauses while the tab is hidden, and draws a still frame when the
 * viewer prefers reduced motion.
 */
export function useCanvasLoop(scene: CanvasScene) {
  const ref = useRef<HTMLCanvasElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const css = getComputedStyle(canvas);
    const colour = (name: string, fallback: string) =>
      css.getPropertyValue(name).trim() || fallback;
    const c: LoopContext = {
      ctx,
      width: 0,
      height: 0,
      dt: 0,
      colours: {
        bg: colour("--color-bg", "#000000"),
        ink: colour("--color-ink", "#ffffff"),
        accent: colour("--color-accent", "#ffcc00"),
        spotlight: colour("--color-spotlight", "#ffffff"),
      },
    };

    const resize = () => {
      c.width = canvas.clientWidth;
      c.height = canvas.clientHeight;
      canvas.width = c.width;
      canvas.height = c.height;
      scene.init(c);
      if (reduced) scene.still(c);
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    if (reduced) return () => observer.disconnect();

    let raf = 0;
    let last = performance.now();
    let acc = 0;
    const tick = (t: number) => {
      raf = requestAnimationFrame(tick);
      const delta = t - last;
      last = t;
      acc += delta;
      if (acc < 1000 / FPS) return;
      c.dt = Math.min(acc / 1000, 0.1);
      acc = 0;
      scene.frame(c);
    };
    const start = () => {
      cancelAnimationFrame(raf);
      last = performance.now();
      raf = requestAnimationFrame(tick);
    };
    const onVisibility = () => (document.hidden ? cancelAnimationFrame(raf) : start());
    document.addEventListener("visibilitychange", onVisibility);
    start();
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [scene, reduced]);

  return ref;
}
