"use client";

import { useEffect, useRef, useState } from "react";
import type { RoomActions, RoomSnapshot } from "@/lib/room/types";
import type { Theme } from "@/themes";
import { clockNow } from "@/themes/clock";
import {
  decideMidnight,
  FAST_FROM_MS,
  hasPendingWork,
  MOMENT_MS,
  newYearMidnight,
  NO_MEMORY,
  type MidnightCommand,
  type MidnightDecision,
  type MidnightMemory,
} from "@/themes/midnight";

/** The same command isn't sent again within this while the room catches up. */
const REPEAT_MS = 3000;
/** Ticks: fast around midnight and while the TV has something to finish; slow otherwise. */
export const FAST_TICK_MS = 250;
export const SLOW_TICK_MS = 30_000;

/**
 * How long until the next tick. Fast (a quarter second) while the TV still has
 * work (a held or paused song, a resume to see through) and from a few minutes
 * before midnight until just after the moment; otherwise every 30 seconds, but
 * never sleeping past the start of the fast stretch. Pure, for tests.
 */
export function nextTickMs(now: number, newYearTheme: boolean, pending: boolean): number {
  if (pending) return FAST_TICK_MS;
  if (!newYearTheme) return SLOW_TICK_MS;
  const midnight = newYearMidnight(now);
  if (midnight === null) return SLOW_TICK_MS;
  const fastFrom = midnight - FAST_FROM_MS;
  if (now >= fastFrom && now < midnight + MOMENT_MS + 1000) return FAST_TICK_MS;
  if (now < fastFrom) return Math.max(FAST_TICK_MS, Math.min(SLOW_TICK_MS, fastFrom - now));
  return SLOW_TICK_MS;
}

/* ------------------------------ persistence ------------------------------ */

/**
 * The TV's midnight memory survives a reload: kept in localStorage per room and
 * per New Year (the year that starts at that midnight), so a song paused for
 * the countdown is still resumed when the tab reloads after 00:00:30.
 */
export function memoryKey(roomId: string, now: number): string | null {
  const midnight = newYearMidnight(now);
  return midnight === null ? null : `encore-midnight:${roomId}:${new Date(midnight).getFullYear()}`;
}

type Stored = Omit<MidnightMemory, "lastCurrent">;
const STORED_KEYS: (keyof Stored)[] = [
  "midnight",
  "movedFor",
  "movedAt",
  "heldId",
  "pausedId",
  "resumeId",
];

export function loadMemory(roomId: string, now: number): MidnightMemory {
  const key = memoryKey(roomId, now);
  if (!key) return NO_MEMORY;
  try {
    const raw = JSON.parse(window.localStorage.getItem(key) ?? "null") as unknown;
    if (!raw || typeof raw !== "object") return NO_MEMORY;
    const out: MidnightMemory = { ...NO_MEMORY };
    for (const k of STORED_KEYS) {
      const v = (raw as Record<string, unknown>)[k];
      const want = k === "midnight" || k === "movedFor" || k === "movedAt" ? "number" : "string";
      if (typeof v === want) (out as unknown as Record<string, unknown>)[k] = v;
    }
    return out;
  } catch {
    return NO_MEMORY;
  }
}

export function saveMemory(roomId: string, now: number, memory: MidnightMemory): void {
  const key = memoryKey(roomId, now);
  if (!key) return;
  try {
    if (!hasPendingWork(memory) && memory.movedFor === null) {
      window.localStorage.removeItem(key);
      return;
    }
    const out: Partial<Stored> = {};
    for (const k of STORED_KEYS) (out as Record<string, unknown>)[k] = memory[k];
    window.localStorage.setItem(key, JSON.stringify(out));
  } catch {
    // Storage refused (private mode, full): the memory lives for this page load only.
  }
}

/* --------------------------------- hook ---------------------------------- */

/**
 * The TV's New Year midnight (src/themes/midnight.ts): it decides from the
 * clock and the snapshot, and carries out the commands with the room's own
 * actions (the TV may pause, resume and move queue items). On the room's TV
 * while the room is open, on any theme: on New Year it runs the night; on
 * another theme it only lets go of a song it paused (a host changed the theme
 * away during the hold) and allows the midnight song. Resumes wait for
 * `unlocked` (the click that lets this page play sound), so phones never show
 * a song playing that the TV can't play; the memory keeps them until then.
 */
export function useMidnight({
  snapshot,
  actions,
  theme,
  interstitialMs,
  unlocked,
}: {
  snapshot: RoomSnapshot | null;
  actions: Pick<RoomActions, "setPlayback" | "moveInQueue">;
  theme: Theme;
  interstitialMs: number;
  unlocked: boolean;
}): MidnightDecision | null {
  const on = snapshot?.me.role === "tv" && snapshot.room.status === "open";
  const roomId = on ? snapshot.room.id : null;
  const newYearTheme = theme.special === "midnight-countdown";
  const memory = useRef<{ roomId: string | null; value: MidnightMemory }>({
    roomId: null,
    value: NO_MEMORY,
  });
  const sent = useRef<{ key: string; at: number } | null>(null);
  const [decision, setDecision] = useState<MidnightDecision | null>(null);

  // The clock: a tick now, then at the pace nextTickMs sets.
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!on) return;
    let timer: ReturnType<typeof setTimeout>;
    const step = () => {
      setTick((n) => n + 1);
      const now = clockNow();
      timer = setTimeout(step, nextTickMs(now, newYearTheme, hasPendingWork(memory.current.value)));
    };
    step();
    return () => clearTimeout(timer);
  }, [on, newYearTheme]);

  useEffect(() => {
    if (!on || !snapshot || !roomId) return;
    const now = clockNow();
    if (memory.current.roomId !== roomId) {
      memory.current = { roomId, value: loadMemory(roomId, now) };
    }
    const d = decideMidnight({
      now,
      snapshot,
      interstitialMs,
      memory: memory.current.value,
      newYearTheme,
    });
    const before = memory.current.value;
    memory.current.value = d.memory;
    if (STORED_KEYS.some((k) => before[k] !== d.memory[k])) saveMemory(roomId, now, d.memory);
    for (const c of d.commands) if (c.kind !== "resume" || unlocked) send(c);
    setDecision((prev) =>
      prev &&
      prev.screen === d.screen &&
      prev.phase.kind === d.phase.kind &&
      (prev.phase.kind !== "countdown" ||
        (d.phase.kind === "countdown" && prev.phase.seconds === d.phase.seconds)) &&
      prev.holdAutoStart === d.holdAutoStart &&
      prev.allowMidnightSong === d.allowMidnightSong &&
      prev.nextAfterMidnight?.id === d.nextAfterMidnight?.id
        ? prev
        : d,
    );

    function send(c: MidnightCommand) {
      const key = c.kind === "move" ? `move:${c.itemId}:${c.beforeItemId}` : c.kind;
      const t = Date.now();
      if (sent.current?.key === key && t - sent.current.at < REPEAT_MS) return;
      sent.current = { key, at: t };
      const done =
        c.kind === "pause"
          ? actions.setPlayback("paused")
          : c.kind === "resume"
            ? actions.setPlayback("playing")
            : actions.moveInQueue(c.itemId, c.beforeItemId);
      done.catch((e) => console.warn(`[encore] midnight: ${c.kind} failed`, e));
    }
  }, [on, roomId, tick, snapshot, interstitialMs, actions, newYearTheme, unlocked]);

  return on ? decision : null;
}
