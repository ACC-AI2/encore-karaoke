/**
 * The CDG player's failure rules, kept pure so they are unit-tested.
 * See cdg-player.tsx for how they are used.
 */
import { CdgDecodeError } from "@/lib/cdg/decoder";
import { MEDIA_LIMITS } from "@/lib/library/limits";
import { toRoomError } from "@/lib/room/errors";
import type { RoomErrorCode } from "@/lib/room/types";
import { PLAYER_ERRORS } from "./watchdog";

/**
 * getMedia answers that asking again can't change: the file is gone, this is
 * not the song playing now, or this screen may not play it. Anything else
 * (network, unknown) gets the one retry.
 */
const FINAL_MEDIA_ERRORS: readonly RoomErrorCode[] = [
  "media_unavailable",
  "song_not_found",
  "not_allowed",
  "not_joined",
  "removed",
  "room_ended",
  "tv_not_trusted",
];

export interface MediaFailure {
  code: number;
  reason: string;
  /** Fail at once, without the retry. */
  final: boolean;
}

/** A rejected `loadMedia()` (the room's getMedia). */
export function mediaRequestFailure(error: unknown): MediaFailure {
  const e = toRoomError(error);
  return {
    // A screen nobody has allowed yet gets its own card on the TV.
    code: e.code === "tv_not_trusted" ? PLAYER_ERRORS.NOT_TRUSTED : PLAYER_ERRORS.MEDIA_FAILED,
    reason: `the song's file wasn't handed out (${e.code}${e.message && e.message !== e.code ? `: ${e.message}` : ""})`,
    final: FINAL_MEDIA_ERRORS.includes(e.code),
  };
}

/** A body bigger than the player will hold in memory. */
export class MediaTooLarge extends Error {
  constructor(public readonly limit: number) {
    super(`over ${limit / 1048576} MiB`);
    this.name = "MediaTooLarge";
  }
}

/**
 * Read a response body into memory, at most `limit` bytes: refused at once
 * when Content-Length says it is bigger, and the read is cancelled the moment
 * it passes the limit, so a swapped file can't crash the TV tab.
 */
export async function readLimited(
  response: Response,
  limit: number = MEDIA_LIMITS.cdgBytes,
): Promise<ArrayBuffer> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > limit) {
    await response.body?.cancel().catch(() => {});
    throw new MediaTooLarge(limit);
  }
  if (!response.body) {
    const all = await response.arrayBuffer();
    if (all.byteLength > limit) throw new MediaTooLarge(limit);
    return all;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new MediaTooLarge(limit);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

/** The CDG fetch or decode failed. */
export function cdgFailure(error: unknown): MediaFailure {
  if (error instanceof MediaTooLarge) {
    // Asking again fetches the same file: no retry.
    return {
      code: PLAYER_ERRORS.MEDIA_FAILED,
      reason: `the lyrics file is too large to play (${error.message})`,
      final: true,
    };
  }
  if (error instanceof CdgDecodeError) {
    return {
      code: PLAYER_ERRORS.DECODE_FAILED,
      reason: `the lyrics file is unreadable (${error.code})`,
      final: false,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: PLAYER_ERRORS.MEDIA_FAILED,
    reason: `the lyrics file didn't load (${message})`,
    final: false,
  };
}

/**
 * The `<audio>` element's MediaError code. Browsers report a 403/404 as
 * "not supported" (4) as readily as a bad file, so only an explicit decode
 * error (3) counts as DECODE_FAILED.
 */
export function audioFailure(mediaErrorCode: number | undefined, message?: string): MediaFailure {
  const what =
    mediaErrorCode === 1
      ? "was aborted"
      : mediaErrorCode === 2
        ? "hit a network error"
        : mediaErrorCode === 3
          ? "couldn't be decoded"
          : mediaErrorCode === 4
            ? "is missing or not playable"
            : "failed";
  return {
    code: mediaErrorCode === 3 ? PLAYER_ERRORS.DECODE_FAILED : PLAYER_ERRORS.MEDIA_FAILED,
    reason: `the song's audio ${what}${message ? ` (${message})` : ""}`,
    final: false,
  };
}
