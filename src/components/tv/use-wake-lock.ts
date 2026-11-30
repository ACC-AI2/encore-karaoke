"use client";

import { useEffect } from "react";

/**
 * Can this page keep the screen awake? Browsers offer the Screen Wake Lock only on
 * secure (HTTPS or localhost) pages, so on the LAN's plain http address it's missing.
 */
export function wakeLockAvailable(
  nav: object | undefined = typeof navigator === "undefined" ? undefined : navigator,
): boolean {
  return nav !== undefined && "wakeLock" in nav;
}

/**
 * Keeps the screen awake while `active`: the TV page often runs on a laptop,
 * tablet or phone that is mirrored to the TV, and a sleeping device ends the
 * party. Browsers drop the lock when the page is hidden, so it is taken again
 * whenever the page becomes visible. Unsupported or refused: nothing happens.
 */
export function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !wakeLockAvailable()) return;
    let lock: WakeLockSentinel | null = null;
    let stopped = false;

    const acquire = async () => {
      if (stopped || document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try {
        lock = await navigator.wakeLock.request("screen");
        if (stopped) void lock.release().catch(() => {});
      } catch {
        // Not allowed here (no user gesture yet, low battery, policy): fine.
      }
    };
    const onVisibility = () => void acquire();

    void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      stopped = true;
      document.removeEventListener("visibilitychange", onVisibility);
      if (lock && !lock.released) void lock.release().catch(() => {});
    };
  }, [active]);
}
