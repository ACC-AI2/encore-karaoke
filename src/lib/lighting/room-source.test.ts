// @vitest-environment node
/**
 * The Supabase room source against a fake PostgREST (real supabase-js, real HTTP)
 * that applies the filters it is sent (eq, in, is, gt, order, limit): what the
 * source asks for, how it maps rows, and that strangers' rooms can't crowd the
 * household's party out. Read only: the test fails on any request that isn't a GET.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createClient } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSupabaseRoomSource } from "./room-source";

const NOW = Date.UTC(2026, 11, 24, 13, 0);
const iso = (ms: number) => new Date(ms).toISOString();
const R1 = "aaaaaaaa-0000-4000-8000-000000000001";
const R2 = "bbbbbbbb-0000-4000-8000-000000000002";

type Row = Record<string, unknown>;
let server: Server;
let url: string;
let requests: { method: string; table: string; query: URLSearchParams }[];
let tables: Record<string, Row[]>;
let failures: Record<string, { status: number; body: unknown }>;
/** Columns the database doesn't have yet (selecting one fails as PostgREST does). */
let missingColumns: string[];

/** Just enough of PostgREST's query language for these reads. */
function select(rows: Row[], q: URLSearchParams): Row[] {
  let out = [...rows];
  const list = (v: string) =>
    v
      .replace(/^\(|\)$/g, "")
      .split(",")
      .map((x) => x.replace(/^"|"$/g, ""));
  for (const [col, expr] of q) {
    if (["select", "order", "limit", "offset"].includes(col)) continue;
    const [op, ...rest] = expr.split(".");
    const val = rest.join(".");
    out = out.filter((r) => {
      const x = r[col];
      if (op === "eq") return String(x) === val;
      if (op === "in") return list(val).includes(String(x));
      if (op === "is") return val === "null" ? x === null || x === undefined : String(x) === val;
      if (op === "gt") return String(x) > val;
      throw new Error(`fake PostgREST: no ${op}`);
    });
  }
  const order = q.get("order");
  if (order) {
    const [col, dir] = order.split(".");
    out.sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (dir === "desc" ? -1 : 1));
  }
  const limit = q.get("limit");
  const cols = (q.get("select") ?? "*").split(",").map((c) => c.trim());
  const picked = cols.includes("*")
    ? out
    : out.map((r) => Object.fromEntries(cols.filter((c) => c in r).map((c) => [c, r[c]])));
  return limit ? picked.slice(0, Number(limit)) : picked;
}

beforeEach(async () => {
  requests = [];
  tables = { rooms: [], participants: [], trusted_tv_devices: [], queue_items: [] };
  failures = {};
  missingColumns = [];
  server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const table = /^\/rest\/v1\/(\w+)$/.exec(u.pathname)?.[1] ?? "";
    requests.push({ method: req.method ?? "", table, query: u.searchParams });
    const asked = (u.searchParams.get("select") ?? "").split(",").map((c) => c.trim());
    const gone = asked.find((c) => missingColumns.includes(c));
    const fail =
      failures[table] ??
      (gone
        ? {
            status: 400,
            body: { code: "42703", message: `column ${table}.${gone} does not exist` },
          }
        : undefined);
    const [status, body] = fail
      ? [fail.status, fail.body]
      : [200, select(tables[table] ?? [], u.searchParams)];
    res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  expect(requests.every((r) => r.method === "GET")).toBe(true);
  await new Promise((r) => server.close(r));
});

const source = (logs: string[] = []) =>
  createSupabaseRoomSource(
    createClient(url, "sb_secret_test", {
      auth: { persistSession: false, autoRefreshToken: false },
    }),
    (l) => logs.push(l),
  );

const roomRow = (id: string, over: Row = {}): Row => ({
  id,
  code: "KXRT",
  theme_id: "christmas",
  status: "open",
  created_at: iso(NOW - 3600_000),
  opened_at: iso(NOW - 1800_000),
  last_activity_at: iso(NOW - 60_000),
  current_item_id: null,
  playback: "idle",
  ...over,
});
const tv = (roomId: string, userId: string, joinedAt: number): Row => ({
  id: `tv-${roomId}`,
  room_id: roomId,
  user_id: userId,
  role: "tv",
  joined_at: iso(joinedAt),
  removed_at: null,
});

/** The household's party on its trusted TV, under 200 newer rooms made by strangers. */
function crowded() {
  tables.trusted_tv_devices = [
    { user_id: "u-home", revoked_at: null },
    { user_id: "u-revoked", revoked_at: iso(NOW - 86_400_000) },
  ];
  tables.rooms.push(
    roomRow(R1, { created_at: iso(NOW - 7200_000), opened_at: iso(NOW - 7000_000) }),
  );
  tables.participants.push(tv(R1, "u-home", NOW - 7200_000));
  for (let i = 0; i < 200; i++) {
    const id = `cccccccc-0000-4000-8000-${String(i).padStart(12, "0")}`;
    tables.rooms.push(
      roomRow(id, {
        code: "ZZZZ",
        created_at: iso(NOW - i * 1000),
        opened_at: iso(NOW - i * 1000),
      }),
    );
    tables.participants.push(tv(id, `u-stranger-${i}`, NOW - i * 1000));
  }
  // A room whose TV was trusted once, then revoked.
  tables.rooms.push(roomRow(R2, { created_at: iso(NOW - 10) }));
  tables.participants.push(tv(R2, "u-revoked", NOW - 10));
}

describe("Supabase room source", () => {
  it("trusted: 200 newer stranger rooms can't push the household's party out", async () => {
    crowded();
    const c = await source().candidates(NOW, "trusted");
    expect(c.anyTrustedScreen).toBe(true);
    expect(c.rooms.map((r) => [r.id, r.tvTrusted])).toEqual([[R1, true]]);
    // Selected by trusted TV in the database, not "newest rooms, then filter".
    const p = requests.find((r) => r.table === "participants")!;
    expect(p.query.get("role")).toBe("eq.tv");
    expect(p.query.get("user_id")).toMatch(/^in\.\(.*u-home.*\)$/);
    expect(p.query.get("user_id")).not.toMatch(/stranger|revoked/);
    const rooms = requests.find((r) => r.table === "rooms")!;
    expect(rooms.query.get("id")).toBe(`in.(${R1})`);
    expect(rooms.query.get("status")).toBe("in.(lobby,open)");
    expect(rooms.query.get("last_activity_at")).toBe(`gt.${iso(NOW - 12 * 3600_000)}`);
    expect(requests.find((r) => r.table === "trusted_tv_devices")!.query.get("revoked_at")).toBe(
      "is.null",
    );
  });

  it("trusted: an ended or idle party on the trusted TV is not a candidate", async () => {
    crowded();
    tables.rooms[0] = roomRow(R1, { last_activity_at: iso(NOW - 13 * 3600_000) });
    expect((await source().candidates(NOW, "trusted")).rooms).toEqual([]);
    tables.rooms[0] = roomRow(R1, { status: "ended" });
    expect((await source().candidates(NOW, "trusted")).rooms).toEqual([]);
  });

  it("trusted with no trusted screen: no rooms asked for at all", async () => {
    crowded();
    tables.trusted_tv_devices = [];
    const c = await source().candidates(NOW, "trusted");
    expect(c).toEqual({ rooms: [], anyTrustedScreen: false });
    expect(requests.map((r) => r.table)).toEqual(["trusted_tv_devices"]);
  });

  it("no trusted_tv_devices table yet: no trusted screen, said once", async () => {
    crowded();
    failures.trusted_tv_devices = {
      status: 404,
      body: {
        code: "PGRST205",
        message: "Could not find the table 'public.trusted_tv_devices' in the schema cache",
      },
    };
    const logs: string[] = [];
    const s = source(logs);
    expect(await s.candidates(NOW, "trusted")).toEqual({ rooms: [], anyTrustedScreen: false });
    await s.candidates(NOW, "trusted");
    expect(logs).toEqual(["trusted_tv_devices not in the database yet: no trusted screen"]);
  });

  it("any (testing only): the newest live rooms, whoever made them", async () => {
    crowded();
    const c = await source().candidates(NOW, "any");
    expect(c.rooms).toHaveLength(20);
    expect(c.rooms.some((r) => r.id === R1)).toBe(false);
  });

  it("a database error is thrown (the bridge logs it once and holds the lights)", async () => {
    crowded();
    failures.participants = { status: 500, body: { code: "XX000", message: "boom" } };
    await expect(source().candidates(NOW, "trusted")).rejects.toThrow(/participants: boom/);
  });

  it("snapshot: room, people (not removed) and recent items, numeric scores as numbers", async () => {
    tables.rooms = [roomRow(R1, { current_item_id: "q2", playback: "playing" }), roomRow(R2)];
    tables.participants = [
      {
        id: "p1",
        room_id: R1,
        display_name: "Anna",
        colour: "#FF7AA2",
        role: "guest",
        removed_at: null,
      },
      {
        id: "p2",
        room_id: R1,
        display_name: "Gone",
        colour: "#000000",
        role: "guest",
        removed_at: iso(NOW),
      },
      {
        id: "p3",
        room_id: R2,
        display_name: "Other",
        colour: "#000000",
        role: "guest",
        removed_at: null,
      },
    ];
    tables.queue_items = [
      {
        id: "q2",
        room_id: R1,
        status: "playing",
        participant_id: "p1",
        singer_name: "Anna",
        started_at: iso(NOW - 5000),
        crowd_score: null,
        rating_count: 0,
        updated_at: iso(NOW - 5000),
      },
      {
        id: "q1",
        room_id: R1,
        status: "done",
        participant_id: "p1",
        singer_name: "Anna",
        started_at: iso(NOW - 300_000),
        crowd_score: "4.5",
        rating_count: 4,
        updated_at: iso(NOW - 6000),
      },
      {
        id: "q0",
        room_id: R1,
        status: "queued",
        participant_id: "p1",
        singer_name: "Anna",
        started_at: null,
        crowd_score: null,
        rating_count: 0,
        updated_at: iso(NOW),
      },
    ];
    const s = await source().snapshot(R1, NOW);
    expect(s).toEqual({
      room: {
        id: R1,
        code: "KXRT",
        themeId: "christmas",
        status: "open",
        currentItemId: "q2",
        playback: "playing",
      },
      participants: [{ id: "p1", displayName: "Anna", colour: "#FF7AA2", role: "guest" }],
      items: [
        {
          id: "q2",
          status: "playing",
          participantId: "p1",
          singerName: "Anna",
          startedAt: NOW - 5000,
          crowdScore: null,
          ratingCount: 0,
          singerParticipantId: null,
          special: null,
        },
        {
          id: "q1",
          status: "done",
          participantId: "p1",
          singerName: "Anna",
          startedAt: NOW - 300_000,
          crowdScore: 4.5,
          ratingCount: 4,
          singerParticipantId: null,
          special: null,
        },
      ],
    });
  });

  it("snapshot: a room idle for 12 hours reads as ended; an unknown room is null; bad rows fail loudly", async () => {
    tables.rooms = [roomRow(R1, { last_activity_at: iso(NOW - 13 * 3600_000) })];
    expect((await source().snapshot(R1, NOW))?.room.status).toBe("ended");
    expect(await source().snapshot(R2, NOW)).toBeNull();
    tables.rooms = [roomRow(R1, { status: "party" })];
    await expect(source().snapshot(R1, NOW)).rejects.toThrow(/unexpected rooms rows/);
  });

  it("migration 0015's singer and special: used when there, one line and the old columns when not", async () => {
    tables.rooms = [roomRow(R1, { current_item_id: "q1", playback: "playing" })];
    tables.queue_items = [
      {
        id: "q1",
        room_id: R1,
        status: "playing",
        participant_id: "p-host",
        singer_name: "Everyone",
        started_at: iso(NOW - 5000),
        crowd_score: null,
        rating_count: 0,
        updated_at: iso(NOW),
        singer_participant_id: null,
        special: "everyone",
      },
    ];
    // Before 0015: the columns don't exist.
    missingColumns = ["singer_participant_id", "special"];
    const logs: string[] = [];
    const s = source(logs);
    const before = await s.snapshot(R1, NOW);
    expect(before?.items[0]).toMatchObject({ id: "q1", singerParticipantId: null, special: null });
    await s.snapshot(R1, NOW + 1000);
    expect(logs).toEqual([
      "queue_items has no singer_participant_id/special yet (migration 0015 not applied): using the adder's colour",
    ]);
    // Within 30 minutes it doesn't ask again.
    const asks = () =>
      requests.filter(
        (r) => r.table === "queue_items" && r.query.get("select")?.includes("special"),
      ).length;
    expect(asks()).toBe(1);
    // 0015 is applied; 30 minutes on, it looks again and uses them.
    missingColumns = [];
    const after = await s.snapshot(R1, NOW + 31 * 60_000);
    expect(after?.items[0]).toMatchObject({ singerParticipantId: null, special: "everyone" });
    expect(logs.at(-1)).toBe(
      "queue_items has singer_participant_id and special now (migration 0015): using them",
    );
    // A fresh source on a migrated database: no line at all.
    const quiet: string[] = [];
    tables.queue_items[0].singer_participant_id = "p-anna";
    tables.queue_items[0].special = null;
    expect((await source(quiet).snapshot(R1, NOW))?.items[0]).toMatchObject({
      singerParticipantId: "p-anna",
      special: null,
    });
    expect(quiet).toEqual([]);
  });
});
