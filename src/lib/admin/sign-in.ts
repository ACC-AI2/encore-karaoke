/**
 * What sign-in and the Account page share: the attempt limiters and the messages. Not a
 * "use server" file, so nothing here is callable from a browser.
 */
import "server-only";
import { AttemptLimiter } from "./limiter";
import type { RequestOrigin } from "./origin";

export const WRONG_SIGN_IN = "That username or password is wrong.";
export const tooMany = (retryAfterMs: number) =>
  `Too many wrong attempts. Try again in ${Math.max(1, Math.ceil(retryAfterMs / 60_000))} min.`;
export const defaultAwayFromHome = (address: string | null) =>
  address
    ? `The default password only works on the home address: ${address}. Sign in there, then choose your own password under Account.`
    : "The default password only works on a home address, and none is set up yet. Set NEXT_PUBLIC_APP_URL to this computer's home address (for example http://192.168.1.50:4003) and restart Encore, or set a password with pnpm admin:password.";

/**
 * Two limiters, so neither kind of traffic can lock out the other, and inside each a
 * bucket per caller where we can tell callers apart:
 *
 * - A browser with a valid "known device" cookie (set on its last successful sign-in,
 *   ./guard.ts) has its own bucket: 10 wrong tries per 5 minutes at home, 5 per 15
 *   through the tunnel, and it never counts toward or is stopped by the tunnel's global
 *   cap. A guest flooding sign-in can't lock the owner's own phone or laptop out.
 * - Direct (LAN/Tailscale) without that cookie: no header says who the client is
 *   (X-Forwarded-For is whatever the client sends), so these share ONE counter: 10 wrong
 *   tries per 5 minutes. A device that keeps guessing keeps that counter full for as long
 *   as it keeps going; then only a known device (or `pm2 restart encore-prod`, which
 *   clears every counter) gets in. A successful sign-in from a new device doesn't empty
 *   it for everyone; it only gives back its own attempt.
 * - Through the public tunnel (only reachable with ENCORE_ADMIN_PUBLIC on) without the
 *   cookie: keyed by CF-Connecting-IP, 5 per address and 30 in all per 15 minutes.
 * A direct client that adds a fake CF-Connecting-IP is treated as tunnel traffic:
 * a 404 while the admin isn't public, and the tunnel's limits when it is.
 */
const g = globalThis as unknown as {
  __encoreAdminLimiters?: { direct: AttemptLimiter; tunnel: AttemptLimiter };
};
function limiters() {
  return (g.__encoreAdminLimiters ??= {
    direct: new AttemptLimiter({ perIp: 10, windowMs: 5 * 60_000 }),
    tunnel: new AttemptLimiter({ perIp: 5, global: 30, windowMs: 15 * 60_000 }),
  });
}

/** Which bucket an attempt goes against, and whether that bucket is the caller's own. */
function limiterSlot(origin: RequestOrigin, deviceId: string | null) {
  const which = origin.via;
  if (deviceId) return { which, key: `device:${deviceId}`, global: false, own: true };
  if (which === "tunnel") return { which, key: `ip:${origin.ip}`, global: true, own: true };
  return { which, key: "direct", global: false, own: false };
}

export type Attempt =
  | { allowed: false; retryAfterMs: number }
  | {
      allowed: true;
      /** The password was right: give the attempt back (and empty the caller's own bucket). */
      succeed(): void;
    };

/**
 * Counts one attempt NOW, synchronously, before any await: call it before checking the
 * password. Every failed attempt counts, whatever username it used: the key is who is
 * asking, never what they typed. The Account page's "current password" check uses the
 * same counters, so a stolen session can't guess faster than the sign-in page allows.
 */
export function reserveAttempt(origin: RequestOrigin, deviceId: string | null): Attempt {
  const slot = limiterSlot(origin, deviceId);
  const lim = limiters()[slot.which];
  const r = lim.reserve(slot.key, { global: slot.global });
  if (!r.allowed) return r;
  return {
    allowed: true,
    succeed: () => {
      r.release();
      if (slot.own) lim.succeed(slot.key);
    },
  };
}

/** A text field from a submitted form; anything else (a file, nothing, no form) is "". */
export function formField(form: unknown, name: string): string {
  const v = form instanceof FormData ? form.get(name) : null;
  return typeof v === "string" ? v : "";
}
