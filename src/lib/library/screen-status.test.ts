import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  localStorage.clear();
  vi.unstubAllEnvs();
});

describe("getScreenStatus (mock backend)", () => {
  it("trusted unless the mock switch says otherwise", async () => {
    vi.stubEnv("NEXT_PUBLIC_ROOM_CLIENT", "mock");
    vi.resetModules();
    const { getScreenStatus, MOCK_SCREEN_UNTRUSTED_KEY, mockScreenTrusted } =
      await import("./screen-status");
    // roomClientKind reads its flag at import time in the app; in tests the mock is the
    // default without Supabase settings, which is the case here.
    expect(await getScreenStatus()).toEqual({ trusted: true, label: "Mock screen", network: "ok" });
    localStorage.setItem(MOCK_SCREEN_UNTRUSTED_KEY, "1");
    expect(await getScreenStatus()).toEqual({ trusted: false, label: null, network: "ok" });
    expect(mockScreenTrusted({ getItem: () => null })).toBe(true);
  });
});
