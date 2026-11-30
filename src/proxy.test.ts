// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { config, proxy } from "./proxy";
import { originAllowed, requestOrigin } from "@/lib/admin/origin";

const TUNNEL = { "cf-connecting-ip": "203.0.113.7" };
const req = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(`http://127.0.0.1:4003${path}`, { headers });

afterEach(() => vi.unstubAllEnvs());

describe("proxy matcher", () => {
  it.each(["/admin", "/admin/login", "/admin/add", "/admin/a/b"])("runs on %s", (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
  });
  it.each(["/", "/tv", "/join/ABCD", "/administrator", "/api/songs/resolve", "/_next/static/x.js"])(
    "skips %s",
    (url) => {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    },
  );
});

describe("proxy", () => {
  it("answers a tunnel request with a real 404, not cached", () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "");
    const res = proxy(req("/admin/login", TUNNEL));
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("lets direct (LAN, Tailscale) requests through", () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "");
    const res = proxy(req("/admin", { "x-forwarded-for": "192.168.1.20" }));
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("lets tunnel requests through when ENCORE_ADMIN_PUBLIC is on", () => {
    vi.stubEnv("ENCORE_ADMIN_PUBLIC", "1");
    const res = proxy(req("/admin/login", TUNNEL));
    expect(res.headers.get("x-middleware-next")).toBe("1");
  });

  it("agrees with the admin guard's origin rule in every case", () => {
    for (const pub of ["", "0", "1", "on"])
      for (const h of [TUNNEL, {}, { "x-forwarded-for": "10.0.0.1" }] as Record<string, string>[]) {
        vi.stubEnv("ENCORE_ADMIN_PUBLIC", pub);
        const allowed = originAllowed(requestOrigin(new Headers(h)));
        expect(proxy(req("/admin", h)).status === 404).toBe(!allowed);
      }
  });
});
