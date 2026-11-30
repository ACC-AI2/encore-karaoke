import type { NextConfig } from "next";
import { devOrigins, parseKnownHosts } from "./src/lib/known-hosts";
import { resolveTimeZone } from "./src/lib/time-zone";
import { httpsContentSecurityPolicy, securityHeaders } from "./src/lib/security-headers";

const isDev = process.env.NODE_ENV === "development";

// Production (PM2 "encore-prod") builds into and serves from its own directories, so
// an ad-hoc `pnpm build` (CI, a build-health check) can't rewrite the files
// the live server is reading. Dev writes to .next/dev and plain `next build` to .next,
// as before. Two slots, .next-prod-a and .next-prod-b: `pnpm deploy:local` builds into
// the idle one and switches the .next-prod symlink only after the build succeeded, so a
// failed build never breaks the running server. (The slot name is compiled into the
// server bundles, so a finished build can't be renamed.) See scripts/deploy-local.sh.
const PROD_DIST_DIRS = [".next-prod-a", ".next-prod-b"];
const prodDistDir = PROD_DIST_DIRS.find((d) => d === process.env.ENCORE_DIST_DIR);

// Security headers: src/lib/security-headers.ts (pure, unit-tested). Production
// headers are computed at `next build`, so a change to NEXT_PUBLIC_SUPABASE_URL needs
// a rebuild.
const headerOptions = { dev: isDev, supabaseUrl: process.env.NEXT_PUBLIC_SUPABASE_URL };

// This install's home names (src/lib/known-hosts.ts). Parsed here first so a malformed
// value stops the build (or the dev server) with the variable's name, then handed to
// the browser bundle: the TV's "reopen by name" button reads it.
const knownHostsEnv = {
  ENCORE_KNOWN_HOSTS: process.env.ENCORE_KNOWN_HOSTS ?? "",
  NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
};
parseKnownHosts(knownHostsEnv.ENCORE_KNOWN_HOSTS);

// The household's time zone (src/lib/time-zone.ts): ENCORE_TZ, else this server's own.
// Resolved here, once, so the browser formats admin times in the same zone as the
// server (it can't know the server's zone itself). A change needs a rebuild.
const homeTimeZone = resolveTimeZone(process.env.ENCORE_TZ);

const nextConfig: NextConfig = {
  cacheComponents: true,
  env: { ENCORE_KNOWN_HOSTS: knownHostsEnv.ENCORE_KNOWN_HOSTS, ENCORE_TZ: homeTimeZone },
  partialPrefetching: true,
  poweredByHeader: false,
  ...(prodDistDir
    ? {
        distDir: prodDistDir,
        // Its own tsconfig, so the build doesn't add .next-prod type globs to
        // tsconfig.json (where they'd collide with .next's in `pnpm typecheck`).
        typescript: { tsconfigPath: "tsconfig.prod.json" },
      }
    : {}),
  async headers() {
    return [
      { source: "/:path*", headers: securityHeaders(headerOptions) },
      {
        // Reached over HTTPS (the Cloudflare Tunnel sets X-Forwarded-Proto: https):
        // also upgrade any stray http:// subresource. Not on plain-HTTP LAN origins,
        // where it would break same-origin loads. Same key, so this one wins.
        source: "/:path*",
        has: [{ type: "header", key: "x-forwarded-proto", value: "https" }],
        headers: [
          { key: "Content-Security-Policy", value: httpsContentSecurityPolicy(headerOptions) },
        ],
      },
      // Admin pages and API answers are per-user and must never be cached by the
      // browser or the edge.
      { source: "/admin/:path*", headers: [{ key: "Cache-Control", value: "no-store" }] },
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "no-store" }] },
    ];
  },
  // Don't let `next dev` write its coding-assistant rules file into the repo; Next's
  // version-matched docs are in node_modules/next/dist/docs/.
  agentRules: false,
  // The dev server is opened from phones and the TV over the home network. Without
  // these, Next blocks HMR and dev-only resources for any hostname other than
  // localhost. Hostnames only (no scheme, no port), never a wildcard (anyone can
  // point evil.nip.io anywhere): 127.0.0.1 for Playwright and curl, plus this
  // install's names and their addresses from ENCORE_KNOWN_HOSTS and
  // NEXT_PUBLIC_APP_URL. The TV's "reopen by name" button offers only names from the
  // same list.
  allowedDevOrigins: devOrigins(knownHostsEnv),
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
