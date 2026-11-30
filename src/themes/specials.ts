/**
 * The theme specials: songs the TV treats specially. Which song is which is
 * the server's say only: `QueueItem.special`, stamped when the host or the TV
 * queued it as one (AddToQueueOptions.special). Never worked out from a name:
 * a guest's "Everyone, last song" is just a song.
 *
 * Christmas carol round: a carol for "everyone". The one that closes the night
 * is a "closing_carol": when it has been sung (done), the TV ends the night; if
 * it failed or was skipped, the night stays on and the TV and host say so. (New Year's midnight song, "midnight", is in ./midnight.ts.)
 *
 * The marker names ("Everyone…", "… (midnight)") stay reserved for guests
 * (`isReservedName`): the join form and the singer-name field use that to say
 * why a name is refused.
 */
import {
  foldName as foldNameRule,
  isReservedName as isReservedNameRule,
} from "@/lib/room/name-rules";
import type { QueueItem, RoomSnapshot } from "@/lib/room/types";

export const EVERYONE = "Everyone";
export const CLOSING_CAROL = "Everyone, last song";

/**
 * How names are compared for the markers: Unicode compatibility form, accents
 * and other combining marks removed, lower case, runs of whitespace as one
 * space, trimmed. "  ÉVERYONE " and "everyone" fold the same.
 */
export function foldName(name: string): string {
  // The server's fold, range for range (src/lib/room/name-rules.ts).
  return foldNameRule(name);
}

/**
 * Names reserved for the host and the TV: "everyone" on its own or followed by
 * anything that isn't a letter or digit ("Everyone, last song", "everyone!"),
 * and anything ending in "(midnight)". Folded as foldName does.
 */
export function isReservedName(name: string): boolean {
  return isReservedNameRule(name);
}

type Item = Pick<QueueItem, "special">;

/** A carol for the whole room (the carol round or the closing carol). */
export function isEveryone(item: Item): boolean {
  return item.special === "everyone" || item.special === "closing_carol";
}

/**
 * The singer as people read it: "Everyone" for a carol for the whole room (its
 * stored singer name, e.g. "Everyone, last song", is the server's marker, not
 * something to show), otherwise the singer's name.
 */
export function singerShown(item: Pick<QueueItem, "special" | "singerName">): string {
  return isEveryone(item) ? EVERYONE : item.singerName;
}

/** The carol that closes the night. */
export function isClosingCarol(item: Item): boolean {
  return item.special === "closing_carol";
}

/**
 * The closing carol that was sung (status "done") while the room is still
 * open: the TV ends the night when it sees one. One that failed (YouTube
 * refused it) or was skipped doesn't end the night (missedClosingCarol), and
 * one the host removed again doesn't count.
 */
export function finishedClosingCarol(history: QueueItem[]): QueueItem | null {
  return history.find((i) => isClosingCarol(i) && i.status === "done") ?? null;
}

/**
 * The last closing carol didn't play (it failed or was skipped) and no other
 * closing carol is waiting or playing: the night is still on, and the TV and
 * the host say so, so the host can pick another carol or end the night.
 */
export function missedClosingCarol(
  snapshot: Pick<RoomSnapshot, "queue" | "history">,
): QueueItem | null {
  if (snapshot.queue.some(isClosingCarol)) return null;
  const last = snapshot.history.find(isClosingCarol);
  return last && (last.status === "failed" || last.status === "skipped") ? last : null;
}

/** What the TV and the host's phone say after a missed closing carol. */
export const MISSED_CLOSING_CAROL =
  "The closing carol didn’t play. Pick another, or end the night.";
