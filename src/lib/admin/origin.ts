/**
 * Where an admin request came from, and what that allows. Pure, so it is unit-tested.
 *
 * - Through the public Cloudflare tunnel: Cloudflare sets `CF-Connecting-IP` to the
 *   visitor's address and overwrites any value the visitor sent, so it is the address
 *   to limit by. These requests are refused outright (a 404) unless
 *   ENCORE_ADMIN_PUBLIC is on, and when allowed they share a global failure cap.
 * - Without `CF-Connecting-IP`: a direct request on the home LAN or Tailscale. Next
 *   only adds `X-Forwarded-For` when a request has none, so `ip` here is whatever the
 *   client says: informational only, never a limiter key (direct sign-ins share one
 *   counter, see actions/auth.ts), and never counted against the tunnel's limits.
 * A LAN client that fakes `CF-Connecting-IP` only makes things stricter for itself:
 * a 404 while the admin isn't public, the tunnel's limits when it is.
 */

import { mediaNetworkConfig, mediaRequestAllowed } from "../library/media-network";
import { defaultAllowed } from "./credentials";

export type RequestOrigin = { via: "tunnel"; ip: string } | { via: "direct"; ip: string };

interface HeaderLike {
  get(name: string): string | null;
}

export function requestOrigin(h: HeaderLike): RequestOrigin {
  const cf = h.get("cf-connecting-ip")?.trim();
  if (cf) return { via: "tunnel", ip: cf.slice(0, 64) };
  const xff = h.get("x-forwarded-for")?.split(",")[0]?.trim();
  return { via: "direct", ip: (xff || h.get("x-real-ip")?.trim() || "direct").slice(0, 64) };
}

/** ENCORE_ADMIN_PUBLIC: off unless set to 1, true, yes or on. */
export function adminIsPublic(env: Record<string, string | undefined> = process.env): boolean {
  return /^(1|true|yes|on)$/i.test(env.ENCORE_ADMIN_PUBLIC?.trim() ?? "");
}

/** May this request see the admin area at all? */
export function originAllowed(
  origin: RequestOrigin,
  env: Record<string, string | undefined> = process.env,
): boolean {
  return origin.via === "direct" || adminIsPublic(env);
}

/**
 * The cookie's Secure flag, from configuration rather than a request header: a
 * production server whose public URL is https, or a request through the tunnel
 * (Cloudflare serves the public hostname over https).
 */
export function cookieSecure(
  origin: RequestOrigin,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const httpsApp = (env.NEXT_PUBLIC_APP_URL ?? "").trim().toLowerCase().startsWith("https:");
  return (env.NODE_ENV === "production" && httpsApp) || origin.via === "tunnel";
}

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const WITH_PORT = /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+):\d{1,5}$/;

/**
 * The hosts the default sign-in (admin / admin) accepts: the same home hosts as library
 * media (../library/media-network.ts: ENCORE_MEDIA_HOSTS, else this install's
 * ENCORE_KNOWN_HOSTS names and an http NEXT_PUBLIC_APP_URL at a home address, on the
 * production and dev ports), but only entries with an explicit port; a bare name in
 * ENCORE_MEDIA_HOSTS is ignored here. Nothing configured: no host qualifies, so the
 * default sign-in is refused everywhere until NEXT_PUBLIC_APP_URL (or a list) is set. Outside production, and only with
 * ENCORE_ADMIN_ALLOW_DEFAULT on (a server Playwright starts on 127.0.0.1), localhost,
 * 127.0.0.1 and [::1] count too, with a port. Production never accepts them: a proxy in
 * front of it could rewrite Host to its upstream (localhost:4003).
 */
export function defaultSignInHosts(env: Record<string, string | undefined> = process.env): {
  listed: string[];
  localhost: boolean;
} {
  return {
    listed: [...mediaNetworkConfig(env).hosts].filter((h) => WITH_PORT.test(h)),
    localhost: env.NODE_ENV !== "production" && defaultAllowed(env),
  };
}

export type DefaultSignInVerdict =
  | { ok: true }
  /** Through the tunnel, or for the public hostname: answer as if the password were wrong. */
  | { ok: false; reason: "internet" }
  /** A home-network request on a name that isn't listed: say which address to use. */
  | { ok: false; reason: "host"; address: string | null };

/**
 * May the default sign-in be used on this request? Only at home: its Host must be on
 * defaultSignInHosts() and it must carry no mark of the Cloudflare tunnel and not be for
 * the public hostname (the media gate's checks). ENCORE_MEDIA_ALLOW_INTERNET is ignored
 * here: admin / admin never works from the internet.
 */
export function defaultSignInVerdict(
  h: HeaderLike,
  env: Record<string, string | undefined> = process.env,
): DefaultSignInVerdict {
  const { listed, localhost } = defaultSignInHosts(env);
  const host = (h.get("host") ?? "").trim().toLowerCase();
  const hosts = new Set(listed);
  if (localhost && WITH_PORT.test(host) && LOCAL_NAMES.has(host.replace(/:\d{1,5}$/, "")))
    hosts.add(host);
  const v = mediaRequestAllowed(h, { ...mediaNetworkConfig(env), hosts, allowInternet: false });
  if (v.ok) return { ok: true };
  if (v.reason !== "host") return { ok: false, reason: "internet" };
  const port = /:(\d{1,5})$/.exec(host)?.[1];
  const suggest = listed.find((x) => port && x.endsWith(`:${port}`)) ?? listed[0];
  return { ok: false, reason: "host", address: suggest ? `http://${suggest}/admin` : null };
}
