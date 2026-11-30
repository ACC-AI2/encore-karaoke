/**
 * The add pane's lists and featured songs and the carol round read the catalogue
 * through the room: the server refuses those reads once the night has ended
 * (not_joined), so the hooks stop asking then, and the carols are only read on a
 * carol theme.
 */
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getTheme } from "@/themes";

const client = vi.hoisted(() => ({
  getSongs: vi.fn(async () => []),
  getSongLists: vi.fn(async () => []),
}));
vi.mock("@/lib/room", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/room")>()),
  getRoomClient: () => client,
}));
const { useCarols } = await import("./carol-round");
const { roomIsLive, useSongLists } = await import("./song-lists");

beforeEach(() => {
  client.getSongs.mockClear();
  client.getSongLists.mockClear();
});

const room = (status: "lobby" | "open" | "ended") => ({ room: { status } }) as never;

describe("room reads stop when the night ends", () => {
  it("a lobby or open room is live; an ended one isn't", () => {
    expect(roomIsLive(room("lobby"))).toBe(true);
    expect(roomIsLive(room("open"))).toBe(true);
    expect(roomIsLive(room("ended"))).toBe(false);
  });

  it("song lists: read while live, never again once ended", async () => {
    const { rerender } = renderHook(({ live }) => useSongLists("christmas", live), {
      initialProps: { live: true },
    });
    await waitFor(() => expect(client.getSongLists).toHaveBeenCalledTimes(1));
    rerender({ live: false });
    rerender({ live: false });
    expect(client.getSongLists).toHaveBeenCalledTimes(1);
  });

  it("an ended room never reads its lists or carols", () => {
    renderHook(() => useSongLists("christmas", false));
    renderHook(() => useCarols(getTheme("christmas"), false));
    expect(client.getSongLists).not.toHaveBeenCalled();
    expect(client.getSongs).not.toHaveBeenCalled();
  });

  it("while enabled, the carols are the theme's featured songs", async () => {
    renderHook(() => useCarols(getTheme("christmas"), true));
    await waitFor(() => expect(client.getSongs).toHaveBeenCalledTimes(1));
    expect(client.getSongs).toHaveBeenCalledWith(getTheme("christmas").featured);
  });

  it("a failed read is 'couldn't load' with a retry, never an empty list", async () => {
    client.getSongs.mockRejectedValueOnce(new Error("offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { result } = renderHook(() => useCarols(getTheme("christmas"), true));
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current.songs).toBeNull();
    act(() => result.current.retry());
    await waitFor(() => expect(result.current.songs).toEqual([]));
    expect(result.current.failed).toBe(false);
    expect(client.getSongs).toHaveBeenCalledTimes(2);
    warn.mockRestore();
  });
});
