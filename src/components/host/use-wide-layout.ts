"use client";

import { useSyncExternalStore } from "react";

/**
 * The wide layouts (host console, side-by-side guest remote) take over from the
 * phone's tabbed remote on laptops and iPads:
 *
 *   - any window 900px wide or more (laptop, iPad landscape, a desktop window);
 *   - 768px or more when it is also tall (iPad portrait, 768-834 x 1024-1194).
 *
 * A phone on its side (844 x 390) is wide but short and keeps the phone remote.
 */
export const WIDE_QUERY = "(min-width: 900px), (min-width: 768px) and (min-height: 900px)";

function subscribe(onChange: () => void) {
  const mq = window.matchMedia(WIDE_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}

export function useWideLayout(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(WIDE_QUERY).matches,
    () => false,
  );
}
