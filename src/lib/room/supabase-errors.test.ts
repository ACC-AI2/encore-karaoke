// @vitest-environment node
import { describe, expect, it } from "vitest";
import { isYouTubeSearchNotSetUp, YOUTUBE_SEARCH_NOT_SET_UP } from "./errors";
import {
  fromApiError,
  fromAuthError,
  fromFetchRejection,
  fromPostgrestError,
  fromRefusal,
  fromThrown,
  isRoomErrorCode,
} from "./supabase-errors";
import { RoomError, type RoomErrorCode } from "./types";

const RAISED: RoomErrorCode[] = [
  "room_not_found",
  "room_ended",
  "room_locked",
  "queue_full",
  "not_joined",
  "not_allowed",
  "too_many_rooms",
  "song_not_found",
  "not_embeddable",
  "already_queued",
  "unknown",
];

describe("fromPostgrestError", () => {
  it.each(RAISED)("maps a raised %s (P0001, HTTP 400) to that code", (code) => {
    const e = fromPostgrestError({ code: "P0001", message: code, details: null, hint: null }, 400);
    expect(e).toBeInstanceOf(RoomError);
    expect(e.code).toBe(code);
  });

  it("keeps the SQL detail in the message for logs", () => {
    const e = fromPostgrestError(
      { code: "P0001", message: "queue_full", details: "10 waiting songs per guest" },
      400,
    );
    expect(e.code).toBe("queue_full");
    expect(e.message).toBe("queue_full: 10 waiting songs per guest");
  });

  it("maps a request that never got an answer (status 0) to network", () => {
    const e = fromPostgrestError({ message: "TypeError: fetch failed", code: "", details: "" }, 0);
    expect(e.code).toBe("network");
  });

  it("maps our own timeout (AbortError/TimeoutError) to network", () => {
    expect(fromPostgrestError({ message: "AbortError: This operation was aborted" }, 0).code).toBe(
      "network",
    );
    expect(fromPostgrestError({ message: "TimeoutError: request timed out" }).code).toBe("network");
  });

  it.each([502, 503, 504, 520, 522])("maps gateway status %i to network", (status) => {
    expect(fromPostgrestError({ message: "Bad Gateway", code: "" }, status).code).toBe("network");
  });

  it("maps permission denied (no session, 42501) to not_allowed", () => {
    const e = fromPostgrestError(
      { code: "42501", message: "permission denied for function peek_room" },
      401,
    );
    expect(e.code).toBe("not_allowed");
  });

  it("maps anything else to unknown, keeping the original text and code", () => {
    const e = fromPostgrestError(
      { code: "57014", message: "canceling statement due to statement timeout" },
      500,
    );
    expect(e.code).toBe("unknown");
    expect(e.message).toContain("statement timeout");
    expect(e.message).toContain("57014");
  });

  it("does not treat a message that merely contains a code as that code", () => {
    expect(fromPostgrestError({ code: "P0001", message: "room_full or so" }, 400).code).toBe(
      "unknown",
    );
  });
});

describe("fromRefusal", () => {
  it.each([
    "not_allowed",
    "too_many_attempts",
    "room_not_found",
    "room_ended",
    "room_full",
    "invalid_name",
    "invalid_profile",
    "bad_host_key",
  ] as const)("maps {ok:false, error:%s}", (code) => {
    expect(fromRefusal(code).code).toBe(code);
  });

  it("maps an unexpected refusal to unknown", () => {
    const e = fromRefusal("something_new");
    expect(e.code).toBe("unknown");
    expect(e.message).toContain("something_new");
  });
});

describe("fromAuthError", () => {
  it("maps disabled anonymous sign-ins to not_configured", () => {
    const e = fromAuthError({
      name: "AuthApiError",
      status: 422,
      code: "anonymous_provider_disabled",
      message: "Anonymous sign-ins are disabled",
    });
    expect(e.code).toBe("not_configured");
    expect(e.message).toMatch(/anonymous sign-ins are disabled/i);
  });

  it("maps a retryable fetch failure to network", () => {
    expect(
      fromAuthError({ name: "AuthRetryableFetchError", message: "fetch failed", status: 0 }).code,
    ).toBe("network");
  });

  it("maps a rate limit or anything else to unknown", () => {
    const e = fromAuthError({
      name: "AuthApiError",
      status: 429,
      code: "over_request_rate_limit",
      message: "Request rate limit reached",
    });
    expect(e.code).toBe("unknown");
    expect(e.message).toContain("over_request_rate_limit");
  });

  it("treats a missing session with no error as unknown", () => {
    expect(fromAuthError(null).code).toBe("unknown");
  });
});

describe("fromApiError (the /api/* routes)", () => {
  it("uses the route's code", () => {
    const e = fromApiError(429, { error: { code: "quota_exhausted", message: "used up" } });
    expect(e.code).toBe("quota_exhausted");
    expect(e.message).toBe("used up");
  });

  it("falls back to network for a gateway error without a body", () => {
    expect(fromApiError(502, null).code).toBe("network");
  });

  it("falls back to unknown otherwise", () => {
    expect(fromApiError(500, "<html>").code).toBe("unknown");
    expect(fromApiError(400, { error: { code: "made_up", message: "x" } }).code).toBe("unknown");
  });
});

describe("thrown values", () => {
  it("a rejected fetch is network", () => {
    expect(fromFetchRejection(new TypeError("Failed to fetch")).code).toBe("network");
  });
  it("a bug is unknown; RoomErrors pass through", () => {
    expect(fromThrown(new TypeError("x is undefined")).code).toBe("unknown");
    const original = new RoomError("room_full");
    expect(fromThrown(original)).toBe(original);
  });
  it("isRoomErrorCode", () => {
    expect(isRoomErrorCode("queue_full")).toBe(true);
    expect(isRoomErrorCode("QUEUE_FULL")).toBe(false);
    expect(isRoomErrorCode(3)).toBe(false);
  });
});

describe("YouTube search not set up", () => {
  it("is recognised from the route's answer, and only from that one", () => {
    const notSetUp = fromApiError(503, {
      error: { code: "youtube_unavailable", message: YOUTUBE_SEARCH_NOT_SET_UP },
    });
    expect(isYouTubeSearchNotSetUp(notSetUp)).toBe(true);
    const down = fromApiError(502, {
      error: { code: "youtube_unavailable", message: "YouTube is not answering right now" },
    });
    expect(isYouTubeSearchNotSetUp(down)).toBe(false);
    expect(isYouTubeSearchNotSetUp(new Error(YOUTUBE_SEARCH_NOT_SET_UP))).toBe(false);
  });
});
