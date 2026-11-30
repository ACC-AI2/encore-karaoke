import type { KnownHost } from "@/lib/known-hosts";
import { INSTALL_HOSTS, namedOrigin } from "@/lib/install-hosts";
import { isNumericHost } from "../tv/tv-parts";

/**
 * The other things that decide whether songs play on this device, as far as
 * a page can tell. Pure functions over what the browser exposes, so they test
 * without a browser.
 */

export type OriginCheck =
  | { kind: "named"; host: string }
  /** A bare IP: YouTube refuses most karaoke embeds here (error 150). */
  | { kind: "numeric"; host: string; named: string | null };

export function originCheck(
  location: Pick<Location, "hostname" | "port" | "protocol">,
  hosts: readonly KnownHost[] = INSTALL_HOSTS,
): OriginCheck {
  const host = location.hostname;
  if (!isNumericHost(host)) return { kind: "named", host };
  return { kind: "numeric", host, named: namedOrigin(location, hosts) };
}

export type WakeLockCheck =
  | "available" // secure page and the browser has the API
  | "needs-https" // the API exists only on HTTPS pages (and localhost)
  | "unsupported"; // secure page, but this browser has no Wake Lock API

export function wakeLockCheck(isSecureContext: boolean, hasWakeLockApi: boolean): WakeLockCheck {
  if (hasWakeLockApi) return "available";
  return isSecureContext ? "unsupported" : "needs-https";
}

/**
 * The browser's own answer for media elements, where it gives one
 * (navigator.getAutoplayPolicy; Firefox has it, Chrome and Safari don't).
 * "unknown" means the browser doesn't say, not that autoplay is blocked.
 */
export type AutoplayCheck = "allowed" | "allowed-muted" | "disallowed" | "unknown";

interface AutoplayNavigator {
  getAutoplayPolicy?: (type: "mediaelement") => string;
}

export function autoplayCheck(nav: AutoplayNavigator): AutoplayCheck {
  if (typeof nav.getAutoplayPolicy !== "function") return "unknown";
  try {
    const p = nav.getAutoplayPolicy("mediaelement");
    return p === "allowed" || p === "allowed-muted" || p === "disallowed" ? p : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Which browser's cookie steps to open first. Only orders the advice; it is
 * never shown as a finding. iOS browsers other than Safari and anything
 * unrecognised get "other" (all steps, none opened).
 */
export type BrowserFamily = "chrome" | "edge" | "safari" | "firefox" | "other";

export function browserFamily(userAgent: string): BrowserFamily {
  const ua = userAgent;
  if (/CriOS|FxiOS|EdgiOS|OPR\/|Opera|SamsungBrowser/.test(ua)) return "other";
  if (/Edg\//.test(ua)) return "edge";
  if (/Firefox\//.test(ua)) return "firefox";
  if (/Chrome\/|Chromium\//.test(ua)) return "chrome";
  if (/Safari\//.test(ua) && /Version\//.test(ua)) return "safari";
  return "other";
}

/** The origin without the scheme, for display: "karaoke-box.example.ts.net:4001". */
export function displayOrigin(origin: string): string {
  return origin.replace(/^https?:\/\//, "");
}
