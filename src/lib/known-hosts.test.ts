// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  devOrigins,
  knownHosts,
  nameForAddress,
  nipHint,
  parseKnownHosts,
  wildcardDnsIp,
} from "./known-hosts";

describe("parseKnownHosts (ENCORE_KNOWN_HOSTS)", () => {
  it("is empty when unset or blank", () => {
    expect(parseKnownHosts(undefined)).toEqual([]);
    expect(parseKnownHosts("")).toEqual([]);
    expect(parseKnownHosts(" , ")).toEqual([]);
  });

  it("reads names and address=name pairs; nip.io and sslip.io names carry their address", () => {
    expect(
      parseKnownHosts(
        " 192.168.1.50.nip.io, 100.64.0.7=Karaoke-Box.example.ts.net ,karaoke-box,192-168-1-50.sslip.io",
      ),
    ).toEqual([
      { name: "192.168.1.50.nip.io", ip: "192.168.1.50" },
      { name: "karaoke-box.example.ts.net", ip: "100.64.0.7" },
      { name: "karaoke-box", ip: null },
      { name: "192-168-1-50.sslip.io", ip: "192.168.1.50" },
    ]);
  });

  it("keeps the first of a repeated name", () => {
    expect(parseKnownHosts("tv.lan,10.0.0.5=tv.lan")).toEqual([{ name: "tv.lan", ip: null }]);
  });

  it.each([
    ["a scheme", "http://tv.lan"],
    ["a port", "tv.lan:4003"],
    ["a wildcard", "*.nip.io"],
    ["a bare address", "192.168.1.50"],
    ["a bad address", "300.1.1.1=tv.lan"],
    ["a path", "tv.lan/tv"],
  ])("refuses %s, naming the variable but not the value", (_l, value) => {
    expect(() => parseKnownHosts(value)).toThrow(/ENCORE_KNOWN_HOSTS: entry 1/);
    try {
      parseKnownHosts(value);
    } catch (e) {
      expect((e as Error).message).not.toContain(value);
    }
  });
});

describe("knownHosts", () => {
  it("adds NEXT_PUBLIC_APP_URL's host when it is a name, after the listed ones", () => {
    expect(
      knownHosts({
        ENCORE_KNOWN_HOSTS: "100.64.0.7=karaoke-box.example.ts.net",
        NEXT_PUBLIC_APP_URL: "http://192.168.1.50.nip.io:4003",
      }),
    ).toEqual([
      { name: "karaoke-box.example.ts.net", ip: "100.64.0.7" },
      { name: "192.168.1.50.nip.io", ip: "192.168.1.50" },
    ]);
    expect(knownHosts({ NEXT_PUBLIC_APP_URL: "http://192.168.1.50:4003" })).toEqual([]);
    expect(knownHosts({ NEXT_PUBLIC_APP_URL: "not a url" })).toEqual([]);
  });
});

describe("devOrigins", () => {
  it("allows 127.0.0.1, every known name, its address, and the app URL's host", () => {
    expect(
      devOrigins({
        ENCORE_KNOWN_HOSTS: "192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net",
        NEXT_PUBLIC_APP_URL: "http://192.168.1.50:4001",
      }),
    ).toEqual([
      "127.0.0.1",
      "192.168.1.50.nip.io",
      "192.168.1.50",
      "karaoke-box.example.ts.net",
      "100.64.0.7",
    ]);
    expect(devOrigins({})).toEqual(["127.0.0.1"]);
  });
});

describe("helpers", () => {
  it("finds the first name for an address", () => {
    const hosts = parseKnownHosts("100.64.0.7=a.example.ts.net,100.64.0.7.nip.io");
    expect(nameForAddress("100.64.0.7", hosts)).toBe("a.example.ts.net");
    expect(nameForAddress("100.64.0.8", hosts)).toBeNull();
  });
  it("reads the address out of wildcard DNS names", () => {
    expect(wildcardDnsIp("192.168.1.50.nip.io")).toBe("192.168.1.50");
    expect(wildcardDnsIp("tv.10.0.0.5.nip.io")).toBe("10.0.0.5");
    expect(wildcardDnsIp("tv-10-0-0-5.sslip.io")).toBe("10.0.0.5");
    expect(wildcardDnsIp("999.0.0.5.nip.io")).toBeNull();
    expect(wildcardDnsIp("example.com")).toBeNull();
  });
  it("suggests <address>.nip.io for an IPv4 page only", () => {
    expect(nipHint({ hostname: "192.168.1.50", port: "4003" })).toBe("192.168.1.50.nip.io:4003");
    expect(nipHint({ hostname: "192.168.1.50", port: "" })).toBe("192.168.1.50.nip.io");
    expect(nipHint({ hostname: "tv.lan", port: "4003" })).toBeNull();
  });
});
