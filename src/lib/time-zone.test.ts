// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  homeTimeZone,
  isTimeZone,
  resolveTimeZone,
  systemTimeZone,
  timeZoneLabel,
} from "./time-zone";

describe("ENCORE_TZ", () => {
  it("defaults to the server's own zone", () => {
    expect(isTimeZone(systemTimeZone())).toBe(true);
    expect(resolveTimeZone(undefined)).toBe(systemTimeZone());
    expect(resolveTimeZone("  ")).toBe(systemTimeZone());
    expect(homeTimeZone(undefined)).toBe(systemTimeZone());
  });

  it("takes an IANA name", () => {
    expect(resolveTimeZone(" Europe/London ")).toBe("Europe/London");
    expect(homeTimeZone("Pacific/Auckland")).toBe("Pacific/Auckland");
  });

  it("refuses anything else by the variable's name; the UI falls back instead", () => {
    expect(() => resolveTimeZone("Mars/Olympus")).toThrow(/^Invalid ENCORE_TZ/);
    expect(() => resolveTimeZone("Mars/Olympus")).not.toThrow(/Mars/);
    expect(homeTimeZone("Mars/Olympus")).toBe(systemTimeZone());
  });

  it("labels say the zone's name", () => {
    expect(timeZoneLabel("America/New_York")).toBe("America/New York time");
    expect(timeZoneLabel("UTC")).toBe("UTC");
  });
});
