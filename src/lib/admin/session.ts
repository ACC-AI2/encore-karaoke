/**
 * Admin session tokens. Pure functions over node:crypto, so they
 * are unit-tested without Next. The cookie plumbing is in ./guard.ts.
 *
 * Token: `v1.<issuedAt>.<expiresAt>.<nonce>.<mac>` (times in epoch seconds, mac is
 * base64url HMAC-SHA256 over everything before it). The HMAC key is derived from the
 * session secret *and* the credential stamp (credentialStamp in ./credentials.ts: the
 * username, the password hash and the file's location; sessionKeys in ./guard.ts adds the
 * server's scope, NODE_ENV and port), so changing the username or password, or
 * ENCORE_ADMIN_SESSION_SECRET, signs every existing session out, and a dev server's
 * session never works on production (or the other way round) even with the same secret.
 * The cookie names differ per NODE_ENV too.
 *
 * Device tokens: `d1.<issuedAt>.<id>.<mac>`, a long-lived "known device" mark set on a
 * successful sign-in, so sign-in attempts from that browser get their own limiter bucket
 * (./sign-in.ts). Signed with the secret and the scope, not the password: it survives a
 * password change, and says nothing about being signed in.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const PRODUCTION = process.env.NODE_ENV === "production";
/** Per NODE_ENV (fixed for a server process): dev and production never share a cookie. */
export const SESSION_COOKIE = PRODUCTION ? "encore_admin" : "encore_admin_dev";
export const DEVICE_COOKIE = PRODUCTION ? "encore_admin_device" : "encore_admin_device_dev";
/** One working session at the desk; then sign in again. */
export const SESSION_TTL_SECONDS = 24 * 60 * 60;
/** A session made with the default admin / admin: long enough to choose a password. */
export const DEFAULT_SESSION_TTL_SECONDS = 60 * 60;
export const DEVICE_TTL_SECONDS = 180 * 24 * 60 * 60;

/** What tells this server's sessions from another's: NODE_ENV and the port it listens on. */
export function sessionScope(env: Record<string, string | undefined> = process.env): string {
  return `${env.NODE_ENV ?? ""}:${env.PORT ?? ""}`;
}

export interface SessionKeyInput {
  /** credentialStamp(): changes whenever the username or password does. */
  credential: string;
  secret: string;
}

function sessionKey({ credential, secret }: SessionKeyInput): Buffer {
  const c = createHash("sha256").update(`encore-admin-credential:${credential}`).digest();
  return createHmac("sha256", secret).update("encore-admin-session-v2:").update(c).digest();
}

function mac(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

export function signSession(
  keys: SessionKeyInput,
  now: Date = new Date(),
  ttlSeconds = SESSION_TTL_SECONDS,
): { token: string; expiresAt: Date } {
  const iat = Math.floor(now.getTime() / 1000);
  const exp = iat + ttlSeconds;
  const nonce = randomBytes(12).toString("base64url");
  const payload = `v1.${iat}.${exp}.${nonce}`;
  return { token: `${payload}.${mac(sessionKey(keys), payload)}`, expiresAt: new Date(exp * 1000) };
}

export type SessionCheck =
  | { ok: true; expiresAt: Date }
  | { ok: false; reason: "missing" | "malformed" | "bad_signature" | "expired" };

const TOKEN = /^v1\.(\d{1,12})\.(\d{1,12})\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]{43})$/;

/** `maxTtlSeconds`: the longest life this kind of session may have been issued with. */
export function verifySession(
  keys: SessionKeyInput,
  token: string | undefined | null,
  now: Date = new Date(),
  maxTtlSeconds = SESSION_TTL_SECONDS,
): SessionCheck {
  if (!token) return { ok: false, reason: "missing" };
  if (token.length > 200) return { ok: false, reason: "malformed" };
  const m = TOKEN.exec(token);
  if (!m) return { ok: false, reason: "malformed" };
  const [, iatS, expS, , given] = m;
  const payload = token.slice(0, token.length - given.length - 1);
  const expected = Buffer.from(mac(sessionKey(keys), payload));
  const got = Buffer.from(given);
  if (got.length !== expected.length || !timingSafeEqual(got, expected))
    return { ok: false, reason: "bad_signature" };
  const iat = Number(iatS);
  const exp = Number(expS);
  const t = Math.floor(now.getTime() / 1000);
  // Signed, but expired, or issued in the future by more than a minute of clock skew,
  // or claiming a longer life than we ever issue.
  if (exp <= t || iat > t + 60 || exp - iat > Math.min(maxTtlSeconds, SESSION_TTL_SECONDS))
    return { ok: false, reason: "expired" };
  return { ok: true, expiresAt: new Date(exp * 1000) };
}

// -- known devices -------------------------------------------------------------

function deviceKey(secret: string, scope: string): Buffer {
  return createHmac("sha256", secret).update(`encore-admin-device-v1:${scope}`).digest();
}

const DEVICE = /^d1\.(\d{1,12})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/;

export function signDevice(
  secret: string,
  scope: string,
  now: Date = new Date(),
): { token: string; id: string; expiresAt: Date } {
  const iat = Math.floor(now.getTime() / 1000);
  const id = randomBytes(16).toString("base64url");
  const payload = `d1.${iat}.${id}`;
  return {
    token: `${payload}.${mac(deviceKey(secret, scope), payload)}`,
    id,
    expiresAt: new Date((iat + DEVICE_TTL_SECONDS) * 1000),
  };
}

/** The device's id, or null when the token is missing, forged, from another scope or old. */
export function verifyDevice(
  secret: string,
  scope: string,
  token: string | undefined | null,
  now: Date = new Date(),
): string | null {
  if (!token || token.length > 200) return null;
  const m = DEVICE.exec(token);
  if (!m) return null;
  const [, iatS, id, given] = m;
  const expected = Buffer.from(mac(deviceKey(secret, scope), `d1.${iatS}.${id}`));
  const got = Buffer.from(given);
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null;
  const t = Math.floor(now.getTime() / 1000);
  const iat = Number(iatS);
  if (iat > t + 60 || t - iat >= DEVICE_TTL_SECONDS) return null;
  return id;
}
