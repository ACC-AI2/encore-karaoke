import type { Participant, QueueItem, RoomSnapshot } from "./types";

/** Used when the catalogue has no duration for a song. */
export const DEFAULT_SONG_SECONDS = 240;
/** Interstitial plus the singer walking up to the mic. */
export const CHANGEOVER_SECONDS = 20;

export function songSeconds(item: QueueItem): number {
  return item.song.durationSeconds ?? DEFAULT_SONG_SECONDS;
}

export interface WaitEstimate {
  itemId: string;
  /** Seconds until this item starts. 0 for the playing item. */
  seconds: number;
  /** 0 = playing now, 1 = next, ... (midnight songs kept back don't take a place) */
  place: number;
  /** A midnight song kept back for midnight: it plays then, not in its place. */
  atMidnight?: boolean;
}

export interface QueueOptions {
  /**
   * Midnight songs are being kept back (New Year's Eve before the hold, on the
   * New Year theme: `!midnightSongAllowed(...)` in src/themes/midnight.ts). The
   * server passes over them until the TV allows them, so they don't play next.
   */
  midnightWaits?: boolean;
}

const keptBack = (item: Pick<QueueItem, "special" | "status">, options: QueueOptions) =>
  options.midnightWaits === true && item.status === "queued" && item.special === "midnight";

/**
 * Estimated wait before each item in `queue` (playing item first, as in the
 * snapshot). How far into the current song we are comes from, in order:
 * `currentElapsedSeconds` (the TV's own player), the item's `startedAt`
 * against `now` (phones; pauses aren't counted), or "half done".
 */
export function estimateWaits(
  queue: QueueItem[],
  currentElapsedSeconds?: number,
  now: Date = new Date(),
  options: QueueOptions = {},
): WaitEstimate[] {
  const out: WaitEstimate[] = [];
  let clock = 0;
  let skipped = 0;
  queue.forEach((item, index) => {
    if (index === 0 && item.status === "playing") {
      out.push({ itemId: item.id, seconds: 0, place: 0 });
      const total = songSeconds(item);
      const fromStart = item.startedAt
        ? (now.getTime() - Date.parse(item.startedAt)) / 1000
        : undefined;
      const known = currentElapsedSeconds ?? fromStart;
      const elapsed = known === undefined ? total / 2 : Math.min(Math.max(known, 0), total);
      clock += total - elapsed + CHANGEOVER_SECONDS;
      return;
    }
    const hasPlaying = queue[0]?.status === "playing";
    if (keptBack(item, options)) {
      skipped++;
      out.push({ itemId: item.id, seconds: 0, place: 0, atMidnight: true });
      return;
    }
    out.push({
      itemId: item.id,
      seconds: Math.round(clock),
      place: (hasPlaying ? index : index + 1) - skipped,
    });
    clock += songSeconds(item) + CHANGEOVER_SECONDS;
  });
  return out;
}

/** "now", "next", "about 5 min", "about 1 hr 10 min". */
export function formatWait(estimate: WaitEstimate): string {
  if (estimate.atMidnight) return "At midnight";
  if (estimate.place === 0) return "Singing now";
  if (estimate.place === 1) return "Up next";
  const minutes = Math.max(1, Math.round(estimate.seconds / 60));
  if (minutes < 60) return `About ${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `About ${h} hr` : `About ${h} hr ${m} min`;
}

/** The TV's narrow rail: "Next", "9 min", "1 hr 10 min". */
export function formatWaitShort(estimate: WaitEstimate): string {
  if (estimate.atMidnight) return "Midnight";
  if (estimate.place === 0) return "Now";
  if (estimate.place === 1) return "Next";
  return formatWait(estimate).replace(/^About /, "");
}

export function formatDuration(seconds: number | null): string | null {
  if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const s = Math.round(seconds);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * When a song finished, as a clock time in this device's own words ("9:42 pm");
 * null when unknown. `locale` and `timeZone` are for tests.
 */
export function formatFinishedAt(
  item: Pick<QueueItem, "finishedAt">,
  { locale, timeZone }: { locale?: string; timeZone?: string } = {},
): string | null {
  if (!item.finishedAt) return null;
  const at = new Date(item.finishedAt);
  if (!Number.isFinite(at.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit", timeZone }).format(
    at,
  );
}

export function currentItem(snapshot: RoomSnapshot): QueueItem | null {
  const first = snapshot.queue[0];
  return first && first.status === "playing" ? first : null;
}

export function upcoming(snapshot: RoomSnapshot): QueueItem[] {
  return snapshot.queue.filter((item) => item.status === "queued");
}

type SingerFields = Pick<QueueItem, "participantId" | "singerParticipantId">;

/**
 * The participant whose song it is: the one a host queued it for, else the
 * device that added it (a guest's own song, or a name typed in by the host,
 * who then fetches Grandma). Avatars, colours and "your turn" follow this.
 */
export function singerIdOf(item: SingerFields): string {
  return item.singerParticipantId ?? item.participantId;
}

/** The singer's participant row, when they are in the room. */
export function singerFor(
  snapshot: Pick<RoomSnapshot, "participants">,
  item: SingerFields,
): Participant | undefined {
  return participantFor(snapshot, singerIdOf(item));
}

/**
 * This device's song: it added it, or it was queued for this device. The
 * server lets both remove it, and neither rate it.
 */
export function isMySong(item: SingerFields, meId: string): boolean {
  return item.participantId === meId || item.singerParticipantId === meId;
}

/**
 * Sung by this device's owner: queued for them, or added here under their own
 * name (a host can add songs for other people). For "(you)" labels.
 */
export function singsHere(
  snapshot: Pick<RoomSnapshot, "me">,
  item: Pick<QueueItem, "participantId" | "singerParticipantId" | "singerName">,
): boolean {
  const me = snapshot.me;
  if (item.singerParticipantId) return item.singerParticipantId === me.id;
  return (
    item.participantId === me.id &&
    item.singerName.trim().toLowerCase() === me.displayName.trim().toLowerCase()
  );
}

/** Sung by the whole room (a carol, the closing carol): nobody's own turn. */
export function isForEveryone(item: Pick<QueueItem, "special">): boolean {
  return item.special === "everyone" || item.special === "closing_carol";
}

/** The waiting song that plays after the current one: kept-back midnight songs don't. */
export function nextUp(snapshot: RoomSnapshot, options: QueueOptions = {}): QueueItem | null {
  return upcoming(snapshot).find((i) => !keptBack(i, options)) ?? null;
}

export type MyTurn = { kind: "now"; item: QueueItem } | { kind: "next"; item: QueueItem } | null;

/**
 * Is this device singing now, or next? Drives the impossible-to-miss banner
 * and the heads-up. The singer's phone gets it; a host who queued a song for
 * someone else in the room doesn't (that phone is told instead). A carol for
 * everyone is nobody's turn, though its adder (the host) is on the item: when
 * one is playing or next, no phone is told.
 */
export function myTurn(snapshot: RoomSnapshot, options: QueueOptions = {}): MyTurn {
  const me = snapshot.me.id;
  const playing = currentItem(snapshot);
  if (playing && !isForEveryone(playing) && singerIdOf(playing) === me)
    return { kind: "now", item: playing };
  const next = nextUp(snapshot, options);
  if (next && !isForEveryone(next) && singerIdOf(next) === me) return { kind: "next", item: next };
  return null;
}

export function participantFor(
  snapshot: Pick<RoomSnapshot, "participants">,
  participantId: string,
): Participant | undefined {
  return snapshot.participants.find((p) => p.id === participantId);
}
