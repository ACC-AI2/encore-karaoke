"use client";

import { useEffect, useState } from "react";

/**
 * The time the theme specials go by. TEST SEAM, development only: `?now=` on a
 * page's URL (a local date-time such as `2026-12-31T23:57:00`) shifts this
 * page's clock so a test can run 23:57 -> 00:01 in four minutes. Production
 * builds ignore it (the check is compiled out).
 */
let offset: number | null = null;

function parseNow(raw: string | null): number | null {
  if (!raw) return null;
  const t = new Date(raw).getTime(); // no zone: local time, as the TV's midnight is
  return Number.isFinite(t) ? t : null;
}

export function clockOffset(): number {
  if (offset !== null) return offset;
  offset = 0;
  if (process.env.NODE_ENV !== "production" && typeof window !== "undefined") {
    const t = parseNow(new URLSearchParams(window.location.search).get("now"));
    if (t !== null) offset = t - Date.now();
  }
  return offset;
}

/** Now, in milliseconds, by the specials' clock. */
export function clockNow(): number {
  return Date.now() + clockOffset();
}

/** Re-renders every `intervalMs` with the specials' clock (null before mount, and when off). */
export function useNow(intervalMs: number, enabled = true): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const tick = () => setNow(clockNow());
    tick();
    const t = setInterval(tick, intervalMs);
    return () => clearInterval(t);
  }, [intervalMs, enabled]);
  return enabled ? now : null;
}

/** Tests only. */
export function __resetClockForTests(value: number | null = null): void {
  offset = value;
}
