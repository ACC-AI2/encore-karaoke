// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { createLazyRoomClient } from "./lazy-client";
import { RoomError, type RoomClient, type RoomListener } from "./types";

const listener = (): RoomListener & { errors: RoomError[] } => {
  const errors: RoomError[] = [];
  return { errors, onSnapshot: () => {}, onConnection: () => {}, onError: (e) => errors.push(e) };
};

describe("createLazyRoomClient", () => {
  it("loads once, on first use, and forwards calls", async () => {
    const inner = { peekRoom: vi.fn(async () => null) } as unknown as RoomClient;
    const load = vi.fn(async () => inner);
    const client = createLazyRoomClient(load);
    expect(load).not.toHaveBeenCalled();
    await client.peekRoom("ABCD");
    await client.peekRoom("EFGH");
    expect(load).toHaveBeenCalledTimes(1);
    expect(inner.peekRoom).toHaveBeenCalledWith("EFGH");
  });

  it("open() forwards actions once loaded, and close() before load opens nothing", async () => {
    const addToQueue = vi.fn(async () => {});
    const close = vi.fn();
    const open = vi.fn(() => ({ actions: { addToQueue }, close }));
    const client = createLazyRoomClient(async () => ({ open }) as unknown as RoomClient);

    const early = client.open("ABCD", listener());
    early.close();
    const sub = client.open("ABCD", listener());
    await sub.actions.addToQueue("v1");
    expect(open).toHaveBeenCalledTimes(1);
    expect(addToQueue).toHaveBeenCalledWith("v1");
    sub.close();
    expect(close).toHaveBeenCalledTimes(1);
    await expect(early.actions.addToQueue("v2")).rejects.toMatchObject({ code: "network" });
  });

  it("forwards every action, getMedia's answer included", async () => {
    const { ROOM_ACTION_NAMES } = await import("./action-names");
    const urls = { audioUrl: "/a", cdgUrl: "/c", expiresAt: "2026-11-29T12:00:00Z" };
    const inner: Record<string, (...args: unknown[]) => Promise<unknown>> = Object.fromEntries(
      ROOM_ACTION_NAMES.map((n) => [n, vi.fn(async () => undefined)]),
    );
    inner.getMedia = vi.fn(async () => urls);
    const client = createLazyRoomClient(
      async () => ({ open: () => ({ actions: inner, close: () => {} }) }) as unknown as RoomClient,
    );
    const sub = client.open("ABCD", listener());
    for (const name of ROOM_ACTION_NAMES) expect(typeof sub.actions[name]).toBe("function");
    await expect(sub.actions.getMedia("item-1")).resolves.toEqual(urls);
    expect(inner.getMedia).toHaveBeenCalledWith("item-1");
  });

  it("a failed load reaches open()'s listener and can be retried", async () => {
    let fail = true;
    const client = createLazyRoomClient(async () => {
      if (fail) throw new Error("chunk load failed");
      return { peekRoom: async () => null } as unknown as RoomClient;
    });
    const l = listener();
    client.open("ABCD", l);
    await new Promise((r) => setTimeout(r, 0));
    expect(l.errors.map((e) => e.code)).toEqual(["network"]);
    await expect(client.peekRoom("ABCD")).rejects.toMatchObject({ code: "network" });
    fail = false;
    await expect(client.peekRoom("ABCD")).resolves.toBeNull();
  });
});
