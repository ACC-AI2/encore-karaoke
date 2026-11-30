import { describe, expect, it } from "vitest";
import { defaultMediaHosts } from "../library/media-network";
import {
  adminIsPublic,
  cookieSecure,
  defaultSignInHosts,
  defaultSignInVerdict,
  originAllowed,
  requestOrigin,
} from "./origin";

const h = (o: Record<string, string>) => new Headers(o);

describe("requestOrigin", () => {
  it("trusts CF-Connecting-IP (set by Cloudflare) over any forwarded header", () => {
    expect(
      requestOrigin(h({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "1.2.3.4" })),
    ).toEqual({ via: "tunnel", ip: "203.0.113.7" });
  });

  it("without it, the request is direct (LAN or Tailscale)", () => {
    expect(requestOrigin(h({ "x-forwarded-for": "192.168.1.20, 10.0.0.1" }))).toEqual({
      via: "direct",
      ip: "192.168.1.20",
    });
    expect(requestOrigin(h({}))).toEqual({ via: "direct", ip: "direct" });
  });

  it("a client-supplied X-Forwarded-For can't make a request look like it came through the tunnel", () => {
    expect(requestOrigin(h({ "x-forwarded-for": "203.0.113.7" })).via).toBe("direct");
  });
});

describe("who may reach the admin area", () => {
  const tunnel = { via: "tunnel", ip: "203.0.113.7" } as const;
  const direct = { via: "direct", ip: "192.168.1.20" } as const;

  it("is LAN/Tailscale only by default", () => {
    expect(adminIsPublic({})).toBe(false);
    expect(originAllowed(direct, {})).toBe(true);
    expect(originAllowed(tunnel, {})).toBe(false);
    expect(originAllowed(tunnel, { ENCORE_ADMIN_PUBLIC: "0" })).toBe(false);
    expect(originAllowed(tunnel, { ENCORE_ADMIN_PUBLIC: "nope" })).toBe(false);
  });

  it("opens to the tunnel only when ENCORE_ADMIN_PUBLIC is on", () => {
    for (const v of ["1", "true", "YES", "on"])
      expect(originAllowed(tunnel, { ENCORE_ADMIN_PUBLIC: v })).toBe(true);
  });
});

describe("cookieSecure", () => {
  const direct = { via: "direct", ip: "x" } as const;
  it("is on for a production server with an https public URL", () => {
    expect(
      cookieSecure(direct, {
        NODE_ENV: "production",
        NEXT_PUBLIC_APP_URL: "https://encore.example",
      }),
    ).toBe(true);
  });
  it("is on for any request through the tunnel", () => {
    expect(cookieSecure({ via: "tunnel", ip: "x" }, { NODE_ENV: "development" })).toBe(true);
  });
  it("is off for the dev server on the LAN, and for an http URL", () => {
    expect(
      cookieSecure(direct, {
        NODE_ENV: "development",
        NEXT_PUBLIC_APP_URL: "https://encore.example",
      }),
    ).toBe(false);
    expect(
      cookieSecure(direct, {
        NODE_ENV: "production",
        NEXT_PUBLIC_APP_URL: "http://192.168.1.50:4001",
      }),
    ).toBe(false);
  });
});

describe("defaultSignInVerdict: admin / admin only at home", () => {
  // An example install's names (src/lib/known-hosts.ts).
  const HOME = { ENCORE_KNOWN_HOSTS: "192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net" };
  const DEFAULT_MEDIA_HOSTS = defaultMediaHosts(HOME);
  const prod = { NODE_ENV: "production", ...HOME };
  const ok = (headers: Record<string, string>, env: Record<string, string> = prod) =>
    defaultSignInVerdict(h(headers), env).ok;

  it("allows every default media host, each with its port (the known names on 4001 and 4003)", () => {
    expect(DEFAULT_MEDIA_HOSTS.length).toBeGreaterThan(0);
    expect(defaultSignInHosts(prod).listed).toEqual([...DEFAULT_MEDIA_HOSTS]);
    for (const host of DEFAULT_MEDIA_HOSTS) {
      expect(ok({ host }), host).toBe(true);
      expect(ok({ host: host.toUpperCase() }), host).toBe(true);
    }
  });

  it("follows ENCORE_MEDIA_HOSTS, but only its entries with an explicit port", () => {
    const env = { ...prod, ENCORE_MEDIA_HOSTS: "karaoke.lan:4003, bare.lan" };
    expect(defaultSignInHosts(env).listed).toEqual(["karaoke.lan:4003"]);
    expect(ok({ host: "karaoke.lan:4003" }, env)).toBe(true);
    expect(ok({ host: "bare.lan" }, env)).toBe(false);
    expect(ok({ host: "192.168.1.50.nip.io:4003" }, env)).toBe(false);
  });

  it("a home-network name that isn't listed: names the address to use, on the same port", () => {
    expect(defaultSignInVerdict(h({ host: "karaoke.local:4001" }), prod)).toEqual({
      ok: false,
      reason: "host",
      address: `http://${DEFAULT_MEDIA_HOSTS.find((x) => x.endsWith(":4001"))}/admin`,
    });
    expect(defaultSignInVerdict(h({}), prod)).toMatchObject({ reason: "host" });
  });

  it("a fresh install with nothing configured: refused everywhere, with no address to offer", () => {
    const bare = { NODE_ENV: "production" };
    expect(defaultSignInHosts(bare).listed).toEqual([]);
    expect(defaultSignInVerdict(h({ host: "192.168.1.50:4003" }), bare)).toEqual({
      ok: false,
      reason: "host",
      address: null,
    });
  });

  it("a fresh install with an http app URL at home: the default sign-in works there", () => {
    const env = { NODE_ENV: "production", NEXT_PUBLIC_APP_URL: "http://192.168.1.50:4003" };
    expect(ok({ host: "192.168.1.50:4003" }, env)).toBe(true);
    expect(defaultSignInVerdict(h({ host: "karaoke.local:4003" }), env)).toEqual({
      ok: false,
      reason: "host",
      address: "http://192.168.1.50:4003/admin",
    });
    // ...and still never through the tunnel.
    expect(
      defaultSignInVerdict(
        h({ host: "192.168.1.50:4003", "cf-connecting-ip": "203.0.113.7" }),
        env,
      ),
    ).toEqual({ ok: false, reason: "internet" });
  });

  it("an app URL the internet reaches never opens the default sign-in", () => {
    for (const url of ["http://karaoke.example.com:4003", "https://karaoke.example.com"]) {
      const env = { NODE_ENV: "production", NEXT_PUBLIC_APP_URL: url };
      expect(defaultSignInHosts(env).listed, url).toEqual([]);
      expect(ok({ host: "karaoke.example.com:4003" }, env), url).toBe(false);
      expect(ok({ host: "karaoke.example.com" }, env), url).toBe(false);
    }
  });

  it.each([
    ["through the tunnel", { host: "192.168.1.50.nip.io:4003", "cf-connecting-ip": "203.0.113.7" }],
    ["with a Cloudflare ray", { host: "192.168.1.50.nip.io:4003", "cf-ray": "abc" }],
    ["looped through Cloudflare", { host: "192.168.1.50.nip.io:4003", "cdn-loop": "cloudflare" }],
    ["for the public hostname", { host: "encore.example.com" }],
  ])(
    "from the internet (%s): reason internet, so the answer reads like a wrong password",
    (_l, headers) => {
      expect(
        defaultSignInVerdict(h(headers), {
          ...prod,
          NEXT_PUBLIC_APP_URL: "https://encore.example.com",
        }),
      ).toEqual({ ok: false, reason: "internet" });
    },
  );

  it("refuses the internet even with ENCORE_MEDIA_ALLOW_INTERNET on", () => {
    const env = {
      ...prod,
      ENCORE_MEDIA_ALLOW_INTERNET: "1",
      NEXT_PUBLIC_APP_URL: "https://encore.example.com",
    };
    expect(ok({ host: "encore.example.com" }, env)).toBe(false);
    expect(ok({ host: "192.168.1.50.nip.io:4003", "cf-connecting-ip": "203.0.113.7" }, env)).toBe(
      false,
    );
  });

  it("localhost: never in production; outside it only with ENCORE_ADMIN_ALLOW_DEFAULT, and with a port", () => {
    const devOptIn = { NODE_ENV: "development", ENCORE_ADMIN_ALLOW_DEFAULT: "1" };
    for (const host of ["localhost:4001", "127.0.0.1:4001", "[::1]:4001"]) {
      expect(ok({ host }), host).toBe(false);
      expect(ok({ host }, { NODE_ENV: "development" }), host).toBe(false);
      expect(ok({ host }, devOptIn), host).toBe(true);
    }
    expect(ok({ host: "localhost" }, devOptIn)).toBe(false);
    expect(ok({ host: "localhost.evil.example:4001" }, devOptIn)).toBe(false);
    expect(ok({ host: "localhost:4001", "cf-connecting-ip": "203.0.113.7" }, devOptIn)).toBe(false);
  });
});
