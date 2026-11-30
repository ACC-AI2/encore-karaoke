import { renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadHostKey, saveHostKey } from "@/lib/room/device";
import type { Participant, RoomSnapshot } from "@/lib/room/types";
import { useFreshHostKey } from "./use-fresh-host-key";

const snap = (rotatedAt: string | null, role: Participant["role"] = "tv") =>
  ({
    room: { code: "ABCD", status: "open", hostKeyRotatedAt: rotatedAt },
    me: { id: "tv", role },
  }) as unknown as RoomSnapshot;

beforeEach(() => localStorage.clear());

describe("useFreshHostKey (the TV's host QR after a rotation anywhere)", () => {
  it("reads the key again when hostKeyRotatedAt changes, and saves it", async () => {
    saveHostKey("ABCD", "first");
    const getHostKey = vi.fn(async () => ({ hostKey: "second" }));
    const { rerender } = renderHook(
      ({ s }) => useFreshHostKey("ABCD", s, loadHostKey("ABCD"), { getHostKey }),
      { initialProps: { s: snap(null) } },
    );
    // Never rotated and the key is here: nothing to ask.
    expect(getHostKey).not.toHaveBeenCalled();
    rerender({ s: snap("2026-12-24T21:00:00.000Z") });
    await waitFor(() => expect(loadHostKey("ABCD")).toBe("second"));
    expect(getHostKey).toHaveBeenCalledTimes(1);
    // The same change seen again (another snapshot): not asked twice.
    rerender({ s: snap("2026-12-24T21:00:00.000Z") });
    expect(getHostKey).toHaveBeenCalledTimes(1);
    getHostKey.mockResolvedValueOnce({ hostKey: "third" });
    rerender({ s: snap("2026-12-24T21:05:00.000Z") });
    await waitFor(() => expect(loadHostKey("ABCD")).toBe("third"));
  });

  it("asks when this browser has no key at all", async () => {
    const getHostKey = vi.fn(async () => ({ hostKey: "k" }));
    renderHook(() => useFreshHostKey("ABCD", snap(null), null, { getHostKey }));
    await waitFor(() => expect(loadHostKey("ABCD")).toBe("k"));
  });

  it("only on the TV (a phone can't read the key)", () => {
    const getHostKey = vi.fn(async () => ({ hostKey: "k" }));
    renderHook(() =>
      useFreshHostKey("ABCD", snap("2026-12-24T21:00:00.000Z", "host"), null, { getHostKey }),
    );
    expect(getHostKey).not.toHaveBeenCalled();
  });

  it("keeps the old key when the read fails", async () => {
    saveHostKey("ABCD", "first");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const getHostKey = vi.fn(async () => {
      throw new Error("offline");
    });
    renderHook(() =>
      useFreshHostKey("ABCD", snap("2026-12-24T21:00:00.000Z"), "first", { getHostKey }),
    );
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(loadHostKey("ABCD")).toBe("first");
    warn.mockRestore();
  });
});
