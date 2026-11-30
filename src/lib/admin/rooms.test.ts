// @vitest-environment node
/**
 * Admin → Rooms data: the overview (states, counts, what's playing, totals, the
 * ended list), one room's detail (people, queue order, history, markers), reading in
 * chunks and pages so 200 busy rooms are counted in full, and the delete (a live
 * room is ended through admin_end_room first; only an ended row is deleted).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { deleteRoom, ID_CHUNK, PAGE_ROWS, roomDetail, roomsOverview, selectIn } =
  await import("./rooms");
const { roomState } = await import("./rooms-model");

type Row = Record<string, unknown>;
type Req = { table: string; op: "select" | "delete"; inSize: number[]; range?: [number, number] };

/**
 * A small PostgREST stand-in over in-memory tables: select/delete with in, eq, neq,
 * gte, order, limit, range and maybeSingle; rpc() is answered by `rpc`.
 */
function fakeDb(
  tables: Record<string, Row[]>,
  rpc: (fn: string, args: Row) => { error: { message: string } | null } = () => ({ error: null }),
) {
  const requests: Req[] = [];
  const rpcs: [string, Row][] = [];
  const db = {
    rpc: async (fn: string, args: Row) => {
      rpcs.push([fn, args]);
      return rpc(fn, args);
    },
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      const req: Req = { table, op: "select", inSize: [] };
      let limit = Infinity;
      let order: { col: string; asc: boolean } | null = null;
      let single = false;
      const run = () => {
        requests.push(req);
        const all = tables[table] ?? [];
        let rows = all.filter((r) => filters.every((f) => f(r)));
        if (req.op === "delete") {
          tables[table] = all.filter((r) => !rows.includes(r));
          return { data: rows.map((r) => ({ id: r.id })), error: null };
        }
        if (order) {
          const { col, asc } = order;
          rows = [...rows].sort(
            (a, b) => String(a[col]).localeCompare(String(b[col])) * (asc ? 1 : -1),
          );
        }
        if (req.range) rows = rows.slice(req.range[0], req.range[1] + 1);
        rows = rows.slice(0, limit);
        if (single) return { data: rows[0] ?? null, error: null };
        return { data: rows, error: null };
      };
      const q: Record<string, unknown> = {
        select: () => q,
        delete: () => ((req.op = "delete"), q),
        in: (c: string, v: unknown[]) => (
          req.inSize.push(v.length),
          filters.push((r) => v.includes(r[c])),
          q
        ),
        eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
        neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
        gte: (c: string, v: string) => (filters.push((r) => String(r[c] ?? "") >= v), q),
        order: (col: string, o?: { ascending?: boolean }) => (
          (order = { col, asc: o?.ascending ?? true }),
          q
        ),
        limit: (n: number) => ((limit = n), q),
        range: (a: number, b: number) => ((req.range = [a, b]), q),
        maybeSingle: () => ((single = true), q),
        then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
          Promise.resolve().then(run).then(res, rej),
      };
      return q;
    },
  };
  return { db: db as unknown as SupabaseClient, requests, rpcs, tables };
}

const NOW = new Date("2026-11-30T20:00:00Z");
const ago = (min: number) => new Date(NOW.getTime() - min * 60_000).toISOString();

function room(id: string, over: Row = {}): Row {
  return {
    id,
    code: "ABCD",
    theme_id: "christmas",
    status: "open",
    locked: false,
    playback: "idle",
    current_item_id: null,
    created_at: ago(120),
    opened_at: ago(110),
    ended_at: null,
    last_activity_at: ago(1),
    ...over,
  };
}
const person = (id: string, room_id: string, role: string, over: Row = {}): Row => ({
  id,
  room_id,
  role,
  display_name: id,
  joined_at: ago(100),
  updated_at: ago(90),
  removed_at: null,
  user_id: `uid-${id}`,
  ...over,
});
let seq = 0;
const item = (room_id: string, status: string, over: Row = {}): Row => ({
  id: `i${String(++seq).padStart(5, "0")}`,
  room_id,
  video_id: "vid00000001",
  participant_id: "host",
  singer_name: "Nok",
  position: seq,
  status,
  special: null,
  crowd_score: null,
  rating_count: 0,
  created_at: ago(60),
  started_at: null,
  ended_at: null,
  ...over,
});

describe("roomState", () => {
  const base = { status: "open", playback: "idle", currentItemId: null, lastActivityAt: ago(1) };
  it.each([
    [{ ...base, status: "lobby" }, "lobby"],
    [{ ...base, currentItemId: "x", playback: "playing" }, "playing"],
    [{ ...base, currentItemId: "x", playback: "paused" }, "paused"],
    [base, "open"],
    [{ ...base, lastActivityAt: ago(12 * 60 + 1) }, "idle"],
    [{ ...base, status: "ended" }, "ended"],
  ] as const)("%o → %s", (r, want) => {
    expect(roomState(r, NOW)).toBe(want);
  });
});

describe("roomsOverview", () => {
  it("lists not-ended rooms newest activity first with counts, the TV and what's playing", async () => {
    const playing = item("r1", "playing", {
      id: "cur",
      video_id: "vidplaying1",
      singer_name: "Ploy",
      special: "midnight",
      started_at: ago(2),
    });
    const { db } = fakeDb({
      rooms: [
        room("r1", {
          code: "PLAY",
          current_item_id: "cur",
          playback: "playing",
          locked: true,
          last_activity_at: ago(1),
        }),
        room("r2", { code: "LOBY", status: "lobby", last_activity_at: ago(5) }),
        room("r3", { code: "GONE", status: "ended", ended_at: ago(60 * 24 * 2) }),
        room("r4", { code: "OLDX", status: "ended", ended_at: ago(60 * 24 * 8) }),
      ],
      participants: [
        person("tv", "r1", "tv"),
        person("host", "r1", "host"),
        person("nok", "r1", "guest"),
        person("out", "r1", "guest", { removed_at: ago(10) }),
        person("h3", "r3", "host"),
        person("g3", "r3", "guest"),
      ],
      queue_items: [
        playing,
        item("r1", "queued"),
        item("r1", "queued"),
        item("r1", "done"),
        item("r1", "skipped"),
        item("r3", "done"),
        item("r3", "done"),
        item("r3", "queued"),
      ],
      catalogue_videos: [
        {
          video_id: "vidplaying1",
          artist: "Mariah Carey",
          song: "All I Want for Christmas Is You",
          raw_title: "x",
          duration_seconds: 241,
        },
      ],
    });
    const o = await roomsOverview(db, NOW);
    expect(o.active.map((r) => r.code)).toEqual(["PLAY", "LOBY"]);
    expect(o.active[0]).toMatchObject({
      state: "playing",
      locked: true,
      tvPaired: true,
      people: 2, // host + nok: not the TV, not the removed guest
      waiting: 2,
      sung: 1,
      nowPlaying: {
        itemId: "cur",
        artist: "Mariah Carey",
        song: "All I Want for Christmas Is You",
        singer: "Ploy",
        special: "midnight",
        startedAt: ago(2),
        durationSeconds: 241,
      },
    });
    expect(o.active[1]).toMatchObject({
      state: "lobby",
      tvPaired: false,
      people: 0,
      nowPlaying: null,
    });
    expect(o.totals).toEqual({ rooms: 2, people: 2, waiting: 2 });
    // Ended this week only.
    expect(o.ended.map((r) => [r.code, r.sung, r.people])).toEqual([["GONE", 2, 2]]);
    expect(o.activeTruncated).toBe(false);
  });

  it("copes with no rooms at all", async () => {
    const { db, requests } = fakeDb({ rooms: [] });
    const o = await roomsOverview(db, NOW);
    expect(o).toEqual({
      active: [],
      ended: [],
      totals: { rooms: 0, people: 0, waiting: 0 },
      activeTruncated: false,
      endedTruncated: false,
    });
    expect(requests.map((r) => r.table)).toEqual(["rooms", "rooms"]);
  });

  it("never sends host keys or user ids to the page", async () => {
    const { db } = fakeDb({
      rooms: [room("r1", { host_key_hash: "secret" })],
      participants: [person("host", "r1", "host")],
      room_secrets: [{ room_id: "r1", host_key_hash: "secret" }],
    });
    const json = JSON.stringify([await roomsOverview(db, NOW), await roomDetail(db, "r1", NOW)]);
    expect(json).not.toContain("secret");
    expect(json).not.toContain("uid-");
  });

  it("200 busy rooms: ids in chunks, rows in pages, every song counted", async () => {
    const rooms: Row[] = [];
    const people: Row[] = [];
    const items: Row[] = [];
    for (let i = 0; i < 200; i++) {
      const id = `room${String(i).padStart(4, "0")}`;
      rooms.push(room(id, { code: "ABCD", last_activity_at: ago(i % 600) }));
      for (let p = 0; p < 4; p++) people.push(person(`${id}-p${p}`, id, p ? "guest" : "host"));
      for (let s = 0; s < 8; s++) items.push(item(id, "queued"));
      for (let s = 0; s < 12; s++) items.push(item(id, "done"));
    }
    const { db, requests } = fakeDb({ rooms, participants: people, queue_items: items });
    const o = await roomsOverview(db, NOW);
    expect(o.active).toHaveLength(200);
    expect(o.totals).toEqual({ rooms: 200, people: 800, waiting: 1600 });
    expect(o.active.every((r) => r.sung === 12)).toBe(true);
    const qi = requests.filter((r) => r.table === "queue_items" && r.inSize.length);
    expect(Math.max(...requests.flatMap((r) => r.inSize))).toBeLessThanOrEqual(ID_CHUNK);
    // 4000 song rows over 2 chunks: more than one page per chunk.
    expect(qi.filter((r) => r.range && r.range[0] > 0).length).toBeGreaterThan(0);
  });
});

describe("selectIn", () => {
  it("pages until a short page, and chunks the ids", async () => {
    const rows = Array.from({ length: PAGE_ROWS * 2 + 5 }, (_, i) => ({
      id: String(i).padStart(6, "0"),
      room_id: i % 2 ? "a" : "b",
    }));
    const { db, requests } = fakeDb({ t: rows });
    const out = await selectIn(db, "t", "id, room_id", "room_id", ["a", "b", "a"]);
    expect(out).toHaveLength(rows.length);
    expect(new Set(out.map((r) => r.id)).size).toBe(rows.length);
    expect(requests.map((r) => r.range?.[0])).toEqual([0, PAGE_ROWS, PAGE_ROWS * 2]);
    expect(requests[0].inSize).toEqual([2]); // de-duplicated
  });

  it("no ids: no request", async () => {
    const { db, requests } = fakeDb({});
    expect(await selectIn(db, "t", "id", "room_id", [])).toEqual([]);
    expect(requests).toHaveLength(0);
  });
});

describe("roomDetail", () => {
  it("people (TV, hosts, guests), the queue in play order, the playing song and history", async () => {
    const { db } = fakeDb({
      rooms: [room("r1", { current_item_id: "cur", playback: "paused" })],
      participants: [
        person("nok", "r1", "guest", { joined_at: ago(50) }),
        person("tv", "r1", "tv", { joined_at: ago(119) }),
        person("host", "r1", "host", { display_name: "Sam" }),
        person("out", "r1", "guest", { removed_at: ago(5), joined_at: ago(40) }),
        person("else", "r2", "guest"),
      ],
      queue_items: [
        item("r1", "queued", { id: "q2", position: 2, special: "closing_carol" }),
        item("r1", "queued", { id: "q1", position: 1, participant_id: "nok", singer_name: "Nok" }),
        item("r1", "playing", { id: "cur", started_at: ago(1) }),
        item("r1", "done", { id: "h1", ended_at: ago(30), crowd_score: "4.5", rating_count: 6 }),
        item("r1", "failed", { id: "h2", ended_at: ago(10) }),
        item("r1", "skipped", { id: "h3", ended_at: ago(20), participant_id: "gone" }),
        item("r2", "queued", { id: "other" }),
      ],
      catalogue_videos: [
        {
          video_id: "vid00000001",
          artist: "A",
          song: "S",
          raw_title: "A - S",
          duration_seconds: 200,
        },
      ],
    });
    const d = (await roomDetail(db, "r1", NOW))!;
    expect(d.room).toMatchObject({
      state: "paused",
      people: 2,
      waiting: 2,
      sung: 1,
      tvPaired: true,
    });
    expect(d.people.map((p) => [p.name, p.role, !!p.removedAt])).toEqual([
      ["tv", "tv", false],
      ["Sam", "host", false],
      ["nok", "guest", false],
      ["out", "guest", true],
    ]);
    expect(d.queue.map((s) => [s.id, s.addedBy, s.special])).toEqual([
      ["q1", "nok", null],
      ["q2", "Sam", "closing_carol"],
    ]);
    expect(d.playing).toMatchObject({ id: "cur", artist: "A", song: "S" });
    expect(d.history.map((s) => [s.id, s.status])).toEqual([
      ["h2", "failed"],
      ["h3", "skipped"],
      ["h1", "done"],
    ]);
    expect(d.history.find((s) => s.id === "h1")).toMatchObject({ crowdScore: 4.5, ratingCount: 6 });
    expect(d.history.find((s) => s.id === "h3")?.addedBy).toBeNull();
  });

  it("an unknown room is null", async () => {
    const { db } = fakeDb({ rooms: [] });
    expect(await roomDetail(db, "nope", NOW)).toBeNull();
  });
});

describe("deleteRoom", () => {
  it("a live room is ended through admin_end_room, then (after the grace) deleted", async () => {
    const order: string[] = [];
    const t = fakeDb({ rooms: [room("r1", { code: "LIVE" })] }, (fn, args) => {
      order.push(fn);
      // What end_room_now does to the row.
      const r = t.tables.rooms.find((x) => x.id === args.p_room_id)!;
      Object.assign(r, { status: "ended", ended_at: NOW.toISOString(), current_item_id: null });
      return { error: null };
    });
    const sleep = vi.fn(async (ms: number) => void order.push(`sleep ${ms}`));
    const r = await deleteRoom(t.db, "r1", { graceMs: 3000, sleep });
    expect(r).toEqual({ code: "LIVE", wasLive: true });
    expect(order).toEqual(["admin_end_room", "sleep 3000"]);
    expect(t.rpcs).toEqual([["admin_end_room", { p_room_id: "r1" }]]);
    expect(t.tables.rooms).toEqual([]);
    const del = t.requests.find((q) => q.op === "delete");
    expect(del?.table).toBe("rooms");
  });

  it("an ended room is deleted straight away, with no end call and no wait", async () => {
    const t = fakeDb({ rooms: [room("r1", { code: "DONE", status: "ended", ended_at: ago(5) })] });
    const sleep = vi.fn(async () => {});
    expect(await deleteRoom(t.db, "r1", { sleep })).toEqual({ code: "DONE", wasLive: false });
    expect(t.rpcs).toEqual([]);
    expect(sleep).not.toHaveBeenCalled();
    expect(t.tables.rooms).toEqual([]);
  });

  it("only an ended row is deleted: if ending didn't take, nothing goes", async () => {
    const t = fakeDb({ rooms: [room("r1", { code: "STUK" })] }); // rpc "succeeds" but changes nothing
    await expect(deleteRoom(t.db, "r1", { graceMs: 0 })).rejects.toThrow("STUK wasn't deleted");
    expect(t.tables.rooms).toHaveLength(1);
  });

  it("an unknown room says so", async () => {
    const t = fakeDb({ rooms: [] });
    await expect(deleteRoom(t.db, "r1", { graceMs: 0 })).rejects.toThrow("no longer exists");
  });

  it("a failed end stops the delete", async () => {
    const t = fakeDb({ rooms: [room("r1")] }, () => ({ error: { message: "boom" } }));
    await expect(deleteRoom(t.db, "r1", { graceMs: 0 })).rejects.toThrow("admin_end_room: boom");
    expect(t.tables.rooms).toHaveLength(1);
  });
});
