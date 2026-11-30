import { describe, expect, it } from "vitest";
import nextConfig from "../../../next.config";
import { devOrigins, parseKnownHosts } from "@/lib/known-hosts";
import { nameScale, namedOrigin, noNameAdvice } from "./tv-parts";

// An example install (ENCORE_KNOWN_HOSTS): a LAN nip.io name, and a Tailscale name
// for the Tailscale address.
const SETTING = "192.168.1.50.nip.io,100.64.0.7=karaoke-box.example.ts.net";
const HOSTS = parseKnownHosts(SETTING);

describe("namedOrigin", () => {
  it("offers this install's known name for each of its addresses", () => {
    expect(namedOrigin({ hostname: "192.168.1.50", port: "4001", protocol: "http:" }, HOSTS)).toBe(
      "http://192.168.1.50.nip.io:4001",
    );
    expect(namedOrigin({ hostname: "100.64.0.7", port: "4001", protocol: "http:" }, HOSTS)).toBe(
      "http://karaoke-box.example.ts.net:4001",
    );
  });

  it("never builds a name from another host", () => {
    for (const hostname of ["127.0.0.1", "10.0.0.2", "192.168.1.51", "evil.nip.io", "localhost"]) {
      expect(namedOrigin({ hostname, port: "4001", protocol: "http:" }, HOSTS)).toBeNull();
    }
  });

  it("with nothing configured offers no name, and the advice names the generic fix", () => {
    expect(
      namedOrigin({ hostname: "192.168.1.50", port: "4001", protocol: "http:" }, []),
    ).toBeNull();
    expect(noNameAdvice({ hostname: "192.168.1.50", port: "4001" })).toContain(
      "192.168.1.50.nip.io:4001",
    );
    expect(noNameAdvice({ hostname: "[::1]", port: "4001" })).not.toContain("nip.io");
  });

  it("only offers names the dev server allows: both come from the same setting", () => {
    const allowed = devOrigins({ ENCORE_KNOWN_HOSTS: SETTING });
    for (const h of HOSTS) expect(allowed).toContain(h.name);
    expect(nextConfig.allowedDevOrigins).toContain("127.0.0.1");
    expect(nextConfig.allowedDevOrigins!.some((o) => o.includes("*"))).toBe(false);
  });
});

describe("nameScale", () => {
  it("shrinks display type for long names", () => {
    expect(nameScale("Nok")).toBe(1);
    expect(nameScale("Maximilian Alexander Worthingt")).toBeLessThan(0.6);
  });
});
