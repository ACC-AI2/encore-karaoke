/**
 * Security headers for every response, built by next.config.ts. Pure (no
 * process.env, no Next imports), so the production policy can be unit-tested
 * byte for byte (security-headers.test.ts) and checked live by
 * e2e/headers.spec.ts. Production headers are computed at `next build` and
 * stored in the routes manifest, so a change to NEXT_PUBLIC_SUPABASE_URL needs a
 * rebuild (it does anyway: NEXT_PUBLIC_* values are inlined into the bundles).
 */

export interface HeaderOptions {
  /** `next dev`: adds what the dev server and the in-browser mock need. */
  dev: boolean;
  /** NEXT_PUBLIC_SUPABASE_URL, if set. */
  supabaseUrl?: string;
}

export interface Header {
  key: string;
  value: string;
}

/** The Supabase project's REST (https) and Realtime (wss) origins. */
function supabaseOrigins(raw: string | undefined): string[] {
  if (!raw) return [];
  try {
    const url = new URL(raw);
    const ws = url.protocol === "https:" ? "wss:" : "ws:";
    return [url.origin, `${ws}//${url.host}`];
  } catch {
    return [];
  }
}

export const YT_FRAMES = ["https://www.youtube.com", "https://www.youtube-nocookie.com"];

// Script policy: 'unsafe-inline', not nonces. With cacheComponents every route is
// partially prerendered, and the Next docs say PPR is incompatible with a nonce CSP
// (the static shell's inline scripts are built before any request has a nonce).
// Hashes can't cover the per-request RSC payload scripts either. So inline scripts
// are allowed; what the policy still enforces: scripts only from this origin and
// YouTube's player hosts, no eval in production, no plugins, no <base> hijack,
// forms post only here, and no framing of our pages.
export function contentSecurityPolicy({
  dev,
  supabaseUrl,
}: HeaderOptions): Record<string, string[]> {
  return {
    "default-src": ["'self'"],
    "script-src": [
      "'self'",
      "'unsafe-inline'",
      "https://www.youtube.com",
      "https://s.ytimg.com",
      // React needs eval in development only (rebuilding server error stacks).
      ...(dev ? ["'unsafe-eval'"] : []),
    ],
    // React style={} attributes and next/font's inline @font-face need inline styles.
    "style-src": ["'self'", "'unsafe-inline'"],
    // Video thumbnails (catalogue, songs) and channel avatars (admin).
    "img-src": ["'self'", "data:", "blob:", "https://i.ytimg.com", "https://yt3.ggpht.com"],
    // next/font self-hosts the Google fonts under /_next/static/media.
    "font-src": ["'self'"],
    "connect-src": [
      "'self'",
      ...supabaseOrigins(supabaseUrl),
      // The dev server's HMR websocket (same host, any of the LAN/Tailscale names).
      ...(dev ? ["ws:"] : []),
      // The mock's library songs are blob: URLs (src/lib/room/mock-client.ts getMedia),
      // which the CDG player fetches. Development only.
      ...(dev ? ["blob:"] : []),
    ],
    "frame-src": YT_FRAMES,
    // Library songs play in an <audio>: from this origin in production, and from the
    // mock's blob: URLs in development.
    "media-src": ["'self'", ...(dev ? ["blob:"] : [])],
    "manifest-src": ["'self'"],
    "worker-src": ["'self'"],
    "object-src": ["'none'"],
    "base-uri": ["'self'"],
    "form-action": ["'self'"],
    "frame-ancestors": ["'none'"],
  };
}

export function serializeCsp(policy: Record<string, string[]>, extra: string[] = []): string {
  return [...Object.entries(policy).map(([k, v]) => `${k} ${v.join(" ")}`), ...extra].join("; ");
}

const quoted = YT_FRAMES.map((o) => `"${o}"`).join(" ");
export const permissionsPolicy = [
  // What the YouTube player iframe asks for, delegated to YouTube only.
  `autoplay=(self ${quoted})`,
  `encrypted-media=(self ${quoted})`,
  `fullscreen=(self ${quoted})`,
  `picture-in-picture=(self ${quoted})`,
  // The TV page keeps the screen awake.
  "screen-wake-lock=(self)",
  // Nothing in Encore uses these.
  "camera=()",
  "microphone=()",
  "geolocation=()",
  "payment=()",
  "usb=()",
  "serial=()",
  "hid=()",
  // Only features Chromium recognises: an unknown one logs a console error per page.
].join(", ");

export function securityHeaders(options: HeaderOptions): Header[] {
  return [
    { key: "Content-Security-Policy", value: serializeCsp(contentSecurityPolicy(options)) },
    // Not no-referrer: YouTube refuses embeds that arrive without a referrer.
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "DENY" }, // frame-ancestors for old browsers
    { key: "Permissions-Policy", value: permissionsPolicy },
    // No HSTS here: the origin is plain HTTP on the LAN and behind the tunnel. HSTS and
    // "Always use HTTPS" belong at the edge in front of it (Cloudflare, when there is one).
  ];
}

/**
 * Reached over HTTPS (the Cloudflare Tunnel sets X-Forwarded-Proto: https): the same
 * CSP plus upgrade-insecure-requests. Not on plain-HTTP LAN origins, where it would
 * break same-origin loads.
 */
export function httpsContentSecurityPolicy(options: HeaderOptions): string {
  return serializeCsp(contentSecurityPolicy(options), ["upgrade-insecure-requests"]);
}
