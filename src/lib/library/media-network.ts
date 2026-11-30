/**
 * Which requests may fetch library media (POST /api/media/ticket, GET /media/...):
 * fail closed. Pure, so it is unit-tested.
 *
 * A request is served only when its Host header is one of the media hosts and it
 * carries no mark of the public tunnel (Cloudflare's CF-Connecting-IP, CF-Ray,
 * CF-Visitor, CF-IPCountry, CF-Warp-Tag-Id, or a CDN-Loop naming Cloudflare), and its
 * Host is not the public app hostname (NEXT_PUBLIC_APP_URL when it is https).
 *
 * The media hosts (host:port) are ENCORE_MEDIA_HOSTS when it is set (a comma list,
 * used as is). Otherwise they are derived, never guessed (defaultMediaHosts):
 *   - every name in ENCORE_KNOWN_HOSTS and its address, on the production and dev
 *     ports (ENCORE_PROD_PORT, default 4003; ENCORE_PORT, default 4001);
 *   - NEXT_PUBLIC_APP_URL's exact host:port, when it is http and plainly a home
 *     address (a private IPv4, a nip.io/sslip.io name for one, or a .local, .lan,
 *     .home.arpa or .internal name, or a single-label name). An https or public-looking
 *     app URL adds nothing: it is the address the internet uses.
 * Nothing configured means no media hosts: files don't play and the first admin
 * sign-in is refused (./admin/origin.ts reuses this list) until one of the two is set.
 * Never localhost or 127.0.0.1: a reverse proxy that rewrites Host to its upstream
 * (localhost:4003) would pass the gate. For local tests, set ENCORE_MEDIA_HOSTS.
 *
 * The Host allowlist is what stops DNS rebinding (a web page on the internet whose name
 * suddenly points at this computer would arrive with its own name as Host) and what
 * catches a tunnel or proxy that doesn't add Cloudflare's headers.
 *
 * ENCORE_MEDIA_ALLOW_INTERNET=1 lets tunnel requests and the public hostname through as
 * well. Off by default. Even then the ticket route serves only a trusted screen
 * (trusted_tv_devices), the TV of the room playing the song.
 */
import { isIpv4, parseKnownHosts, wildcardDnsIp } from "../known-hosts";

type Env = Record<string, string | undefined>;

export const DEFAULT_PROD_PORT = 4003;
export const DEFAULT_DEV_PORT = 4001;

function port(value: string | undefined, fallback: number, name: string): number {
  const v = value?.trim();
  if (!v) return fallback;
  const n = Number(v);
  if (!/^\d{1,5}$/.test(v) || n < 1 || n > 65535) {
    throw new Error(`Invalid ${name}: a port number from 1 to 65535. See .env.example.`);
  }
  return n;
}

/** The production and dev ports (ENCORE_PROD_PORT, ENCORE_PORT), production first. */
export function appPorts(env: Env = process.env): number[] {
  const prod = port(env.ENCORE_PROD_PORT, DEFAULT_PROD_PORT, "ENCORE_PROD_PORT");
  const dev = port(env.ENCORE_PORT, DEFAULT_DEV_PORT, "ENCORE_PORT");
  return prod === dev ? [prod] : [prod, dev];
}

/** A private IPv4 (10/8, 172.16/12, 192.168/16, 100.64/10): never loopback or public. */
export function isPrivateIpv4(ip: string): boolean {
  if (!isIpv4(ip)) return false;
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

/**
 * Is this host name plainly a home address? Private IPv4s, nip.io/sslip.io names for
 * one, single-label names and the home-only suffixes. Not .ts.net: Tailscale Funnel
 * can put those on the internet, so they count only when listed in ENCORE_KNOWN_HOSTS.
 */
export function looksLikeHomeHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (isIpv4(h)) return isPrivateIpv4(h);
  const wild = wildcardDnsIp(h);
  if (wild) return isPrivateIpv4(wild);
  if (h === "localhost" || h.includes(":")) return false;
  if (!h.includes(".")) return true;
  return /\.(local|lan|home\.arpa|internal)$/.test(h);
}

/** NEXT_PUBLIC_APP_URL when it is http and plainly a home address; otherwise null. */
function homeAppUrl(env: Env): URL | null {
  try {
    const u = new URL(env.NEXT_PUBLIC_APP_URL ?? "");
    return u.protocol === "http:" && looksLikeHomeHost(u.hostname) ? u : null;
  } catch {
    return null;
  }
}

/** The media hosts when ENCORE_MEDIA_HOSTS is unset (see the top of this file). */
export function defaultMediaHosts(env: Env = process.env): string[] {
  const ports = appPorts(env);
  const hosts = parseKnownHosts(env.ENCORE_KNOWN_HOSTS);
  const app = homeAppUrl(env);
  const out = new Set<string>();
  if (app) {
    const name = app.hostname.toLowerCase();
    out.add(app.host.toLowerCase());
    hosts.push({ name, ip: isIpv4(name) ? null : wildcardDnsIp(name) });
  }
  for (const h of hosts) {
    for (const p of ports) {
      out.add(`${h.name}:${p}`);
      if (h.ip) out.add(`${h.ip}:${p}`);
    }
  }
  return [...out];
}

const TUNNEL_HEADERS = [
  "cf-connecting-ip",
  "cf-ray",
  "cf-visitor",
  "cf-ipcountry",
  "cf-warp-tag-id",
];

export interface MediaNetworkConfig {
  hosts: ReadonlySet<string>;
  allowInternet: boolean;
  publicHost: string | null;
}

const on = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v?.trim() ?? "");

export function mediaNetworkConfig(
  env: Record<string, string | undefined> = process.env,
): MediaNetworkConfig {
  const listed = (env.ENCORE_MEDIA_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  let publicHost: string | null = null;
  try {
    const u = new URL(env.NEXT_PUBLIC_APP_URL ?? "");
    if (u.protocol === "https:") publicHost = u.host.toLowerCase();
  } catch {
    publicHost = null;
  }
  return {
    hosts: new Set(listed.length ? listed : defaultMediaHosts(env)),
    allowInternet: on(env.ENCORE_MEDIA_ALLOW_INTERNET),
    publicHost,
  };
}

interface HeaderLike {
  get(name: string): string | null;
}

export type NetworkVerdict =
  { ok: true } | { ok: false; reason: "host" | "tunnel" | "public_host" };

export function mediaRequestAllowed(h: HeaderLike, cfg: MediaNetworkConfig): NetworkVerdict {
  const host = (h.get("host") ?? "").trim().toLowerCase();
  const tunnel =
    TUNNEL_HEADERS.some((name) => h.get(name) !== null) ||
    /cloudflare/i.test(h.get("cdn-loop") ?? "");
  if (cfg.allowInternet) {
    if (host && (cfg.hosts.has(host) || host === cfg.publicHost)) return { ok: true };
    return { ok: false, reason: "host" };
  }
  if (tunnel) return { ok: false, reason: "tunnel" };
  if (cfg.publicHost && host === cfg.publicHost) return { ok: false, reason: "public_host" };
  if (!host || !cfg.hosts.has(host)) return { ok: false, reason: "host" };
  return { ok: true };
}
