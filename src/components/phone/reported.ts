"use client";

import { useSyncExternalStore } from "react";
import type { ReportReason } from "@/lib/room/types";

/**
 * Videos this device has reported, for this browser session (the server
 * keeps the report; this only lets every "Report a problem" control on the
 * page say "Reported", and keeps reported videos out of replacement offers).
 */
const KEY = "encore:reported";
type Reported = Record<string, ReportReason>;

const listeners = new Set<() => void>();
let cache: Reported | null = null;

function read(): Reported {
  if (cache) return cache;
  try {
    cache = JSON.parse(sessionStorage.getItem(KEY) ?? "{}") as Reported;
  } catch {
    cache = {};
  }
  return cache;
}

const EMPTY: Reported = {};

export function markReported(videoId: string, reason: ReportReason) {
  cache = { ...read(), [videoId]: reason };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(cache));
  } catch {
    /* memory is enough */
  }
  for (const l of listeners) l();
}

export function reportedVideos(): Reported {
  return typeof window === "undefined" ? EMPTY : read();
}

export function useReported(): Reported {
  return useSyncExternalStore(
    (onChange) => {
      listeners.add(onChange);
      return () => listeners.delete(onChange);
    },
    read,
    () => EMPTY,
  );
}
