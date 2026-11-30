import { RoomError, type RoomErrorCode } from "./types";

/** Plain words for every error a phone or the TV can hit. Never apologetic, never vague. */
const MESSAGES: Record<RoomErrorCode, string> = {
  not_configured: "This copy of Encore isn't connected to a server yet.",
  room_not_found: "There's no party with that code. Check the four letters on the TV.",
  room_ended: "This party has ended. Thanks for singing!",
  room_locked: "The host has locked the queue, so no new songs for now.",
  room_full: "This party is full: 50 people have joined already.",
  queue_full:
    "The queue is full for now (10 songs each, 200 in all). Add more once some have been sung.",
  not_joined: "This phone hasn't joined the party yet.",
  removed: "The host removed this phone from the party.",
  not_allowed: "Only the host can do that.",
  bad_host_key: "That host code didn't work. Scan the small host code on the TV again.",
  too_many_attempts: "Too many wrong codes from this phone. Wait ten minutes, then try again.",
  too_many_rooms:
    "This screen has started too many parties today. End one from its host phone first.",
  invalid_profile: "That avatar or colour didn't work. Pick another one.",
  invalid_name: "Type a name between 1 and 30 characters.",
  song_not_found: "That song isn't in the queue or the catalogue any more.",
  not_embeddable: "YouTube won't let this video play outside YouTube. Pick another version.",
  media_unavailable: "That song's file can't be played from here right now.",
  tv_not_trusted:
    "The TV isn't set up to play your own karaoke files. To allow it, open Admin → Files on the TV's browser.",
  already_queued: "You've already queued this song. It's still waiting its turn.",
  too_fast: "Easy! A couple of reactions a second is the limit.",
  too_many_reports: "That's a lot of reports for one day. The host can pass the rest on.",
  rating_closed: "This song can't be rated now.",
  quota_exhausted: "YouTube search is used up for today. Search our songs or paste a link instead.",
  youtube_unavailable:
    "YouTube search isn't available right now. Search our songs or paste a link.",
  network: "No connection. Check the Wi-Fi and try again.",
  unknown: "Something went wrong. Try again.",
};

export function toRoomError(error: unknown): RoomError {
  if (error instanceof RoomError) return error;
  if (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { name: unknown }).name === "RoomError" &&
    "code" in error
  ) {
    return error as RoomError;
  }
  return new RoomError("unknown", error instanceof Error ? error.message : String(error));
}

export function errorMessage(error: unknown): string {
  return MESSAGES[toRoomError(error).code] ?? MESSAGES.unknown;
}

/**
 * The search route's message when the server has no YouTube API key (an optional
 * setting): src/lib/youtube/handlers.ts answers `youtube_unavailable` with exactly this.
 */
export const YOUTUBE_SEARCH_NOT_SET_UP = "YouTube search is not set up";

/** The YouTube search fallback isn't set up on this server (not a passing failure). */
export function isYouTubeSearchNotSetUp(error: unknown): boolean {
  const e = toRoomError(error);
  return e.code === "youtube_unavailable" && e.message === YOUTUBE_SEARCH_NOT_SET_UP;
}

/** What the phone says instead of offering "Search YouTube" on such a server. */
export const YOUTUBE_SEARCH_OFF_TEXT =
  "YouTube search isn't set up on this Encore. To add a song that isn't here, paste its YouTube link below.";
