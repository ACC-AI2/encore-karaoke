/**
 * New Year's midnight (theme special "midnight-countdown"), decided from the
 * clock and the room snapshot only, so the TV runs it with nobody's phone awake.
 * Pure: the TV hook (src/components/tv/use-midnight.ts) carries out the commands.
 *
 * On 31 December, local time:
 *   hold       T-3 min to T-60 s: a song that becomes current then is held
 *              (paused, "Next song after midnight") unless it ends before the
 *              countdown; the midnight song is always held.
 *   countdown  T-60 s to midnight: full screen; a song still playing is paused.
 *   moment     midnight to +30 s: "Happy New Year", fireworks, the flourish.
 * Then the TV resumes what it paused, and the party carries on.
 *
 * The midnight song: the host marks a queued song, which re-queues it as
 * special "midnight" for the same singer (QueueItem.special, the server's
 * stamp; never the name). The server never starts it unless the TV's
 * advanceQueue allows it (migration 0016): before the hold the queue simply
 * plays around it, and with only the midnight song waiting the room goes idle
 * ("Saved for midnight"). When the hold begins the TV moves it to the front and
 * allows it; it becomes current and is held paused, then plays first after the
 * moment. See `midnightSongAllowed` for when the TV allows it, so a marked song
 * is never stranded when midnight doesn't come for that room.
 */
import type { QueueItem, RoomSnapshot } from "@/lib/room/types";
import { getTheme } from "./index";
import { singerShown } from "./specials";

export const HOLD_MS = 3 * 60_000;
export const COUNTDOWN_MS = 60_000;
export const MOMENT_MS = 30_000;

export type MidnightPhase =
  | { kind: "none" }
  | { kind: "hold"; midnight: number }
  | { kind: "countdown"; midnight: number; seconds: number }
  | { kind: "moment"; midnight: number };

/** The coming New Year's midnight if `now` is 31 December, or the one just past on 1 January. */
export function newYearMidnight(now: number): number | null {
  const d = new Date(now);
  if (d.getMonth() === 11 && d.getDate() === 31)
    return new Date(d.getFullYear() + 1, 0, 1).getTime();
  if (d.getMonth() === 0 && d.getDate() === 1) return new Date(d.getFullYear(), 0, 1).getTime();
  return null;
}

export function midnightPhase(now: number): MidnightPhase {
  const midnight = newYearMidnight(now);
  if (midnight === null) return { kind: "none" };
  const left = midnight - now;
  if (left > HOLD_MS) return { kind: "none" };
  if (left > COUNTDOWN_MS) return { kind: "hold", midnight };
  if (left > 0) return { kind: "countdown", midnight, seconds: Math.ceil(left / 1000) };
  if (-left < MOMENT_MS) return { kind: "moment", midnight };
  return { kind: "none" };
}

/** 31 December before the hold: the midnight song must not start early. */
export function isNewYearsEve(now: number): boolean {
  const d = new Date(now);
  return d.getMonth() === 11 && d.getDate() === 31;
}

/** 1 January: the day for a greeting, not "365 days to New Year". */
export function isNewYearsDay(now: number): boolean {
  const d = new Date(now);
  return d.getMonth() === 0 && d.getDate() === 1;
}

/** The midnight song: queued as special "midnight" by the host or the TV. */
export function isMidnightSong(item: Pick<QueueItem, "special">): boolean {
  return item.special === "midnight";
}

/** How a song's singer reads on screen: "Nok (midnight)" for the midnight song. */
export function singerLabel(item: Pick<QueueItem, "special" | "singerName">): string {
  return isMidnightSong(item) ? `${item.singerName} (midnight)` : singerShown(item);
}

/**
 * A name with the old "(midnight)" suffix taken off. Rooms from before the
 * special flag baked it into the name; nothing adds it any more.
 */
export function unmarkMidnightName(singerName: string): string {
  return singerName.replace(/\s\(midnight\)$/i, "");
}

/** Would this song, starting now (after its interstitial), end before the countdown? */
export function fitsBeforeCountdown(
  item: QueueItem,
  now: number,
  midnight: number,
  interstitialMs: number,
): boolean {
  const seconds = item.song.durationSeconds;
  if (seconds === null || !Number.isFinite(seconds)) return false;
  return now + interstitialMs + seconds * 1000 <= midnight - COUNTDOWN_MS;
}

/**
 * May the midnight song start now (the TV's advanceQueue flag)? Kept back only
 * on New Year's Eve under the New Year theme, until the hold begins (from then
 * the TV holds it paused itself until after the moment). Allowed at any other
 * time: once the theme is changed away from New Year, on any other day (a room
 * still open on 1 January, or opened after midnight), so a marked song is never
 * stranded. The host can also unmark it ("Not at midnight").
 */
export function midnightSongAllowed(now: number, newYearTheme: boolean): boolean {
  if (!newYearTheme || !isNewYearsEve(now)) return true;
  const midnight = newYearMidnight(now)!;
  return now >= midnight - HOLD_MS;
}

/**
 * The song kept for midnight while nothing plays: the room is idle and every
 * waiting song is a midnight song (the server passed over them). The TV and
 * the phones say "Saved for midnight" instead of "the queue is empty".
 */
export function savedForMidnight(snapshot: RoomSnapshot): QueueItem | null {
  if (snapshot.room.status !== "open" || snapshot.room.currentItemId !== null) return null;
  const waiting = snapshot.queue.filter((i) => i.status === "queued");
  return waiting.length > 0 && waiting.every(isMidnightSong) ? waiting[0] : null;
}

/** How long the TV waits for its move of the midnight song to land before starting from idle. */
export const MOVE_WAIT_MS = 5000;
/** The TV ticks fast (for the countdown) from this long before midnight. */
export const FAST_FROM_MS = 5 * 60_000;

/** What the TV remembers between ticks (one midnight at a time). Persisted by the hook. */
export interface MidnightMemory {
  /** The midnight this window belongs to (set when the hold begins). */
  midnight: number | null;
  /** The midnight song was moved to the front for this midnight... */
  movedFor: number | null;
  /** ...at this time (the TV waits a moment for the move before starting from idle). */
  movedAt: number | null;
  /** The current item the TV holds (paused before it began) for midnight. */
  heldId: string | null;
  /** The song that was playing at the countdown and was paused. */
  pausedId: string | null;
  /**
   * After the window (or when the theme changed away during it): the song the
   * TV paused and is resuming. Kept, and resume resent, until the room shows it
   * playing or another item is current; then the TV's job is done, and a host
   * who pauses again is never fought.
   */
  resumeId: string | null;
  /**
   * The current item last seen, to tell a song that just started from one
   * already running. Undefined until the first tick: whatever is current then
   * was already running. Not persisted.
   */
  lastCurrent: string | null | undefined;
}

export const NO_MEMORY: MidnightMemory = {
  midnight: null,
  movedFor: null,
  movedAt: null,
  heldId: null,
  pausedId: null,
  resumeId: null,
  lastCurrent: undefined,
};

/** Is there anything the TV still has to do for midnight (so it must keep ticking fast)? */
export function hasPendingWork(memory: MidnightMemory): boolean {
  return (
    memory.midnight !== null ||
    memory.heldId !== null ||
    memory.pausedId !== null ||
    memory.resumeId !== null
  );
}

export type MidnightCommand =
  | { kind: "move"; itemId: string; beforeItemId: string | null }
  | { kind: "pause" }
  | { kind: "resume" };

export interface MidnightDecision {
  phase: MidnightPhase;
  memory: MidnightMemory;
  commands: MidnightCommand[];
  /** What the TV shows instead of the stage or interstitial. */
  screen: "none" | "hold" | "countdown" | "moment";
  /** Don't start a song from an idle room just now (the midnight song is about to move up). */
  holdAutoStart: boolean;
  /** The TV's advanceQueue may start the midnight song (midnightSongAllowed). */
  allowMidnightSong: boolean;
  /** The song that will play after midnight, if known. */
  nextAfterMidnight: QueueItem | null;
}

/**
 * One tick of the TV's midnight logic. Commands are idempotent in effect:
 * pause/resume follow the room's playback (the hook resends a command at most
 * every few seconds while the room hasn't caught up), and a move is made once
 * a midnight. `newYearTheme`: the room wears the New Year theme now; when a
 * host changes it away during the window, the TV lets go (resumes what it
 * paused) and allows the midnight song.
 */
export function decideMidnight({
  now,
  snapshot,
  interstitialMs,
  memory,
  newYearTheme = true,
}: {
  now: number;
  snapshot: RoomSnapshot;
  interstitialMs: number;
  memory: MidnightMemory;
  newYearTheme?: boolean;
}): MidnightDecision {
  const commands: MidnightCommand[] = [];
  let mem = { ...memory };
  const open = snapshot.room.status === "open";
  const phase = open && newYearTheme ? midnightPhase(now) : { kind: "none" as const };
  const current =
    snapshot.queue.find((i) => i.id === snapshot.room.currentItemId && i.status === "playing") ??
    null;
  const waiting = snapshot.queue.filter((i) => i.status === "queued");
  const midnightSong = waiting.find(isMidnightSong) ?? null;
  const playing = snapshot.room.playback === "playing";
  const firstLook = mem.lastCurrent === undefined;
  const isNew = current !== null && !firstLook && current.id !== mem.lastCurrent;
  let holdAutoStart = false;

  if (phase.kind === "none") {
    // The window is over, or the theme was changed away during it: let go, and
    // resume the song the TV paused (if it is still the current one, paused).
    const over = mem.midnight !== null && (now >= mem.midnight + MOMENT_MS || !newYearTheme);
    const stray = mem.midnight === null && (mem.heldId !== null || mem.pausedId !== null);
    if (over || stray) {
      const mine =
        current !== null && !playing && (current.id === mem.heldId || current.id === mem.pausedId);
      mem = { ...NO_MEMORY, resumeId: mine ? current.id : mem.resumeId };
    }
  } else {
    mem.midnight ??= phase.midnight;
    // The midnight song goes to the front once, when the hold begins.
    if (midnightSong && waiting[0]?.id !== midnightSong.id && mem.movedFor !== phase.midnight) {
      commands.push({
        kind: "move",
        itemId: midnightSong.id,
        beforeItemId: waiting[0]?.id ?? null,
      });
      mem.movedFor = phase.midnight;
      mem.movedAt = now;
    }
    // Don't start from idle while that move is landing: the song in front would start instead.
    holdAutoStart =
      midnightSong !== null &&
      waiting[0]?.id !== midnightSong.id &&
      (mem.movedFor !== phase.midnight || now - (mem.movedAt ?? now) < MOVE_WAIT_MS);
    // The TV (re)loaded inside the window and finds the song paused: it is the
    // one held (or paused) for midnight, so it gets resumed after the moment.
    if (current && firstLook && !playing && mem.heldId === null && mem.pausedId !== current.id)
      mem.heldId = current.id;
    if (current) {
      const runningBefore = current.id === mem.pausedId || (!isNew && current.id !== mem.heldId);
      if (isMidnightSong(current) && current.id !== mem.pausedId) {
        // The midnight song never plays before the moment is over, however it got here.
        mem.heldId = current.id;
        if (playing) commands.push({ kind: "pause" });
      } else if (current.id === mem.heldId) {
        if (playing) commands.push({ kind: "pause" }); // someone pressed resume: hold on
      } else if (isNew && !fitsBeforeCountdown(current, now, phase.midnight, interstitialMs)) {
        mem.heldId = current.id;
        if (playing) commands.push({ kind: "pause" });
      } else if (phase.kind !== "hold" && runningBefore && playing) {
        // The countdown: pause the song that is still going.
        mem.pausedId = current.id;
        commands.push({ kind: "pause" });
      }
    }
  }

  // Resume what the TV paused until the room shows it playing (or moves on).
  if (mem.resumeId !== null) {
    if (current === null || current.id !== mem.resumeId || playing) mem.resumeId = null;
    else commands.push({ kind: "resume" });
  }
  mem.lastCurrent = current?.id ?? null;

  const screen =
    phase.kind === "countdown" || phase.kind === "moment"
      ? phase.kind
      : phase.kind === "hold" && current !== null && current.id === mem.heldId
        ? "hold"
        : "none";
  const nextAfterMidnight =
    (current && current.id === mem.heldId ? current : null) ?? midnightSong ?? waiting[0] ?? null;
  return {
    phase,
    memory: mem,
    commands,
    screen,
    holdAutoStart,
    allowMidnightSong: midnightSongAllowed(now, newYearTheme),
    nextAfterMidnight,
  };
}

/**
 * For the queue helpers (src/lib/room/queue.ts): are midnight songs being kept
 * back now, so they don't play next and don't count in anyone's wait?
 */
export function midnightQueueOptions(themeId: string, now: number) {
  return {
    midnightWaits: !midnightSongAllowed(now, getTheme(themeId).special === "midnight-countdown"),
  };
}
