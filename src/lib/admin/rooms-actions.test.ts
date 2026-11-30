/**
 * Admin → Rooms actions with a faked Supabase client: the session guard, input
 * validation, End going through admin_end_room (the host's own end), and Delete
 * ending a live room first, waiting the grace, then deleting only an ended row.
 * (Every action file is also covered by actions/guard.test.ts.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testAdminSession } from "../../test/admin-session";

vi.mock("server-only", () => ({}));
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: () => {},
  }),
  headers: async () => new Headers({ "x-forwarded-for": "192.168.1.20" }),
}));
vi.mock("next/server", () => ({ connection: async () => {} }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error("NEXT_HTTP_ERROR_FALLBACK;404");
  },
}));
const refresh = vi.fn();
vi.mock("next/cache", () => ({ refresh: () => refresh() }));

type Row = Record<string, unknown>;
let rooms: Row[] = [];
const log: string[] = [];
let rpcError: { message: string } | null = null;
const fakeDb = {
  rpc: async (fn: string, args: Row) => {
    log.push(`rpc ${fn} ${String(args.p_room_id)}`);
    if (rpcError) return { error: rpcError };
    const r = rooms.find((x) => x.id === args.p_room_id);
    if (!r) return { error: { message: "room_not_found" } };
    Object.assign(r, { status: "ended", current_item_id: null });
    return { error: null };
  },
  from(table: string) {
    const filters: [string, unknown][] = [];
    let op = "select";
    let single = false;
    const q: Record<string, unknown> = {
      select: () => q,
      delete: () => ((op = "delete"), q),
      eq: (c: string, v: unknown) => (filters.push([c, v]), q),
      maybeSingle: () => ((single = true), q),
      then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
        const hit = rooms.filter((r) => filters.every(([c, v]) => r[c] === v));
        log.push(`${op} ${table} ${filters.map(([c, v]) => `${c}=${String(v)}`).join(",")}`);
        if (op === "delete") rooms = rooms.filter((r) => !hit.includes(r));
        const data = single ? (hit[0] ?? null) : hit.map((r) => ({ id: r.id }));
        return Promise.resolve({ data, error: null }).then(res, rej);
      },
    };
    return q;
  },
};
vi.mock("../supabase/admin", () => ({ getAdminClient: () => fakeDb }));

const SECRET = "s".repeat(64);
const { SESSION_COOKIE } = await import("./session");
// A real password in a temp credentials file (src/test/admin-session.ts).
const admin = await testAdminSession(SECRET);
const actions = await import("./actions/rooms");

const LIVE = "11111111-1111-4111-8111-111111111111";
const DONE = "22222222-2222-4222-8222-222222222222";
const signIn = () => jar.set(SESSION_COOKIE, admin.token());

beforeEach(() => {
  jar.clear();
  log.length = 0;
  rpcError = null;
  refresh.mockClear();
  rooms = [
    { id: LIVE, code: "LIVE", status: "open", current_item_id: "x" },
    { id: DONE, code: "DONE", status: "ended", current_item_id: null },
  ];
  delete (globalThis as { __encoreAdminLimiters?: unknown }).__encoreAdminLimiters;
});
afterEach(() => vi.useRealTimers());

describe("signed out", () => {
  it.each([
    ["end", () => actions.endRoomForEveryone({ roomId: LIVE })],
    ["delete", () => actions.deleteRoomForGood({ roomId: DONE })],
  ])("%s is refused before the database", async (_n, call) => {
    expect(await call()).toMatchObject({ ok: false, code: "signed_out" });
    expect(log).toEqual([]);
    expect(rooms).toHaveLength(2);
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe("input", () => {
  it.each([undefined, {}, { roomId: "LIVE" }, { roomId: "1; drop table rooms" }])(
    "%o is invalid",
    async (input) => {
      signIn();
      expect(await actions.endRoomForEveryone(input)).toMatchObject({ ok: false, code: "invalid" });
      expect(await actions.deleteRoomForGood(input)).toMatchObject({ ok: false, code: "invalid" });
      expect(log).toEqual([]);
    },
  );
});

describe("end the party", () => {
  it("calls admin_end_room and refreshes the page", async () => {
    signIn();
    expect(await actions.endRoomForEveryone({ roomId: LIVE })).toEqual({
      ok: true,
      data: { ended: true },
    });
    expect(log).toEqual([`rpc admin_end_room ${LIVE}`]);
    expect(rooms[0]).toMatchObject({ status: "ended", current_item_id: null });
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("an unknown room is a plain message", async () => {
    signIn();
    const r = await actions.endRoomForEveryone({ roomId: "33333333-3333-4333-8333-333333333333" });
    expect(r).toEqual({ ok: false, code: "failed", error: "That room no longer exists." });
  });

  it("a database failure doesn't reach the browser", async () => {
    signIn();
    rpcError = { message: "permission denied for function private.end_room_now" };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await actions.endRoomForEveryone({ roomId: LIVE });
    expect(r).toMatchObject({ ok: false, code: "failed" });
    expect(JSON.stringify(r)).not.toContain("permission");
  });
});

describe("delete", () => {
  it("an ended room: deleted at once", async () => {
    signIn();
    expect(await actions.deleteRoomForGood({ roomId: DONE })).toEqual({
      ok: true,
      data: { code: "DONE", wasLive: false },
    });
    expect(log).toEqual([`select rooms id=${DONE}`, `delete rooms id=${DONE},status=ended`]);
    expect(rooms.map((r) => r.code)).toEqual(["LIVE"]);
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("a live room: ended first, the grace waited, then deleted", async () => {
    signIn();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const p = actions.deleteRoomForGood({ roomId: LIVE });
    // The guard reads the credentials file (real I/O) before the action runs.
    for (let i = 0; i < 200 && log.length < 2; i++) await new Promise((r) => setImmediate(r));
    expect(log).toEqual([`select rooms id=${LIVE}`, `rpc admin_end_room ${LIVE}`]);
    expect(rooms.find((r) => r.id === LIVE)).toMatchObject({ status: "ended" });
    await vi.advanceTimersByTimeAsync(2900);
    expect(rooms.map((r) => r.code)).toEqual(["LIVE", "DONE"]); // not yet: the grace
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toEqual({ ok: true, data: { code: "LIVE", wasLive: true } });
    expect(log.at(-1)).toBe(`delete rooms id=${LIVE},status=ended`);
    expect(rooms.map((r) => r.code)).toEqual(["DONE"]);
  });

  it("a room that's gone says so", async () => {
    signIn();
    const r = await actions.deleteRoomForGood({ roomId: "33333333-3333-4333-8333-333333333333" });
    expect(r).toEqual({ ok: false, code: "failed", error: "That room no longer exists." });
    expect(refresh).not.toHaveBeenCalled();
  });
});
