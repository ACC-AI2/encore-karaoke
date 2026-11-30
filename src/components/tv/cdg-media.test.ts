import { describe, expect, test } from "vitest";
import { CdgDecodeError } from "@/lib/cdg/decoder";
import { RoomError } from "@/lib/room/types";
import {
  audioFailure,
  cdgFailure,
  MediaTooLarge,
  mediaRequestFailure,
  readLimited,
} from "./cdg-media";
import { isEmbedRefusal, PLAYER_ERRORS } from "./watchdog";

describe("library song failures", () => {
  test("new codes don't collide and never count as YouTube refusals", () => {
    const codes = Object.values(PLAYER_ERRORS);
    expect(new Set(codes).size).toBe(codes.length);
    expect(PLAYER_ERRORS.MEDIA_FAILED).toBeLessThan(0);
    expect(PLAYER_ERRORS.DECODE_FAILED).toBeLessThan(0);
    expect(isEmbedRefusal(PLAYER_ERRORS.MEDIA_FAILED)).toBe(false);
    expect(isEmbedRefusal(PLAYER_ERRORS.DECODE_FAILED)).toBe(false);
  });

  test.each(["media_unavailable", "song_not_found", "not_allowed", "room_ended"] as const)(
    "getMedia %s fails at once",
    (code) => {
      const f = mediaRequestFailure(new RoomError(code));
      expect(f).toMatchObject({ code: PLAYER_ERRORS.MEDIA_FAILED, final: true });
      expect(f.reason).toContain(code);
    },
  );

  test.each(["network", "unknown"] as const)("getMedia %s gets the retry", (code) => {
    expect(mediaRequestFailure(new RoomError(code)).final).toBe(false);
  });

  test("a thrown non-room error counts as unknown, so it gets the retry", () => {
    expect(mediaRequestFailure(new TypeError("Failed to fetch")).final).toBe(false);
  });

  test("CDG: a bad file is DECODE_FAILED, a failed fetch MEDIA_FAILED; both retry", () => {
    expect(cdgFailure(new CdgDecodeError("empty", "the CDG file is empty"))).toMatchObject({
      code: PLAYER_ERRORS.DECODE_FAILED,
      final: false,
    });
    expect(cdgFailure(new Error("HTTP 403"))).toMatchObject({
      code: PLAYER_ERRORS.MEDIA_FAILED,
      final: false,
      reason: expect.stringContaining("HTTP 403"),
    });
  });

  test("audio: only an explicit decode error is DECODE_FAILED", () => {
    expect(audioFailure(3).code).toBe(PLAYER_ERRORS.DECODE_FAILED);
    for (const code of [1, 2, 4, undefined]) {
      expect(audioFailure(code).code).toBe(PLAYER_ERRORS.MEDIA_FAILED);
      expect(audioFailure(code).final).toBe(false);
    }
    expect(audioFailure(4, "Format error").reason).toBe(
      "the song's audio is missing or not playable (Format error)",
    );
  });
});

describe("readLimited: a CDG never bigger than the limit in memory", () => {
  const stream = (chunks: number[], onCancel?: () => void) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const n of chunks) c.enqueue(new Uint8Array(n).fill(7));
        c.close();
      },
      cancel: onCancel,
    });

  test("reads a body within the limit", async () => {
    const buf = await readLimited(new Response(stream([3, 4])), 10);
    expect(new Uint8Array(buf)).toEqual(new Uint8Array(7).fill(7));
  });

  test("refuses at once when Content-Length is over the limit, without reading", async () => {
    let pulled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    });
    const res = new Response(body, { headers: { "content-length": "11" } });
    await expect(readLimited(res, 10)).rejects.toBeInstanceOf(MediaTooLarge);
    expect(pulled).toBe(false);
  });

  test("stops reading the moment the body passes the limit (no or a lying Content-Length)", async () => {
    let cancelled = false;
    const res = new Response(
      stream([6, 6, 6], () => (cancelled = true)),
      {
        headers: { "content-length": "5" },
      },
    );
    await expect(readLimited(res, 10)).rejects.toBeInstanceOf(MediaTooLarge);
    expect(cancelled).toBe(true);
  });

  test("too large is final: asking again fetches the same file", () => {
    const f = cdgFailure(new MediaTooLarge(20 * 1024 * 1024));
    expect(f).toMatchObject({ final: true, code: PLAYER_ERRORS.MEDIA_FAILED });
    expect(f.reason).toMatch(/too large to play \(over 20 MiB\)/);
  });
});
