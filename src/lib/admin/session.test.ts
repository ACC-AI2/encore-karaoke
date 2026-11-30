import { describe, expect, it } from "vitest";
import { credentialStamp, DEFAULT_CREDENTIALS, type Credentials } from "./credentials";
import {
  DEFAULT_SESSION_TTL_SECONDS,
  DEVICE_COOKIE,
  DEVICE_TTL_SECONDS,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  sessionScope,
  signDevice,
  signSession,
  verifyDevice,
  verifySession,
} from "./session";

const FILE = "/srv/encore/admin-credentials.json";
const custom: Credentials = {
  kind: "custom",
  username: "sam",
  hash: `scrypt$16384$8$1$${"a".repeat(22)}$${"b".repeat(43)}`,
  changedAt: null,
};
const keys = { credential: credentialStamp(custom, FILE), secret: "s".repeat(64) };
const t0 = new Date("2026-11-28T10:00:00Z");
const at = (secondsLater: number) => new Date(t0.getTime() + secondsLater * 1000);

describe("session tokens", () => {
  it("verifies a fresh token and reports its expiry", () => {
    const { token, expiresAt } = signSession(keys, t0);
    expect(expiresAt.getTime() - t0.getTime()).toBe(SESSION_TTL_SECONDS * 1000);
    expect(verifySession(keys, token, at(60))).toEqual({ ok: true, expiresAt });
  });

  it("refuses a token at and after its expiry", () => {
    const { token } = signSession(keys, t0, 3600);
    expect(verifySession(keys, token, at(3599)).ok).toBe(true);
    expect(verifySession(keys, token, at(3600))).toEqual({ ok: false, reason: "expired" });
    expect(verifySession(keys, token, at(10 * 86400))).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses a missing or malformed token", () => {
    expect(verifySession(keys, undefined, t0)).toEqual({ ok: false, reason: "missing" });
    expect(verifySession(keys, "", t0)).toEqual({ ok: false, reason: "missing" });
    for (const bad of [
      "v1",
      "v1.1.2.3.4",
      "x".repeat(500),
      "v2.1.2.AAAAAAAAAAAAAAAA." + "a".repeat(43),
    ])
      expect(verifySession(keys, bad, t0).ok).toBe(false);
  });

  it("refuses any tampering with the payload or the signature", () => {
    const { token } = signSession(keys, t0);
    const [v, iat, exp, nonce, mac] = token.split(".");
    const later = String(Number(exp) + 86400 * 365);
    const flip = (s: string) => (s[0] === "A" ? "B" : "A") + s.slice(1);
    for (const forged of [
      [v, iat, later, nonce, mac].join("."), // extended expiry
      [v, String(Number(iat) + 1), exp, nonce, mac].join("."),
      [v, iat, exp, flip(nonce), mac].join("."),
      [v, iat, exp, nonce, flip(mac)].join("."),
    ])
      expect(verifySession(keys, forged, at(1))).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("is signed out by a new secret, a new password, a new username or a reset to the default", () => {
    const { token } = signSession(keys, t0);
    const under = (c: Credentials, file = FILE) =>
      verifySession({ ...keys, credential: credentialStamp(c, file) }, token, at(1)).ok;
    expect(under(custom)).toBe(true);
    expect(verifySession({ ...keys, secret: "t".repeat(64) }, token, at(1)).ok).toBe(false);
    expect(under({ ...custom, hash: custom.hash.replace(/b{43}$/, "c".repeat(43)) })).toBe(false);
    expect(under({ ...custom, username: "jk2" })).toBe(false);
    expect(under(DEFAULT_CREDENTIALS)).toBe(false); // the file was deleted
    expect(under(custom, "/elsewhere/admin-credentials.json")).toBe(false);
  });

  it("a default session's epoch is part of its stamp: a new epoch signs it out", () => {
    const at1 = { ...keys, credential: credentialStamp(DEFAULT_CREDENTIALS, FILE, "epoch-1") };
    const at2 = { ...keys, credential: credentialStamp(DEFAULT_CREDENTIALS, FILE, "epoch-2") };
    expect(verifySession(at2, signSession(at1, t0).token, at(1)).ok).toBe(false);
  });

  it("refuses a session issued for longer than its kind allows (an hour for the default)", () => {
    const day = signSession(keys, t0).token;
    expect(verifySession(keys, day, at(1), DEFAULT_SESSION_TTL_SECONDS)).toEqual({
      ok: false,
      reason: "expired",
    });
    const hour = signSession(keys, t0, DEFAULT_SESSION_TTL_SECONDS).token;
    expect(verifySession(keys, hour, at(1), DEFAULT_SESSION_TTL_SECONDS).ok).toBe(true);
  });

  it("the scope is NODE_ENV and the port; dev and production cookies have different names", () => {
    expect(sessionScope({ NODE_ENV: "production", PORT: "4003" })).toBe("production:4003");
    expect(sessionScope({ NODE_ENV: "development", PORT: "4001" })).toBe("development:4001");
    // Vitest runs with NODE_ENV=test: the non-production names.
    expect(SESSION_COOKIE).toBe("encore_admin_dev");
    expect(DEVICE_COOKIE).toBe("encore_admin_device_dev");
  });

  it("keeps the dev and production servers' default sessions apart", () => {
    const dev = {
      secret: keys.secret,
      credential: credentialStamp(DEFAULT_CREDENTIALS, "/a/dev.json"),
    };
    const prod = {
      secret: keys.secret,
      credential: credentialStamp(DEFAULT_CREDENTIALS, "/b/prod.json"),
    };
    expect(verifySession(prod, signSession(dev, t0).token, at(1)).ok).toBe(false);
  });

  it("refuses validly signed tokens that claim too long a life or come from the future", () => {
    const long = signSession(keys, t0, SESSION_TTL_SECONDS + 1).token;
    expect(verifySession(keys, long, at(1))).toEqual({ ok: false, reason: "expired" });
    const future = signSession(keys, at(3600)).token;
    expect(verifySession(keys, future, t0)).toEqual({ ok: false, reason: "expired" });
  });

  it("makes a different token every time", () => {
    expect(signSession(keys, t0).token).not.toBe(signSession(keys, t0).token);
  });
});

describe("known-device tokens", () => {
  const secret = "s".repeat(64);
  it("verify for the same secret and scope, until they are 180 days old", () => {
    const { token, id } = signDevice(secret, "production:4003", t0);
    expect(verifyDevice(secret, "production:4003", token, at(60))).toBe(id);
    expect(verifyDevice(secret, "production:4003", token, at(DEVICE_TTL_SECONDS - 1))).toBe(id);
    expect(verifyDevice(secret, "production:4003", token, at(DEVICE_TTL_SECONDS))).toBeNull();
  });

  it("refuse another scope, another secret, tampering and garbage", () => {
    const { token } = signDevice(secret, "production:4003", t0);
    expect(verifyDevice(secret, "development:4001", token, at(1))).toBeNull();
    expect(verifyDevice("t".repeat(64), "production:4003", token, at(1))).toBeNull();
    const [d, iat, id, mac] = token.split(".");
    const flip = (x: string) => (x[0] === "A" ? "B" : "A") + x.slice(1);
    expect(
      verifyDevice(secret, "production:4003", [d, iat, flip(id), mac].join("."), at(1)),
    ).toBeNull();
    for (const bad of [undefined, "", "d1", "x".repeat(300)])
      expect(verifyDevice(secret, "production:4003", bad, at(1))).toBeNull();
  });
});
