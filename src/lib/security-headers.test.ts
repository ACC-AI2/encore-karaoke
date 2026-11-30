// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  contentSecurityPolicy,
  httpsContentSecurityPolicy,
  securityHeaders,
} from "./security-headers";

/**
 * The production CSP as served before library songs (2026-11-29), byte for byte.
 * Changing it is a deliberate act: update this string in the same commit.
 */
const PRODUCTION_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline' https://www.youtube.com https://s.ytimg.com; " +
  "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https://i.ytimg.com https://yt3.ggpht.com; " +
  "font-src 'self'; connect-src 'self' https://abcdefgh.supabase.co wss://abcdefgh.supabase.co; " +
  "frame-src https://www.youtube.com https://www.youtube-nocookie.com; media-src 'self'; " +
  "manifest-src 'self'; worker-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; " +
  "frame-ancestors 'none'";

const SUPABASE = "https://abcdefgh.supabase.co";
const csp = (headers: { key: string; value: string }[]) =>
  headers.find((h) => h.key === "Content-Security-Policy")!.value;

describe("security headers", () => {
  it("production CSP is unchanged, byte for byte", () => {
    expect(csp(securityHeaders({ dev: false, supabaseUrl: SUPABASE }))).toBe(PRODUCTION_CSP);
    expect(httpsContentSecurityPolicy({ dev: false, supabaseUrl: SUPABASE })).toBe(
      `${PRODUCTION_CSP}; upgrade-insecure-requests`,
    );
    expect(csp(securityHeaders({ dev: false }))).toBe(
      PRODUCTION_CSP.replace(` ${SUPABASE} wss://abcdefgh.supabase.co`, ""),
    );
  });

  it("production: no blob: for media or connections, no eval, no ws:", () => {
    const p = contentSecurityPolicy({ dev: false, supabaseUrl: SUPABASE });
    expect(p["media-src"]).toEqual(["'self'"]);
    expect(p["connect-src"]).not.toContain("blob:");
    expect(p["connect-src"]).not.toContain("ws:");
    expect(p["script-src"]).not.toContain("'unsafe-eval'");
  });

  it("development adds blob: for the mock's library media, and HMR and eval", () => {
    const p = contentSecurityPolicy({ dev: true, supabaseUrl: SUPABASE });
    expect(p["media-src"]).toEqual(["'self'", "blob:"]);
    expect(p["connect-src"]).toEqual([
      "'self'",
      SUPABASE,
      "wss://abcdefgh.supabase.co",
      "ws:",
      "blob:",
    ]);
    expect(p["script-src"]).toContain("'unsafe-eval'");
  });

  it("a malformed Supabase URL adds no origin", () => {
    expect(contentSecurityPolicy({ dev: false, supabaseUrl: "not a url" })["connect-src"]).toEqual([
      "'self'",
    ]);
  });
});
