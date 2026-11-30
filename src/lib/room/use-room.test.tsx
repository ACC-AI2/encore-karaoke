import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Reaction, RoomClient, RoomListener } from "./types";
import { useRoom } from "./use-room";

function fakeClient() {
  const listeners: RoomListener[] = [];
  const close = vi.fn();
  const client = {
    open: vi.fn((_code: string, listener: RoomListener) => {
      listeners.push(listener);
      return { actions: {} as never, close };
    }),
  } as unknown as RoomClient;
  return { client, listeners, close };
}

const reaction = (id: string): Reaction => ({
  id,
  participantId: "p1",
  emoji: "👏",
  itemId: "i1",
  createdAt: new Date(0).toISOString(),
});

describe("useRoom reactions", () => {
  it("fans reactions out to every subscriber, and stops after unsubscribe", () => {
    const { client, listeners } = fakeClient();
    const { result } = renderHook(() => useRoom("ABCD", client, { reactions: true }));
    const a = vi.fn();
    const b = vi.fn();
    const offA = result.current.subscribeReactions(a);
    result.current.subscribeReactions(b);

    act(() => listeners[0].onReaction?.(reaction("r1")));
    expect(a).toHaveBeenCalledWith(reaction("r1"));
    expect(b).toHaveBeenCalledTimes(1);

    offA();
    act(() => listeners[0].onReaction?.(reaction("r2")));
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("keeps subscribeReactions stable across snapshots", () => {
    const { client } = fakeClient();
    const { result, rerender } = renderHook(() => useRoom("ABCD", client, { reactions: true }));
    const first = result.current.subscribeReactions;
    rerender();
    expect(result.current.subscribeReactions).toBe(first);
  });

  it("a throwing listener doesn't stop the others", () => {
    const { client, listeners } = fakeClient();
    const { result } = renderHook(() => useRoom("ABCD", client, { reactions: true }));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const good = vi.fn();
    result.current.subscribeReactions(() => {
      throw new Error("boom");
    });
    result.current.subscribeReactions(good);
    act(() => listeners[0].onReaction?.(reaction("r1")));
    expect(good).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it("subscribers survive a room change", () => {
    const { client, listeners } = fakeClient();
    const { result, rerender } = renderHook(
      ({ code }) => useRoom(code, client, { reactions: true }),
      {
        initialProps: { code: "ABCD" },
      },
    );
    const fn = vi.fn();
    result.current.subscribeReactions(fn);
    rerender({ code: "WXYZ" });
    act(() => listeners[1].onReaction?.(reaction("r1")));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("doesn't ask for reactions unless told to (each listener costs Realtime messages)", () => {
    const { client, listeners } = fakeClient();
    const { result } = renderHook(() => useRoom("ABCD", client));
    expect(listeners[0]).not.toHaveProperty("onReaction");
    const fn = vi.fn();
    result.current.subscribeReactions(fn);
    expect(fn).not.toHaveBeenCalled();
  });

  it("asks for reactions with { reactions: true }", () => {
    const { client, listeners } = fakeClient();
    renderHook(() => useRoom("ABCD", client, { reactions: true }));
    expect(listeners[0].onReaction).toBeTypeOf("function");
  });
});
