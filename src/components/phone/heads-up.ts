"use client";

import { useEffect, useState } from "react";
import {
  currentItem,
  isForEveryone,
  nextUp,
  singerIdOf,
  type QueueOptions,
} from "@/lib/room/queue";
import type { RoomSnapshot } from "@/lib/room/types";

/**
 * The 30-second heads-up: the phone whose song is next buzzes about 30 seconds
 * before the playing song should end.
 *
 * The end is an estimate: the playing item's `startedAt` (server time) plus
 * its catalogue `durationSeconds`. Pauses aren't in `startedAt`, so after a
 * pause the heads-up comes early; it fires on the estimate anyway. A song
 * with no known duration (or no `startedAt`) gets no heads-up: the "You're up
 * next" banner, shown and buzzed when the song before starts, is the fallback.
 * A phone that opens inside the last 30 seconds still gets it, with the real
 * seconds left; one that opens after the estimated end doesn't.
 *
 * Each item gets one heads-up per tab, across re-renders, snapshot refreshes,
 * a layout switch and a reload (the ids live in sessionStorage).
 */
export const HEADS_UP_SECONDS = 30;

export interface HeadsUpTarget {
  /** The next item, this phone's. */
  itemId: string;
  /** Estimated end of the playing song, ms since the epoch. */
  endsAt: number;
}

/** Whose turn is coming and when the song before should end; null when there's nothing to time. */
export function headsUpTarget(
  snapshot: RoomSnapshot,
  options: QueueOptions = {},
): HeadsUpTarget | null {
  const playing = currentItem(snapshot);
  const next = nextUp(snapshot, options);
  // A carol for everyone is nobody's turn (the host who queued it isn't singing it).
  if (!playing || !next || isForEveryone(next) || singerIdOf(next) !== snapshot.me.id) return null;
  const duration = playing.song.durationSeconds;
  if (!playing.startedAt || !duration || duration <= 0) return null;
  const started = Date.parse(playing.startedAt);
  if (!Number.isFinite(started)) return null;
  return { itemId: next.id, endsAt: started + duration * 1000 };
}

export type HeadsUpPlan =
  | { kind: "none" }
  /** Fire in `delayMs` (0 = now). */
  | { kind: "fire"; itemId: string; delayMs: number };

/** When to fire, given the clock and the ids already fired. Pure. */
export function headsUpPlan(
  snapshot: RoomSnapshot,
  now: number,
  fired: ReadonlySet<string> = new Set(),
  options: QueueOptions = {},
): HeadsUpPlan {
  const target = headsUpTarget(snapshot, options);
  if (!target || fired.has(target.itemId)) return { kind: "none" };
  return planFor(target, now);
}

function planFor(target: HeadsUpTarget, now: number): HeadsUpPlan {
  if (now >= target.endsAt) return { kind: "none" };
  const fireAt = target.endsAt - HEADS_UP_SECONDS * 1000;
  return { kind: "fire", itemId: target.itemId, delayMs: Math.max(0, fireAt - now) };
}

/** "about 30 seconds", "about 15 seconds", "a few seconds". */
export function headsUpText(secondsLeft: number): string {
  if (secondsLeft < 8) return "a few seconds";
  const rounded = Math.min(HEADS_UP_SECONDS, Math.max(10, Math.round(secondsLeft / 5) * 5));
  return `about ${rounded} seconds`;
}

const STORE_KEY = "encore:heads-up";
const KEEP = 50;

function loadFired(): Set<string> {
  try {
    const ids = JSON.parse(sessionStorage.getItem(STORE_KEY) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}

function saveFired(ids: Set<string>) {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify([...ids].slice(-KEEP)));
  } catch {
    /* private mode: once per page load instead */
  }
}

export interface HeadsUp {
  itemId: string;
  /** Seconds to the estimated end when it fired. */
  secondsLeft: number;
}

/**
 * Times the heads-up for `snapshot`: buzzes once and returns what fired (for
 * the banner) while that item is still the next one; null otherwise.
 */
export function useHeadsUp(snapshot: RoomSnapshot, options: QueueOptions = {}): HeadsUp | null {
  const [fired, setFired] = useState<ReadonlySet<string>>(loadFired);
  const [shown, setShown] = useState<HeadsUp | null>(null);
  const target = headsUpTarget(snapshot, options);
  const itemId = target?.itemId ?? null;
  const endsAt = target?.endsAt ?? null;
  const done = itemId !== null && fired.has(itemId);

  useEffect(() => {
    if (itemId === null || endsAt === null || done) return;
    const plan = planFor({ itemId, endsAt }, Date.now());
    if (plan.kind === "none") return;
    const t = setTimeout(() => {
      const ids = loadFired();
      // Another render of this hook (a layout switch) may have beaten us to it.
      if (ids.has(itemId)) {
        setFired(ids);
        return;
      }
      ids.add(itemId);
      saveFired(ids);
      setFired(ids);
      setShown({ itemId, secondsLeft: Math.max(0, Math.round((endsAt - Date.now()) / 1000)) });
      if (typeof navigator !== "undefined" && "vibrate" in navigator) {
        navigator.vibrate([200, 100, 200, 100, 200]);
      }
    }, plan.delayMs);
    return () => clearTimeout(t);
  }, [itemId, endsAt, done]);

  return shown && shown.itemId === itemId ? shown : null;
}
