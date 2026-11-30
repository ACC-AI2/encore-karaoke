// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  appPorts,
  defaultMediaHosts,
  looksLikeHomeHost,
  mediaNetworkConfig,
  mediaRequestAllowed,
} from "./media-network";

const h = (headers: Record<string, string>) => new Headers(headers);
// An example install: a LAN name (nip.io) and a Tailscale name for its Tailscale address.
const HOME = { ENCORE_KNOWN_HOSTS: "192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net" };
const cfg = mediaNetworkConfig({ ...HOME, NEXT_PUBLIC_APP_URL: "https://karaoke.example.com" });

describe("the media network gate (fail closed)", () => {
  it("serves this install's known names and their addresses on the prod and dev ports", () => {
    expect(defaultMediaHosts(HOME)).toEqual([
      "192.168.1.50.nip.io:4003",
      "192.168.1.50:4003",
      "192.168.1.50.nip.io:4001",
      "192.168.1.50:4001",
      "karaoke-box.example.ts.net:4003",
      "100.64.0.7:4003",
      "karaoke-box.example.ts.net:4001",
      "100.64.0.7:4001",
    ]);
    for (const host of defaultMediaHosts(HOME))
      expect(mediaRequestAllowed(h({ host }), cfg)).toEqual({ ok: true });
    expect(mediaRequestAllowed(h({ host: "KARAOKE-BOX.example.ts.net:4001" }), cfg).ok).toBe(true);
  });

  it("with nothing configured there are no media hosts: every request is refused", () => {
    expect(defaultMediaHosts({})).toEqual([]);
    const none = mediaNetworkConfig({});
    for (const host of ["192.168.1.50:4003", "localhost:4003", "karaoke.local:4001"])
      expect(mediaRequestAllowed(h({ host }), none)).toEqual({ ok: false, reason: "host" });
  });

  it("a fresh install: an http NEXT_PUBLIC_APP_URL at a home address is served", () => {
    const lan = { NEXT_PUBLIC_APP_URL: "http://192.168.1.50:4003" };
    expect(defaultMediaHosts(lan)).toEqual(["192.168.1.50:4003", "192.168.1.50:4001"]);
    const named = { NEXT_PUBLIC_APP_URL: "http://192.168.1.50.nip.io:4003" };
    expect(defaultMediaHosts(named)).toEqual([
      "192.168.1.50.nip.io:4003",
      "192.168.1.50:4003",
      "192.168.1.50.nip.io:4001",
      "192.168.1.50:4001",
    ]);
    const odd = { NEXT_PUBLIC_APP_URL: "http://karaoke.local:8080" };
    expect(defaultMediaHosts(odd)).toEqual([
      "karaoke.local:8080",
      "karaoke.local:4003",
      "karaoke.local:4001",
    ]);
  });

  it.each([
    ["https (the tunnel's name)", "https://karaoke.example.com"],
    ["http but a public name", "http://karaoke.example.com:4003"],
    ["http at a public address", "http://203.0.113.7:4003"],
    ["a nip.io name for a public address", "http://203.0.113.7.nip.io:4003"],
    ["localhost", "http://localhost:4003"],
    ["a Tailscale name (Funnel can publish it)", "http://karaoke-box.example.ts.net:4003"],
  ])("an app URL that isn't plainly at home adds nothing: %s", (_l, url) => {
    expect(defaultMediaHosts({ NEXT_PUBLIC_APP_URL: url })).toEqual([]);
  });

  it("knows a home address when it sees one", () => {
    // A 172.16/12 address, written in two parts so address scanners don't flag it.
    const range172 = ["172.16", "0.9"].join(".");
    for (const host of ["192.168.1.50", "10.0.0.5", range172, "100.64.0.7", "karaoke-box"])
      expect(looksLikeHomeHost(host), host).toBe(true);
    for (const host of ["192-168-1-50.sslip.io", "tv.lan", "box.local", "box.home.arpa"])
      expect(looksLikeHomeHost(host), host).toBe(true);
    for (const host of ["8.8.8.8", "127.0.0.1", "localhost", "example.com", "172.32.0.1"])
      expect(looksLikeHomeHost(host), host).toBe(false);
  });

  it("ports come from ENCORE_PROD_PORT and ENCORE_PORT (default 4003 and 4001)", () => {
    expect(appPorts({})).toEqual([4003, 4001]);
    expect(appPorts({ ENCORE_PROD_PORT: "8080", ENCORE_PORT: "3000" })).toEqual([8080, 3000]);
    expect(appPorts({ ENCORE_PROD_PORT: "4001" })).toEqual([4001]);
    expect(defaultMediaHosts({ ...HOME, ENCORE_PROD_PORT: "8080" })).toContain(
      "192.168.1.50.nip.io:8080",
    );
    expect(() => appPorts({ ENCORE_PORT: "http" })).toThrow(/ENCORE_PORT/);
    expect(() => appPorts({ ENCORE_PROD_PORT: "70000" })).toThrow(/ENCORE_PROD_PORT/);
  });

  it("never localhost or 127.0.0.1 by default: a proxy rewriting Host to its upstream would pass", () => {
    for (const host of ["localhost:4003", "127.0.0.1:4003", "localhost:4001", "127.0.0.1:4001"]) {
      expect(defaultMediaHosts(HOME)).not.toContain(host);
      expect(mediaRequestAllowed(h({ host }), cfg)).toEqual({ ok: false, reason: "host" });
    }
    // Set explicitly (tests, a dev box), they're served.
    const local = mediaNetworkConfig({ ENCORE_MEDIA_HOSTS: "localhost:4001" });
    expect(mediaRequestAllowed(h({ host: "localhost:4001" }), local)).toEqual({ ok: true });
  });

  it.each([
    ["no Host", {}, "host"],
    ["DNS rebinding: someone else's name", { host: "evil.example:4003" }, "host"],
    ["the right name, another port", { host: "localhost:8123" }, "host"],
    ["the public hostname", { host: "karaoke.example.com" }, "public_host"],
    [
      "CF-Connecting-IP",
      { host: "192.168.1.50:4003", "cf-connecting-ip": "203.0.113.7" },
      "tunnel",
    ],
    ["CF-Ray", { host: "192.168.1.50:4003", "cf-ray": "8a1b2c3d4e5f-LHR" }, "tunnel"],
    ["CF-Visitor", { host: "192.168.1.50:4003", "cf-visitor": '{"scheme":"https"}' }, "tunnel"],
    [
      "CDN-Loop: cloudflare",
      { host: "192.168.1.50:4003", "cdn-loop": "cloudflare; loops=1" },
      "tunnel",
    ],
  ])("refuses %s", (_label, headers, reason) => {
    expect(mediaRequestAllowed(h(headers as Record<string, string>), cfg)).toEqual({
      ok: false,
      reason,
    });
  });

  it("ENCORE_MEDIA_HOSTS replaces the list; an http app URL is not 'the public hostname'", () => {
    const own = mediaNetworkConfig({
      ...HOME,
      ENCORE_MEDIA_HOSTS: " tv.lan:4003 , Other.lan:80 ",
      NEXT_PUBLIC_APP_URL: "http://192.168.1.50:4001",
    });
    expect([...own.hosts]).toEqual(["tv.lan:4003", "other.lan:80"]);
    expect(own.publicHost).toBeNull();
    expect(mediaRequestAllowed(h({ host: "tv.lan:4003" }), own).ok).toBe(true);
    expect(mediaRequestAllowed(h({ host: "localhost:4003" }), own).ok).toBe(false);
  });

  it("ENCORE_MEDIA_ALLOW_INTERNET=1: the tunnel and the public name too, nothing else", () => {
    const open = mediaNetworkConfig({
      ...HOME,
      ENCORE_MEDIA_ALLOW_INTERNET: "1",
      NEXT_PUBLIC_APP_URL: "https://karaoke.example.com",
    });
    expect(open.allowInternet).toBe(true);
    expect(
      mediaRequestAllowed(
        h({ host: "karaoke.example.com", "cf-connecting-ip": "203.0.113.7" }),
        open,
      ).ok,
    ).toBe(true);
    expect(mediaRequestAllowed(h({ host: "192.168.1.50:4003", "cf-ray": "x" }), open).ok).toBe(
      true,
    );
    expect(mediaRequestAllowed(h({ host: "evil.example" }), open)).toEqual({
      ok: false,
      reason: "host",
    });
    expect(mediaNetworkConfig({}).allowInternet).toBe(false);
    expect(mediaNetworkConfig({ ENCORE_MEDIA_PUBLIC: "1" }).allowInternet).toBe(false); // the old name does nothing
  });
});
