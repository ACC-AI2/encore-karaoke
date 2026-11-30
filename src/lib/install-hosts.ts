/**
 * This install's names as the browser sees them: ENCORE_KNOWN_HOSTS and
 * NEXT_PUBLIC_APP_URL, compiled into the bundle by next.config.ts (see
 * ./known-hosts.ts). Client-safe and small, so the TV and the admin both use it.
 */
import { knownHosts, nameForAddress, nipHint, type KnownHost } from "./known-hosts";

/**
 * Parsed once per bundle. Fixed on purpose: the "reopen by name" button never builds
 * a name from whatever host the page happens to be on, and every name here is also
 * one the dev server allows (the same function feeds next.config.ts allowedDevOrigins).
 */
function installHosts(): KnownHost[] {
  try {
    return knownHosts({
      ENCORE_KNOWN_HOSTS: process.env.ENCORE_KNOWN_HOSTS,
      NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    });
  } catch {
    return []; // next.config.ts already refused a malformed value at build time
  }
}

export const INSTALL_HOSTS: readonly KnownHost[] = installHosts();

/** The same page by name, for a page opened at one of this install's addresses; otherwise null. */
export function namedOrigin(
  location: Pick<Location, "hostname" | "port" | "protocol">,
  hosts: readonly KnownHost[] = INSTALL_HOSTS,
): string | null {
  const name = nameForAddress(location.hostname, hosts);
  if (!name) return null;
  const port = location.port ? `:${location.port}` : "";
  return `${location.protocol}//${name}${port}`;
}

/** What to tell someone at a number address with no configured name to offer. */
export function noNameAdvice(
  location: Pick<Location, "hostname" | "port">,
  what = "Encore on this screen",
): string {
  const nip = nipHint(location);
  return nip
    ? `Open ${what} by a name instead, for example ${nip} (the same address with .nip.io added) or this computer's network name.`
    : `Open ${what} by a name instead, such as this computer's network name.`;
}
