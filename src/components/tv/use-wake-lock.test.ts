import { describe, expect, it } from "vitest";
import { wakeLockAvailable } from "./use-wake-lock";

describe("wakeLockAvailable", () => {
  it("only where the browser offers the Screen Wake Lock (secure pages)", () => {
    expect(wakeLockAvailable({ wakeLock: {} })).toBe(true);
    expect(wakeLockAvailable({})).toBe(false); // plain http: no navigator.wakeLock
    expect(wakeLockAvailable(undefined)).toBe(false);
  });
});
