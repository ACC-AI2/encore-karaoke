/**
 * This install's home addresses by name: ENCORE_KNOWN_HOSTS, plus the host of
 * NEXT_PUBLIC_APP_URL. Pure and client-safe (no Node APIs, no path aliases), so
 * next.config.ts, the TV page and the server gates all read the same list.
 *
 * ENCORE_KNOWN_HOSTS is a comma-separated list of host names (no scheme, no port)
 * that reach this computer at home. Each entry is either
 *   name          e.g. 192.168.1.50.nip.io   (a nip.io / sslip.io name carries its address)
 *   address=name  e.g. 100.64.0.7=karaoke-box.example.ts.net
 * The first name listed for an address is the one the TV offers when it is opened
 * at that number address (YouTube refuses many karaoke videos on a bare IP, error
 * 150; opened by name they play). Never list a name the internet can reach: the
 * names are also allowed to fetch your own files and to use the first admin sign-in
 * (src/lib/library/media-network.ts).
 *
 * Build time versus run time: next.config.ts hands the raw value to the client
 * bundle (its `env`), so like NEXT_PUBLIC_* values a change needs a rebuild (a dev
 * server restart in development). next.config.ts parses it first, so a malformed
 * value stops the build with the variable's name.
 */

export interface KnownHost {
  /** Lower case, no port. */
  name: string;
  /** The IPv4 address the name stands for, when known; null otherwise. */
  ip: string | null;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOSTNAME = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);
// nip.io and sslip.io answer <anything>.<a.b.c.d or a-b-c-d>.nip.io with that address.
const WILDCARD_DNS =
  /(?:^|[.-])(\d{1,3})[.-](\d{1,3})[.-](\d{1,3})[.-](\d{1,3})\.(?:nip|sslip)\.io$/;

export function isIpv4(host: string): boolean {
  const m = IPV4.exec(host);
  return !!m && m.slice(1).every((o) => Number(o) <= 255);
}

/** The address a nip.io / sslip.io name resolves to ("192-168-1-50.sslip.io" -> "192.168.1.50"). */
export function wildcardDnsIp(name: string): string | null {
  const m = WILDCARD_DNS.exec(name.toLowerCase());
  if (!m) return null;
  const ip = m.slice(1, 5).join(".");
  return isIpv4(ip) ? ip : null;
}

/**
 * Parses ENCORE_KNOWN_HOSTS. Unset or empty: []. A malformed entry throws, naming
 * the variable and the entry's position (never echoing the value).
 */
export function parseKnownHosts(value: string | undefined): KnownHost[] {
  const out: KnownHost[] = [];
  const entries = (value ?? "").split(",").map((e) => e.trim().toLowerCase());
  if (entries.every((e) => e === "")) return out;
  entries.forEach((entry, i) => {
    if (entry === "") return;
    const eq = entry.indexOf("=");
    const name = (eq >= 0 ? entry.slice(eq + 1) : entry).trim();
    const ip = eq >= 0 ? entry.slice(0, eq).trim() : wildcardDnsIp(name);
    const bad = !HOSTNAME.test(name) || isIpv4(name) || (eq >= 0 && !isIpv4(ip ?? ""));
    if (bad) {
      throw new Error(
        `Invalid ENCORE_KNOWN_HOSTS: entry ${i + 1} should be a host name or address=name ` +
          "(no scheme, port or wildcard). See .env.example.",
      );
    }
    if (!out.some((h) => h.name === name)) out.push({ name, ip });
  });
  return out;
}

/** The host name of NEXT_PUBLIC_APP_URL (lower case, no port), or null. */
export function appUrlHostname(appUrl: string | undefined): string | null {
  try {
    const host = new URL(appUrl ?? "").hostname.toLowerCase();
    return host || null;
  } catch {
    return null;
  }
}

/**
 * ENCORE_KNOWN_HOSTS, then NEXT_PUBLIC_APP_URL's host when it is a name (not a
 * number) and not listed already. Throws on a malformed ENCORE_KNOWN_HOSTS.
 */
export function knownHosts(env: {
  ENCORE_KNOWN_HOSTS?: string;
  NEXT_PUBLIC_APP_URL?: string;
}): KnownHost[] {
  const hosts = parseKnownHosts(env.ENCORE_KNOWN_HOSTS);
  const app = appUrlHostname(env.NEXT_PUBLIC_APP_URL);
  if (app && !isIpv4(app) && !app.includes(":") && HOSTNAME.test(app)) {
    if (!hosts.some((h) => h.name === app)) hosts.push({ name: app, ip: wildcardDnsIp(app) });
  }
  return hosts;
}

/**
 * Host names (no port) the dev server must accept for HMR and dev resources
 * (next.config.ts allowedDevOrigins): 127.0.0.1, every known name and its address,
 * and NEXT_PUBLIC_APP_URL's host. Never a wildcard.
 */
export function devOrigins(env: { ENCORE_KNOWN_HOSTS?: string; NEXT_PUBLIC_APP_URL?: string }) {
  const out = new Set<string>(["127.0.0.1"]);
  for (const h of knownHosts(env)) {
    out.add(h.name);
    if (h.ip) out.add(h.ip);
  }
  const app = appUrlHostname(env.NEXT_PUBLIC_APP_URL);
  if (app && !app.includes(":")) out.add(app);
  return [...out];
}

/** The name to reopen a page at, for a page opened at `ip`: the first known name for it. */
export function nameForAddress(ip: string, hosts: readonly KnownHost[]): string | null {
  return hosts.find((h) => h.ip === ip)?.name ?? null;
}

/**
 * The generic fix for a page at a number address when no name is configured:
 * "192.168.1.50.nip.io:4001" (public wildcard DNS that answers with the address
 * in the name). Null for anything but IPv4.
 */
export function nipHint(location: { hostname: string; port: string }): string | null {
  if (!isIpv4(location.hostname)) return null;
  return `${location.hostname}.nip.io${location.port ? `:${location.port}` : ""}`;
}
