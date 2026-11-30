/**
 * The result of a playback check, kept per browser in localStorage.
 *
 * Nothing here detects whether the YouTube player is signed in or ad-free: a
 * page can't see inside YouTube's cross-origin iframe, and the IFrame Player
 * API has no account, Premium or ad events. What we keep is what a person saw
 * when they ran the check on this browser, with the date, so the UI can say
 * exactly that ("No ads when checked on 28 Nov") and never more.
 */

export const STORAGE_KEY = "encore:playback-check:v1";
/** Same-tab updates (the `storage` event only fires in other tabs). */
export const CHANGE_EVENT = "encore:playback-check";
/** After this a result reads as stale: sign-ins expire, settings change. */
export const STALE_AFTER_DAYS = 14;

const DAY_MS = 86_400_000;

export type Outcome = "no-ads" | "ads";

export interface PlaybackCheckRecord {
  version: 1;
  outcome: Outcome;
  /** ISO timestamp of when the person answered. */
  checkedAt: string;
  /** The page origin the check ran on. Storage is per origin anyway; kept for display. */
  origin: string;
  /** The test video that was playing, if any. */
  videoId: string | null;
}

export type PlaybackStatus =
  | { kind: "unchecked" }
  | {
      kind: Outcome;
      checkedAt: Date;
      origin: string;
      /** Older than STALE_AFTER_DAYS, or dated in the future (a wrong clock). */
      stale: boolean;
    };

/** Validates what came out of storage; anything else reads as "not checked". */
export function parseRecord(raw: string | null): PlaybackCheckRecord | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (r.version !== 1) return null;
  if (r.outcome !== "no-ads" && r.outcome !== "ads") return null;
  if (typeof r.checkedAt !== "string" || Number.isNaN(Date.parse(r.checkedAt))) return null;
  if (typeof r.origin !== "string") return null;
  const videoId = typeof r.videoId === "string" ? r.videoId : null;
  return { version: 1, outcome: r.outcome, checkedAt: r.checkedAt, origin: r.origin, videoId };
}

type ReadableStorage = Pick<Storage, "getItem">;
type WritableStorage = Pick<Storage, "setItem" | "removeItem">;

/** localStorage, or null where the browser refuses it (some private modes, policies). */
export function safeLocalStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readRawRecord(storage: ReadableStorage | null = safeLocalStorage()): string | null {
  try {
    return storage?.getItem(STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
}

export function readRecord(
  storage: ReadableStorage | null = safeLocalStorage(),
): PlaybackCheckRecord | null {
  return parseRecord(readRawRecord(storage));
}

function announce() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** False if the browser wouldn't store it (the answer then lasts for this page only). */
export function saveRecord(
  record: PlaybackCheckRecord,
  storage: WritableStorage | null = safeLocalStorage(),
): boolean {
  try {
    if (!storage) return false;
    storage.setItem(STORAGE_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  } finally {
    announce();
  }
}

export function clearRecord(storage: WritableStorage | null = safeLocalStorage()): void {
  try {
    storage?.removeItem(STORAGE_KEY);
  } catch {
    /* nothing stored */
  } finally {
    announce();
  }
}

export function makeRecord(
  outcome: Outcome,
  { now, origin, videoId }: { now: Date; origin: string; videoId: string | null },
): PlaybackCheckRecord {
  return { version: 1, outcome, checkedAt: now.toISOString(), origin, videoId };
}

export function playbackStatus(record: PlaybackCheckRecord | null, now: Date): PlaybackStatus {
  if (!record) return { kind: "unchecked" };
  const checkedAt = new Date(record.checkedAt);
  const age = now.getTime() - checkedAt.getTime();
  const stale = age > STALE_AFTER_DAYS * DAY_MS || age < -DAY_MS;
  return { kind: record.outcome, checkedAt, origin: record.origin, stale };
}

/** "28 Nov", or "28 Nov 2025" when it isn't this year. */
export function formatCheckDate(date: Date, now: Date): string {
  const sameYear = date.getFullYear() === now.getFullYear();
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  }).format(date);
}

/** The chip's words. Always says it was a check someone ran, and when. */
export function chipText(status: PlaybackStatus, now: Date): string {
  if (status.kind === "unchecked") return "Not checked on this device";
  const date = formatCheckDate(status.checkedAt, now);
  const what = status.kind === "no-ads" ? "No ads" : "Ads played";
  return status.stale
    ? `${what} when checked on ${date}, over two weeks ago`
    : `${what} when checked on ${date}`;
}

export type ChipTone = "ok" | "warn" | "neutral";

export function chipTone(status: PlaybackStatus): ChipTone {
  if (status.kind === "unchecked" || status.stale) return "neutral";
  return status.kind === "no-ads" ? "ok" : "warn";
}
