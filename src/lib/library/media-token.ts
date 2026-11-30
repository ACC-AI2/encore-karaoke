/**
 * Media tokens: what a /media/<token>/<kind> URL carries, so the TV's <audio> and
 * CDG fetch can load a library song without sending the Supabase session.
 *
 *   v1.<songId>.<exp>.<sig>
 *     songId  the catalogue id, `file:` + 16 base32 characters (ids.ts LIBRARY_ID)
 *     exp     expiry, whole Unix seconds
 *     sig     HMAC-SHA256 over "v1.<songId>.<exp>" keyed by ENCORE_MEDIA_SECRET,
 *             base64url without padding (43 characters)
 *
 * A token is a bearer capability: whoever holds it may fetch that one song, audio and
 * lyrics, until it expires (30 minutes: a song is at most 15, and the TV asks for a
 * new ticket on a retry), from a network the media route serves (home only by
 * default). It is not bound to a room or a device; the ticket route decides who gets
 * one (a trusted screen, the TV of the room, for the song playing now). Revoking a
 * screen stops its next ticket; it doesn't cut off a song already playing with a
 * token it holds (that token runs out within 30 minutes).
 *
 * Server-only in practice (node:crypto, and the secret); pure otherwise: the secret and
 * the clock are parameters, so it is unit-tested directly.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

export const MEDIA_TOKEN_TTL_SECONDS = 30 * 60;
export const MIN_SECRET_LENGTH = 32;

const SONG_ID = /^file:[a-z2-7]{16}$/;
const TOKEN = /^v1\.(file:[a-z2-7]{16})\.([1-9][0-9]{0,11})\.([A-Za-z0-9_-]{43})$/;

/** ENCORE_MEDIA_SECRET is unset or too short: refuse to mint or verify anything. */
export class MediaSecretError extends Error {
  constructor() {
    super(`ENCORE_MEDIA_SECRET must be set, at least ${MIN_SECRET_LENGTH} characters`);
    this.name = "MediaSecretError";
  }
}

function key(secret: string | undefined): string {
  if (typeof secret !== "string" || secret.length < MIN_SECRET_LENGTH) throw new MediaSecretError();
  return secret;
}

function sign(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload, "utf8").digest();
}

export interface MintOptions {
  secret: string | undefined;
  now?: Date;
  ttlSeconds?: number;
}

/** A token for `songId`, and when it expires. */
export function mintMediaToken(
  songId: string,
  { secret, now = new Date(), ttlSeconds = MEDIA_TOKEN_TTL_SECONDS }: MintOptions,
): { token: string; expiresAt: Date } {
  const k = key(secret);
  if (!SONG_ID.test(songId)) throw new TypeError("not a library song id");
  if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) throw new RangeError("bad ttl");
  const exp = Math.floor(now.getTime() / 1000) + ttlSeconds;
  const payload = `v1.${songId}.${exp}`;
  return {
    token: `${payload}.${sign(k, payload).toString("base64url")}`,
    expiresAt: new Date(exp * 1000),
  };
}

export type VerifyResult =
  | { ok: true; songId: string; expiresAt: Date }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" };

export interface VerifyOptions {
  secret: string | undefined;
  now?: Date;
}

/**
 * Check a token: exact shape, signature (constant time), then expiry. The signature is
 * checked before the expiry so an expired token reveals nothing a forged one doesn't.
 */
export function verifyMediaToken(
  token: unknown,
  { secret, now = new Date() }: VerifyOptions,
): VerifyResult {
  const k = key(secret);
  if (typeof token !== "string" || token.length > 128) return { ok: false, reason: "malformed" };
  const m = TOKEN.exec(token);
  if (!m) return { ok: false, reason: "malformed" };
  const [, songId, exp, sig] = m;
  const given = Buffer.from(sig, "base64url");
  // 43 base64url characters always decode to 32 bytes, but a non-canonical last
  // character decodes to the same bytes: compare the canonical form too.
  if (given.length !== 32 || given.toString("base64url") !== sig)
    return { ok: false, reason: "malformed" };
  const expected = sign(k, `v1.${songId}.${exp}`);
  if (!timingSafeEqual(given, expected)) return { ok: false, reason: "bad_signature" };
  const expiresAt = new Date(Number(exp) * 1000);
  if (expiresAt.getTime() <= now.getTime()) return { ok: false, reason: "expired" };
  return { ok: true, songId, expiresAt };
}
