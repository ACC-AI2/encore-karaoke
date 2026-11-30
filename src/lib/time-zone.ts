/**
 * The household's time zone, ENCORE_TZ (an IANA name such as Europe/London), used by
 * the app, the worker and the lighting bridge: the admin's dates and times, the
 * worker's nightly refresh (04:00) and night window for re-checks, and the bridge's
 * New Year midnight. Default: the server's own time zone.
 *
 * Client-safe. The browser can't know the server's zone, so next.config.ts resolves
 * ENCORE_TZ (or the server's zone) at build time and compiles the result in: server
 * and browser then render the same text. The worker and bridge resolve it when they
 * start, from .env.local, with the same default.
 */

/** The zone this process runs in ("UTC" when the runtime can't say). */
export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * ENCORE_TZ, checked: blank means the system zone; anything that isn't a time zone
 * throws, naming the variable.
 */
export function resolveTimeZone(value: string | undefined): string {
  const tz = value?.trim();
  if (!tz) return systemTimeZone();
  if (!isTimeZone(tz)) {
    throw new Error(
      "Invalid ENCORE_TZ: an IANA time zone name such as Europe/London. See .env.example.",
    );
  }
  return tz;
}

/**
 * The household zone for code that must not throw at load (UI formatting): ENCORE_TZ
 * when it is a time zone, otherwise the system zone. next.config.ts has already
 * refused a malformed value at build time.
 */
export function homeTimeZone(value: string | undefined = process.env.ENCORE_TZ): string {
  const tz = value?.trim();
  return tz && isTimeZone(tz) ? tz : systemTimeZone();
}

/** How a label names the zone: "Europe/London time", "UTC". */
export function timeZoneLabel(tz: string): string {
  return tz === "UTC" || tz === "Etc/UTC" ? "UTC" : `${tz.replace(/_/g, " ")} time`;
}
