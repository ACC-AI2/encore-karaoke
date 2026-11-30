// @vitest-environment node
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  MEDIA_TOKEN_TTL_SECONDS,
  MediaSecretError,
  mintMediaToken,
  verifyMediaToken,
} from "./media-token";

const SECRET = "s".repeat(32);
const SONG = "file:abcdefghijklmnop";
const NOW = new Date("2026-11-29T10:00:00Z");

describe("media tokens", () => {
  it("round-trips, 30 minutes", () => {
    const { token, expiresAt } = mintMediaToken(SONG, { secret: SECRET, now: NOW });
    expect(token).toMatch(/^v1\.file:abcdefghijklmnop\.\d+\.[A-Za-z0-9_-]{43}$/);
    expect(expiresAt.getTime() - NOW.getTime()).toBe(MEDIA_TOKEN_TTL_SECONDS * 1000);
    expect(verifyMediaToken(token, { secret: SECRET, now: NOW })).toEqual({
      ok: true,
      songId: SONG,
      expiresAt,
    });
  });

  it("the signature is HMAC-SHA256 over v1.<songId>.<exp>, base64url", () => {
    const { token } = mintMediaToken(SONG, { secret: SECRET, now: NOW });
    const [v, id, exp, sig] = token.split(".");
    const expected = createHmac("sha256", SECRET).update(`${v}.${id}.${exp}`).digest("base64url");
    expect(sig).toBe(expected);
  });

  it("expired: refused at and after the expiry", () => {
    const { token, expiresAt } = mintMediaToken(SONG, { secret: SECRET, now: NOW, ttlSeconds: 60 });
    expect(
      verifyMediaToken(token, { secret: SECRET, now: new Date(expiresAt.getTime() - 1) }).ok,
    ).toBe(true);
    expect(verifyMediaToken(token, { secret: SECRET, now: expiresAt })).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  it("forged: another secret, another song, another expiry, a flipped bit", () => {
    const { token } = mintMediaToken(SONG, { secret: SECRET, now: NOW });
    const [v, id, exp, sig] = token.split(".");
    const bad = (t: string) => verifyMediaToken(t, { secret: SECRET, now: NOW });
    expect(verifyMediaToken(token, { secret: "t".repeat(32), now: NOW })).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    expect(bad(`${v}.file:abcdefghijklmnoq.${exp}.${sig}`).ok).toBe(false);
    expect(bad(`${v}.${id}.${Number(exp) + 3600}.${sig}`)).toEqual({
      ok: false,
      reason: "bad_signature",
    });
    const flipped = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
    expect(bad(`${v}.${id}.${exp}.${flipped}`)).toEqual({ ok: false, reason: "bad_signature" });
  });

  it.each([
    ["empty", ""],
    ["not a string", 42],
    ["v2", "v2.file:abcdefghijklmnop.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    ["a YouTube id", "v1.dQw4w9WgXcQ.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"],
    [
      "uppercase id",
      "v1.file:ABCDEFGHIJKLMNOP.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ],
    [
      "a leading zero",
      "v1.file:abcdefghijklmnop.01764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ],
    [
      "a negative expiry",
      "v1.file:abcdefghijklmnop.-1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ],
    ["a short signature", "v1.file:abcdefghijklmnop.1764410400.AAAA"],
    ["padding", "v1.file:abcdefghijklmnop.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="],
    [
      "standard base64",
      "v1.file:abcdefghijklmnop.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA+",
    ],
    [
      "an extra part",
      "v1.file:abcdefghijklmnop.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA.x",
    ],
    [
      "whitespace",
      " v1.file:abcdefghijklmnop.1764410400.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ],
    ["huge", "v1." + "a".repeat(500)],
  ])("malformed: %s", (_label, token) => {
    expect(verifyMediaToken(token, { secret: SECRET, now: NOW })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("a non-canonical last character is refused", () => {
    const { token } = mintMediaToken(SONG, { secret: SECRET, now: NOW });
    const sig = token.slice(-43);
    // The last of 43 characters carries 4 meaningful bits; its low 2 bits are slack.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(sig[42]);
    const twin = alphabet[last ^ 1];
    expect(verifyMediaToken(token.slice(0, -1) + twin, { secret: SECRET, now: NOW })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });

  it("refuses to mint or verify without a secret of at least 32 characters", () => {
    for (const secret of [undefined, "", "x".repeat(31)]) {
      expect(() => mintMediaToken(SONG, { secret })).toThrow(MediaSecretError);
      expect(() => verifyMediaToken("v1.x", { secret })).toThrow(MediaSecretError);
    }
    expect(() => mintMediaToken("dQw4w9WgXcQ", { secret: SECRET })).toThrow(TypeError);
  });
});
