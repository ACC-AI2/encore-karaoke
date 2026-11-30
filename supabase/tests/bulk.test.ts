// @vitest-environment node
/**
 * Migration 0010: bulk curator edits, promotion to 'manual', sticky 'manual',
 * admin_end_room, song-length duplicates, and pasted links out of search.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  expectError,
  freshDb,
  insertChannel,
  insertVideos,
  joinAs,
  makeRoom,
  type TestDb,
  type VideoFixture,
} from "./harness";

let db: TestDb;
const STAR = "UCbulkStarred000000001";

const FIX: VideoFixture[] = [
  ...Array.from({ length: 12 }, (_, i) => ({
    video_id: `bulk${String(i).padStart(7, "0")}`,
    channel_id: STAR,
    artist: "Bulk Artist",
    song: `Bulk Song ${i}`,
    raw_title: `Bulk Artist - Bulk Song ${i} (Karaoke)`,
    duration_seconds: 200,
  })),
  {
    video_id: "pastedlink1",
    artist: "Rare Band",
    song: "Pasted Tune",
    raw_title: "Rare Band - Pasted Tune",
    source: "link",
    duration_seconds: 210,
  },
  {
    video_id: "fallback001",
    artist: "Rare Band",
    song: "Fallback Tune",
    raw_title: "Rare Band - Fallback Tune (Karaoke)",
    source: "search",
    duration_seconds: 220,
  },
  {
    video_id: "dupsong0001",
    channel_id: STAR,
    artist: "Dup",
    song: "Same Song",
    raw_title: "Dup - Same Song (Karaoke)",
    duration_seconds: 240,
  },
  {
    video_id: "dupsong0002",
    artist: "Dup",
    song: "Same Song",
    raw_title: "Same Song - Dup",
    duration_seconds: 250,
  },
  {
    video_id: "dupsong0003",
    artist: "Dup",
    song: "Same Song",
    raw_title: "Same Song - Dup (1 hour loop)",
    duration_seconds: 3600,
  },
  {
    video_id: "dupsong0004",
    artist: "Dup",
    song: "Same Song",
    raw_title: "Same Song #shorts",
    duration_seconds: 40,
  },
];

const svc = <R = Record<string, unknown>>(fn: string, args: Record<string, unknown> = {}) =>
  db.rpc<R>(null, fn, args, "service_role");
const bulk = async (ids: string[], changes: unknown) =>
  (await db.rpcValue<number>(
    null,
    "admin_update_videos",
    { p_video_ids: ids, p_changes: JSON.stringify(changes) },
    "service_role",
  ))!;
const edit = (id: string, changes: unknown) =>
  svc("admin_update_video", { p_video_id: id, p_changes: JSON.stringify(changes) });
const row = async (id: string) =>
  (
    await db.sql<Record<string, unknown>>(
      "select * from public.catalogue_videos where video_id = $1",
      [id],
    )
  )[0];
const ids = FIX.slice(0, 12).map((f) => f.video_id);

let searcher: string;
let room: Awaited<ReturnType<typeof makeRoom>>;

beforeAll(async () => {
  db = await freshDb();
  await insertChannel(db, STAR, "Bulk Karaoke", true);
  await insertVideos(db, FIX);
  room = await makeRoom(db, { open: true });
  searcher = (await joinAs(db, room.code, "Searcher")).user;
}, 30_000);
afterAll(async () => {
  await db?.close();
});

describe("admin_update_videos", () => {
  it("changes every listed row in one call and returns how many; unknown ids are skipped", async () => {
    expect(
      await bulk([...ids.slice(0, 5), "nosuchvideo"], { hidden: true, note: "bulk hide" }),
    ).toBe(5);
    const rows = await db.sql<{ hidden: boolean; note: string }>(
      "select hidden, note from public.catalogue_videos where video_id = any($1)",
      [ids.slice(0, 5)],
    );
    expect(rows.every((r) => r.hidden && r.note === "bulk hide")).toBe(true);
    expect((await row(ids[5])).hidden).toBe(false);
    expect(await bulk(ids.slice(0, 5), { hidden: false })).toBe(5);
    expect(await bulk([], { hidden: true })).toBe(0);
  });

  it("parsed-field edits lock every row, and the guard then protects them", async () => {
    expect(await bulk(ids.slice(5, 8), { artist: "Curated Artist", version_tags: ["Duet"] })).toBe(
      3,
    );
    await db.as(
      null,
      (tx) =>
        tx.query("update public.catalogue_videos set artist = 'Parser' where video_id = any($1)", [
          ids.slice(5, 8),
        ]),
      "service_role",
    );
    const rows = await db.sql<{ artist: string; locked: boolean }>(
      "select artist, locked from public.catalogue_videos where video_id = any($1)",
      [ids.slice(5, 8)],
    );
    expect(rows.every((r) => r.artist === "Curated Artist" && r.locked)).toBe(true);
  });

  it("is atomic: an invalid change, or a disallowed promotion among the rows, changes nothing", async () => {
    await expectError(bulk(ids.slice(8, 10), { note: "x", language: "fr" }), "invalid_edit");
    // One 'sync' row among 'link' / 'search' rows: the whole call is refused.
    await expectError(
      bulk(["pastedlink1", "fallback001", ids[8]], { source: "manual", note: "promoted" }),
      "invalid_edit",
    );
    expect((await row("pastedlink1")).source).toBe("link");
    expect((await row("pastedlink1")).note).toBeNull();
    expect((await row(ids[8])).note).toBeNull();
  });

  it("refuses more than 1,000 ids", async () => {
    const many = Array.from({ length: 1001 }, (_, i) => `x${String(i).padStart(10, "0")}`);
    const err = await bulk(many, { note: "x" }).catch(
      (e: { message: string; detail?: string }) => e,
    );
    expect(err).toMatchObject({ message: "invalid_edit", detail: "at most 1000 video ids" });
  });

  it("is service_role only", async () => {
    await expectError(
      db.rpc(room.tv, "admin_update_videos", { p_video_ids: ids, p_changes: "{}" }),
      /permission denied for function admin_update_videos/,
    );
    await expectError(
      db.rpc(null, "admin_update_videos", { p_video_ids: ids, p_changes: "{}" }, "anon"),
      /permission denied/,
    );
  });
});

describe("source: promotion to manual, and sticky manual", () => {
  it("link and search rows can become manual; manual stays manual; sync cannot", async () => {
    await edit("pastedlink1", { source: "manual" });
    expect((await row("pastedlink1")).source).toBe("manual");
    expect(await bulk(["fallback001", "pastedlink1"], { source: "manual" })).toBe(2);
    expect((await row("fallback001")).source).toBe("manual");
    const err = await edit(ids[9], { source: "manual" }).catch(
      (e: { message: string; detail?: string }) => e,
    );
    expect(err).toMatchObject({ message: "invalid_edit" });
    expect((err as { detail: string }).detail).toContain(`${ids[9]} (sync)`);
    for (const source of ["sync", "link", 5]) {
      await expectError(edit("pastedlink1", { source }), "invalid_edit");
    }
    // Put them back for the search tests below (a curator-flagged superuser update).
    await db.pg.exec(`
      select set_config('encore.curator_edit', 'on', false);
      update public.catalogue_videos set source = 'link' where video_id = 'pastedlink1';
      update public.catalogue_videos set source = 'search' where video_id = 'fallback001';
      select set_config('encore.curator_edit', '', false);`);
    expect((await row("pastedlink1")).source).toBe("link");
  });

  it("a later sync upsert keeps 'manual'; other source changes still happen", async () => {
    await insertVideos(db, [
      {
        video_id: "manualkeep1",
        raw_title: "Keep",
        song: "Keep",
        source: "link",
        duration_seconds: 200,
      },
      {
        video_id: "linktosync1",
        raw_title: "Move",
        song: "Move",
        source: "link",
        duration_seconds: 200,
      },
    ]);
    await edit("manualkeep1", { source: "manual" });
    const upsert = (id: string) =>
      db.as(
        null,
        (tx) =>
          tx.query(
            `insert into public.catalogue_videos (video_id, raw_title, song, source, channel_id)
             values ($1, 'Synced title', 'Synced', 'sync', $2)
             on conflict (video_id) do update set raw_title = excluded.raw_title, source = excluded.source, channel_id = excluded.channel_id`,
            [id, STAR],
          ),
        "service_role",
      );
    await upsert("manualkeep1");
    await upsert("linktosync1");
    expect(await row("manualkeep1")).toMatchObject({
      source: "manual",
      raw_title: "Synced title",
      channel_starred: true,
    });
    expect(await row("linktosync1")).toMatchObject({ source: "sync", raw_title: "Synced title" });
  });
});

describe("pasted links stay out of other people's search", () => {
  it("search_catalogue (query and default list) leaves 'link' rows out; 'search' rows stay", async () => {
    const found = async (q: string) =>
      (
        await db.rpc<{ video_id: string }>(searcher, "search_catalogue", {
          p_query: q,
          p_limit: 100,
        })
      ).map((r) => r.video_id);
    expect(await found("rare band")).toContain("fallback001");
    expect(await found("rare band")).not.toContain("pastedlink1");
    expect(await found("pasted tune")).not.toContain("pastedlink1");
    expect(await found("")).not.toContain("pastedlink1");
  });

  it("the person who pasted it can still fetch and queue it by id", async () => {
    const guest = await joinAs(db, room.code, "Paster");
    const [song] = await db.rpc<{ video_id: string; source: string }>(guest.user, "get_songs", {
      p_video_ids: ["pastedlink1"],
    });
    expect(song).toMatchObject({ video_id: "pastedlink1", source: "link" });
    const [item] = await db.rpc<{ status: string }>(guest.user, "add_to_queue", {
      p_room_id: room.roomId,
      p_video_id: "pastedlink1",
    });
    expect(item.status).toBe("queued");
    expect(
      await db.select(
        null,
        "select 1 from public.songs where video_id = 'pastedlink1'",
        [],
        "service_role",
      ),
    ).toHaveLength(1);
  });

  it("curators find them with p_state 'pasted'; once promoted they are searchable", async () => {
    const pasted = await svc<{ video_id: string; source: string }>("admin_search_catalogue", {
      p_state: "pasted",
      p_limit: 200,
    });
    expect(pasted.length).toBeGreaterThan(0);
    expect(pasted.every((r) => r.source === "link")).toBe(true);
    expect(pasted.map((r) => r.video_id)).toContain("pastedlink1");
    await edit("pastedlink1", { source: "manual" });
    const found = (
      await db.rpc<{ video_id: string }>(searcher, "search_catalogue", { p_query: "pasted tune" })
    ).map((r) => r.video_id);
    expect(found[0]).toBe("pastedlink1");
  });

  it("the default-list index predicate leaves 'link' rows out", async () => {
    const [ix] = await db.sql<{ def: string }>(
      "select indexdef as def from pg_indexes where indexname = 'catalogue_videos_default_list_idx'",
    );
    expect(ix.def).toMatch(/source <> 'link'/);
  });
});

describe("admin_duplicate_songs", () => {
  it("counts song-length videos only (60-900 s or unknown)", async () => {
    const groups = await svc<{ song_key: string; copies: number; video_ids: string[] }>(
      "admin_duplicate_songs",
      { p_limit: 100 },
    );
    const g = groups.find((x) => x.song_key === "dup same song");
    expect(g).toMatchObject({ copies: 2, video_ids: ["dupsong0001", "dupsong0002"] });
  });
});

describe("admin_end_room", () => {
  it("ends a room as end_room does: playing song done, room frozen; twice is a no-op", async () => {
    const r = await makeRoom(db, { open: true });
    const g = await joinAs(db, r.code, "G");
    const [a] = await db.rpc<{ id: string }>(g.user, "add_to_queue", {
      p_room_id: r.roomId,
      p_video_id: ids[10],
    });
    const [b] = await db.rpc<{ id: string }>(g.user, "add_to_queue", {
      p_room_id: r.roomId,
      p_video_id: ids[11],
    });
    await db.rpc(r.tv, "advance_queue", {
      p_room_id: r.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });

    await svc("admin_end_room", { p_room_id: r.roomId });
    await svc("admin_end_room", { p_room_id: r.roomId });
    const [room] = await db.sql<Record<string, unknown>>(
      "select * from public.rooms where id = $1",
      [r.roomId],
    );
    expect(room).toMatchObject({
      status: "ended",
      playback: "idle",
      current_item_id: null,
      locked: true,
    });
    expect(room.ended_at).not.toBeNull();
    const items = await db.sql<{ id: string; status: string }>(
      "select id, status from public.queue_items where room_id = $1 order by position",
      [r.roomId],
    );
    expect(items).toEqual([
      { id: a.id, status: "done" },
      { id: b.id, status: "queued" },
    ]);
    await expectError(
      db.rpc(r.tv, "set_locked", { p_room_id: r.roomId, p_locked: false }),
      "room_ended",
    );
  });

  it("unknown room: room_not_found; clients cannot call it", async () => {
    await expectError(svc("admin_end_room", { p_room_id: crypto.randomUUID() }), "room_not_found");
    const r = await makeRoom(db);
    await expectError(
      db.rpc(r.tv, "admin_end_room", { p_room_id: r.roomId }),
      /permission denied for function admin_end_room/,
    );
    await expectError(
      db.rpc(null, "admin_end_room", { p_room_id: r.roomId }, "anon"),
      /permission denied/,
    );
  });
});
