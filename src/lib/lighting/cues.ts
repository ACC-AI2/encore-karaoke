/**
 * Room events to lighting cues (docs/ARCHITECTURE.md, "Lighting").
 * Pure: `decideCues(previous, snapshot, theme, now)` returns the cues to play now,
 * the state to pass next time, and when to call again for a timed cue. The
 * bridge calls it on every snapshot and on a timer; calling it twice with the
 * same inputs plays nothing twice.
 *
 *   room_open     the followed room goes lobby -> open (or the bridge switches to
 *                 an open room): theme palette, slow fade
 *   singer_up     a new song becomes current (the TV shows its interstitial):
 *                 accents flash the singer's colour, room lights rise. Waits for
 *                 the previous song's applause to finish.
 *   song_playing  the interstitial is over (ENCORE_LIGHTS_INTERSTITIAL_SECONDS
 *                 after the song became current, matching the TV) and it plays:
 *                 room dims, accents hold the theme colour, backlight goes back
 *                 to its video mode
 *   song_ends     a song finished (done; not skipped or failed): applause burst,
 *                 bigger for a higher crowd score. Fired SCORE_GRACE_MS after the
 *                 end so votes cast as the song ends count.
 *   idle          the queue ran dry after a skip: back to the theme palette
 *                 (after an applause the burst settles there by itself)
 *   countdown     the theme's countdown light is not "off" (New Year), the last
 *                 10 seconds before New Year's midnight (local time, as the TV's
 *                 ./midnight.ts): one pulse a second
 *   midnight      midnight itself: every light bursts
 *   house_lights  the night ends (room ended, or no longer live): lights go back
 *                 to how they were before the party (`restore`)
 *   resume        the bridge (re)starts mid-party, the theme changes, or the
 *                 midnight moment is over: the steady look for where the night is
 *
 * A birthday moment would need a birthday theme (none yet) and a
 * `birthday_moment` light step in the theme schema; it is not here.
 */
import { MOMENT_MS, midnightPhase, newYearMidnight } from "@/themes/midnight";
import type { Theme } from "@/themes/schema";
import type { LightingSnapshot } from "./types";

export const SCORE_GRACE_MS = 2500;
/** How long the applause owns the lights before the next singer's cue. */
export const APPLAUSE_MS = 3000;
export const COUNTDOWN_SECONDS = 10;

export type Look = "room_open" | "singer_up" | "song_playing";

export type Cue =
  | { kind: "room_open" }
  | { kind: "singer_up"; itemId: string; singerName: string; singerColour: string | null }
  | { kind: "song_playing"; itemId: string }
  | { kind: "song_ends"; itemId: string; score: number | null; ratingCount: number }
  | { kind: "idle" }
  | { kind: "countdown"; secondsLeft: number; first: boolean }
  | { kind: "midnight" }
  | { kind: "house_lights"; restore: boolean }
  | { kind: "resume"; look: Look; singerColour: string | null };

export type CueKind = Cue["kind"];

export interface CueState {
  roomId: string;
  themeId: string;
  status: LightingSnapshot["room"]["status"];
  currentId: string | null;
  /** When the current item was first seen as current (ms). */
  currentSince: number;
  singerUpFor: string | null;
  /** When singer_up for the current item may play (after an applause). */
  singerUpAt: number | null;
  playingFor: string | null;
  pendingEnd: { itemId: string; at: number } | null;
  /** Last countdown second pulsed, and the midnight it belongs to. */
  countdown: { midnight: number; second: number } | null;
  /** The midnight whose burst has played. */
  midnightDone: number | null;
  /** The midnight after whose moment the look was restored. */
  afterMidnightDone: number | null;
}

export interface CueOptions {
  /** The TV's interstitial length (its `interstitialSeconds`, default 8 s). */
  interstitialMs: number;
  scoreGraceMs?: number;
  applauseMs?: number;
}

export interface CueDecision {
  state: CueState | null;
  cues: Cue[];
  /** Call again at this time (ms) even if nothing changes; null: only on change. */
  wakeAt: number | null;
}

/**
 * The singer's colour: the participant singing (`singerParticipantId`, set when a
 * host or the TV queued it for someone in the room); else the adder's, but only
 * when the adder is singing their own song (the singer name is the adder's
 * display name, as `singsHere` in src/lib/room/queue.ts reads it). A name typed
 * for someone with no phone ("Grandma") is nobody's colour here, so the theme
 * palette, as is an everyone song or the closing carol (the whole room's). Names
 * are never read for meaning (migration 0015's `special` carries it).
 */
export function singerColour(
  snap: LightingSnapshot,
  item: LightingSnapshot["items"][number],
): string | null {
  if (item.special === "everyone" || item.special === "closing_carol") return null;
  if (item.singerParticipantId)
    return snap.participants.find((x) => x.id === item.singerParticipantId)?.colour ?? null;
  const adder = snap.participants.find((x) => x.id === item.participantId);
  if (!adder) return null;
  const same = (a: string) => a.trim().toLowerCase();
  return same(item.singerName) === same(adder.displayName) ? adder.colour : null;
}

/** Where the night is, as a steady look (for resume). */
function lookNow(
  snap: LightingSnapshot,
  now: number,
  interstitialMs: number,
): { look: Look; colour: string | null } {
  const current = snap.items.find((i) => i.id === snap.room.currentItemId);
  if (!current) return { look: "room_open", colour: null };
  const inIntro = current.startedAt !== null && now < current.startedAt + interstitialMs;
  if (inIntro) return { look: "singer_up", colour: singerColour(snap, current) };
  return { look: "song_playing", colour: null };
}

function freshState(snap: LightingSnapshot, now: number, interstitialMs: number): CueState {
  const current = snap.items.find((i) => i.id === snap.room.currentItemId) ?? null;
  const inIntro =
    current !== null && current.startedAt !== null && now < current.startedAt + interstitialMs;
  return {
    roomId: snap.room.id,
    themeId: snap.room.themeId,
    status: snap.room.status,
    currentId: current?.id ?? null,
    // Seen mid-flight: time the interstitial from the server's start time.
    currentSince: current?.startedAt ?? now,
    singerUpFor: current?.id ?? null,
    singerUpAt: null,
    playingFor: current && !inIntro ? current.id : null,
    pendingEnd: null,
    countdown: null,
    midnightDone: null,
    afterMidnightDone: null,
  };
}

function countdownOn(theme: Theme): boolean {
  return theme.lights.countdown.effect !== "off";
}

export function decideCues(
  prev: CueState | null,
  snap: LightingSnapshot | null,
  theme: Theme,
  now: number,
  opts: CueOptions,
): CueDecision {
  const grace = opts.scoreGraceMs ?? SCORE_GRACE_MS;
  const applause = opts.applauseMs ?? APPLAUSE_MS;
  const cues: Cue[] = [];

  // No room (none live, or the followed one stopped being live).
  if (!snap) {
    if (prev && prev.status === "open") cues.push({ kind: "house_lights", restore: true });
    return { state: null, cues, wakeAt: null };
  }

  const room = snap.room;
  // First look at this room: after a (re)start, or a switch to another room.
  if (!prev || prev.roomId !== room.id) {
    const state = freshState(snap, now, opts.interstitialMs);
    if (room.status === "open") {
      // A switch to a room with nothing playing is a party opening; anything else
      // (a restart, or a room already mid-song) takes the look the night is in.
      if (prev && !state.currentId) cues.push({ kind: "room_open" });
      else {
        const { look, colour } = lookNow(snap, now, opts.interstitialMs);
        cues.push({ kind: "resume", look, singerColour: colour });
      }
    }
    return finish(state, cues, snap, theme, now, opts);
  }

  const state: CueState = { ...prev, themeId: room.themeId, status: room.status };

  if (room.status === "ended") {
    if (prev.status === "open") cues.push({ kind: "house_lights", restore: true });
    return { state: { ...state, pendingEnd: null, singerUpAt: null }, cues, wakeAt: null };
  }
  if (room.status === "lobby") return { state, cues, wakeAt: null };

  if (prev.status !== "open") {
    // lobby -> open: the host started the party.
    cues.push({ kind: "room_open" });
  } else if (prev.themeId !== room.themeId) {
    const { look, colour } = lookNow(snap, now, opts.interstitialMs);
    cues.push({ kind: "resume", look, singerColour: colour });
  }

  // The current song changed.
  if (room.currentItemId !== prev.currentId) {
    if (prev.currentId) {
      const old = snap.items.find((i) => i.id === prev.currentId);
      // Applause only for a song that finished; skipped and failed get none.
      if (old && old.status === "done") state.pendingEnd = { itemId: old.id, at: now + grace };
      else if (!room.currentItemId && !state.pendingEnd) cues.push({ kind: "idle" });
    }
    state.currentId = room.currentItemId;
    state.currentSince = now;
    state.singerUpAt = room.currentItemId
      ? state.pendingEnd
        ? state.pendingEnd.at + applause
        : now
      : null;
  }

  return finish(state, cues, snap, theme, now, opts);
}

/** Timed cues: applause, singer up, song playing, the New Year countdown. */
function finish(
  state: CueState,
  cues: Cue[],
  snap: LightingSnapshot,
  theme: Theme,
  now: number,
  opts: CueOptions,
): CueDecision {
  if (snap.room.status !== "open") return { state, cues, wakeAt: null };
  const wake: number[] = [];

  // New Year: the countdown owns the lights from T-10 s until the moment ends.
  const phase = midnightPhase(now);
  const midnightOwns =
    countdownOn(theme) &&
    ((phase.kind === "countdown" && phase.seconds <= COUNTDOWN_SECONDS) || phase.kind === "moment");
  if (countdownOn(theme)) {
    if (phase.kind === "countdown" && phase.seconds <= COUNTDOWN_SECONDS) {
      const c = state.countdown;
      if (!c || c.midnight !== phase.midnight || c.second !== phase.seconds) {
        cues.push({
          kind: "countdown",
          secondsLeft: phase.seconds,
          first: !c || c.midnight !== phase.midnight,
        });
        state.countdown = { midnight: phase.midnight, second: phase.seconds };
      }
      wake.push(phase.midnight - (phase.seconds - 1) * 1000);
    } else if (phase.kind === "moment") {
      if (state.midnightDone !== phase.midnight) {
        cues.push({ kind: "midnight" });
        state.midnightDone = phase.midnight;
      }
      wake.push(phase.midnight + MOMENT_MS);
    } else if (
      phase.kind === "none" &&
      state.midnightDone !== null &&
      state.afterMidnightDone !== state.midnightDone &&
      now >= state.midnightDone + MOMENT_MS
    ) {
      // The moment is over: back to where the night is.
      state.afterMidnightDone = state.midnightDone;
      const { look, colour } = lookNow(snap, now, opts.interstitialMs);
      cues.push({ kind: "resume", look, singerColour: colour });
    } else {
      const midnight = newYearMidnight(now);
      if (midnight !== null && now < midnight - COUNTDOWN_SECONDS * 1000)
        wake.push(midnight - COUNTDOWN_SECONDS * 1000);
    }
  }

  if (!midnightOwns) {
    const current = snap.items.find((i) => i.id === state.currentId) ?? null;
    if (state.pendingEnd) {
      if (now >= state.pendingEnd.at) {
        const ended = snap.items.find((i) => i.id === state.pendingEnd!.itemId);
        cues.push({
          kind: "song_ends",
          itemId: state.pendingEnd.itemId,
          score: ended?.crowdScore ?? null,
          ratingCount: ended?.ratingCount ?? 0,
        });
        state.pendingEnd = null;
      } else wake.push(state.pendingEnd.at);
    }
    if (current && state.singerUpFor !== current.id && state.singerUpAt !== null) {
      if (now >= state.singerUpAt && !state.pendingEnd) {
        cues.push({
          kind: "singer_up",
          itemId: current.id,
          singerName: current.singerName,
          singerColour: singerColour(snap, current),
        });
        state.singerUpFor = current.id;
        state.singerUpAt = null;
      } else wake.push(state.singerUpAt);
    }
    if (current && state.playingFor !== current.id && state.singerUpFor === current.id) {
      const at = state.currentSince + opts.interstitialMs;
      if (now >= at && snap.room.playback === "playing") {
        cues.push({ kind: "song_playing", itemId: current.id });
        state.playingFor = current.id;
      } else if (now < at) wake.push(at);
    }
  } else {
    // Deferred song cues fire after the moment.
    wake.push(...[state.pendingEnd?.at, state.singerUpAt].filter((t): t is number => t != null));
  }

  const future = wake.filter((t) => t > now);
  return { state, cues, wakeAt: future.length ? Math.min(...future) : null };
}
