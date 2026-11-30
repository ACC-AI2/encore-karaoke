// @vitest-environment node
/**
 * Library curation (migration 0009): hidden / locked / note, the curation
 * guard on catalogue_videos, hidden videos disappearing from every client
 * path, and the service-role-only admin functions.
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
const STAR = "UCcurStarred0000000001";
const PLAIN = "UCcurPlain000000000001";
const UNSYNCED = "UCcurUnsynced000000001";

const FIX: VideoFixture[] = [
  {
    video_id: "curbohem001",
    channel_id: STAR,
    artist: "Queen",
    song: "Bohemian Rhapsody",
    raw_title: "Queen - Bohemian Rhapsody (Karaoke Version)",
    duration_seconds: 360,
    published_at: "2026-05-01T00:00:00Z",
  },
  {
    video_id: "curbohem002",
    channel_id: PLAIN,
    artist: "Queen",
    song: "Bohemian Rhapsody!",
    raw_title: "Bohemian Rhapsody - Queen | Karaoke",
    duration_seconds: 355,
    published_at: "2026-06-01T00:00:00Z",
  },
  {
    video_id: "curbohem003",
    channel_id: PLAIN,
    artist: "queen",
    song: "bohemian  rhapsody",
    raw_title: "queen bohemian rhapsody karaoke lower key",
    duration_seconds: 350,
    published_at: "2026-07-01T00:00:00Z",
  },
  {
    video_id: "curhello001",
    channel_id: STAR,
    artist: "Adele",
    song: "Hello",
    raw_title: "Adele - Hello (Karaoke)",
    duration_seconds: 300,
    published_at: "2026-08-01T00:00:00Z",
  },
  {
    video_id: "curshort001",
    channel_id: STAR,
    artist: "Adele",
    song: "Hello (short)",
    raw_title: "Hello #shorts",
    duration_seconds: 30,
    published_at: "2026-09-01T00:00:00Z",
  },
  {
    video_id: "curdead0001",
    channel_id: PLAIN,
    artist: "Nobody",
    song: "Gone",
    raw_title: "Gone (Karaoke)",
    embeddable: false,
    published_at: "2026-02-01T00:00:00Z",
  },
  {
    video_id: "curthai0001",
    channel_id: PLAIN,
    artist: "บอดี้สแลม",
    song: "คิดถึง",
    raw_title: "คิดถึง - บอดี้สแลม [คาราโอเกะ]",
    language: "th",
    duration_seconds: 280,
    published_at: "2026-03-01T00:00:00Z",
  },
];

const svc = <R = Record<string, unknown>>(fn: string, args: Record<string, unknown> = {}) =>
  db.rpc<R>(null, fn, args, "service_role");
const row = async (id: string) =>
  (
    await db.sql<Record<string, unknown>>(
      "select * from public.catalogue_videos where video_id = $1",
      [id],
    )
  )[0];
const edit = (id: string, changes: unknown) =>
  svc("admin_update_video", { p_video_id: id, p_changes: JSON.stringify(changes) });

/** The worker's upsert, as PostgREST sends it: insert ... on conflict do update set <sent columns>. */
async function syncUpsert(v: Record<string, unknown>) {
  const cols = Object.keys(v);
  await db.as(
    null,
    (tx) =>
      tx.query(
        `insert into public.catalogue_videos (${cols.join(", ")})
         select ${cols.map((c) => `t.${c}`).join(", ")}
         from jsonb_populate_record(null::public.catalogue_videos, $1::jsonb) t
         on conflict (video_id) do update set ${cols
           .filter((c) => c !== "video_id")
           .map((c) => `${c} = excluded.${c}`)
           .join(", ")}`,
        [JSON.stringify(v)],
      ),
    "service_role",
  );
}

let searcher: string;
let room: Awaited<ReturnType<typeof makeRoom>>;

beforeAll(async () => {
  db = await freshDb();
  await insertChannel(db, STAR, "Starred Karaoke", true);
  await insertChannel(db, PLAIN, "Plain Karaoke", false);
  await insertVideos(db, FIX);
  room = await makeRoom(db, { open: true });
  searcher = (await joinAs(db, room.code, "Searcher")).user;
}, 30_000);
afterAll(async () => {
  await db?.close();
});

describe("columns", () => {
  it("hidden and locked default false, note null; source 'manual' is allowed", async () => {
    expect(await row("curhello001")).toMatchObject({ hidden: false, locked: false, note: null });
    await insertVideos(db, [
      { video_id: "curmanual01", raw_title: "Manual", song: "Manual", source: "manual" },
    ]);
    expect((await row("curmanual01")).source).toBe("manual");
    await expectError(
      insertVideos(db, [
        { video_id: "curbadsrc01", raw_title: "x", song: "x", source: "bogus" as never },
      ]),
      /catalogue_videos_source_check/,
    );
  });
});

describe("the curation guard", () => {
  it("a sync upsert cannot change the four parsed fields of a locked row; other columns update", async () => {
    await edit("curhello001", {
      artist: "ADELE",
      song: "Hello (curated)",
      version_tags: ["Lower Key"],
      language: "en",
    });
    expect(await row("curhello001")).toMatchObject({ locked: true, song: "Hello (curated)" });
    await syncUpsert({
      video_id: "curhello001",
      channel_id: STAR,
      raw_title: "Adele - Hello (Karaoke) [new title]",
      artist: "Adele",
      song: "Hello",
      version_tags: [],
      language: "other",
      duration_seconds: 301,
      embeddable: true,
      source: "sync",
    });
    expect(await row("curhello001")).toMatchObject({
      artist: "ADELE",
      song: "Hello (curated)",
      version_tags: ["Lower Key"],
      language: "en",
      raw_title: "Adele - Hello (Karaoke) [new title]",
      duration_seconds: 301,
      locked: true,
    });
  });

  it("a re-parse (plain UPDATE) of a locked row is ignored for those fields", async () => {
    await db.as(
      null,
      (tx) =>
        tx.query(
          "update public.catalogue_videos set song = 'Reparsed', artist = null where video_id = 'curhello001'",
        ),
      "service_role",
    );
    expect(await row("curhello001")).toMatchObject({ song: "Hello (curated)", artist: "ADELE" });
  });

  it("unlocked rows update normally", async () => {
    await syncUpsert({
      video_id: "curbohem003",
      raw_title: "queen bohemian rhapsody karaoke lower key",
      song: "Bohemian Rhapsody",
      artist: "Queen",
    });
    expect(await row("curbohem003")).toMatchObject({ song: "Bohemian Rhapsody", artist: "Queen" });
  });

  it("hidden, locked and note never change without a curator edit, whatever a writer sends", async () => {
    await edit("curdead0001", { hidden: true, note: "removed by the admin" });
    await syncUpsert({
      video_id: "curdead0001",
      raw_title: "Gone (Karaoke)",
      song: "Gone",
      hidden: false,
      locked: true,
      note: null,
    });
    await db.as(
      null,
      (tx) =>
        tx.query(
          "update public.catalogue_videos set hidden = false, note = 'x' where video_id = 'curdead0001'",
        ),
      "service_role",
    );
    expect(await row("curdead0001")).toMatchObject({
      hidden: true,
      locked: false,
      note: "removed by the admin",
    });
  });

  it("the edit flag does not outlive admin_update_video in the same transaction", async () => {
    await db.as(
      null,
      async (tx) => {
        await tx.query(
          "select * from public.admin_update_video('curbohem002', '{\"note\": \"first\"}')",
        );
        await tx.query(
          "update public.catalogue_videos set note = 'sneaky' where video_id = 'curbohem002'",
        );
      },
      "service_role",
    );
    expect((await row("curbohem002")).note).toBe("first");
  });
});

describe("admin_update_video", () => {
  it("returns the updated row; editing a parsed field locks it; locked:false unlocks", async () => {
    const [r] = await edit("curbohem002", { song: "  Bohemian Rhapsody  ", artist: "Queen" });
    expect(r).toMatchObject({
      video_id: "curbohem002",
      song: "Bohemian Rhapsody",
      locked: true,
      channel_title: "Plain Karaoke",
    });
    expect(Number(r.total_count)).toBe(1);
    await edit("curbohem002", { locked: false });
    await db.as(
      null,
      (tx) =>
        tx.query(
          "update public.catalogue_videos set song = 'Reparse wins' where video_id = 'curbohem002'",
        ),
      "service_role",
    );
    expect((await row("curbohem002")).song).toBe("Reparse wins");
    // An edit that also says locked:false stays unlocked.
    await edit("curbohem002", { song: "Bohemian Rhapsody", locked: false });
    expect(await row("curbohem002")).toMatchObject({ song: "Bohemian Rhapsody", locked: false });
    // Hidden/note-only edits do not lock.
    await edit("curbohem002", { note: "check the key" });
    expect((await row("curbohem002")).locked).toBe(false);
    // Clearing: artist null, language null, note null.
    await edit("curbohem002", { artist: null, language: null, note: null, locked: false });
    expect(await row("curbohem002")).toMatchObject({ artist: null, language: null, note: null });
    await edit("curbohem002", { artist: "Queen", language: "en", locked: false });
  });

  it.each([
    [{ song: "" }, "song must be a non-empty string"],
    [{ song: 5 }, "song must be a non-empty string"],
    [{ version_tags: "Duet" }, "version_tags must be an array of strings"],
    [{ version_tags: [1] }, "version_tags must be an array of strings"],
    [{ language: "fr" }, "language must be en, th, id, other or null"],
    [{ hidden: "yes" }, "hidden must be true or false"],
    [{ note: "x".repeat(2001) }, "note must be a string"],
    [{ embeddable: true }, "unknown keys: embeddable"],
    [[], "changes must be a JSON object"],
  ])("refuses %j with invalid_edit", async (changes, detail) => {
    const err = await edit("curbohem001", changes).catch(
      (e: { message: string; detail?: string }) => e,
    );
    expect(err).toMatchObject({ message: "invalid_edit" });
    expect((err as { detail?: string }).detail).toContain(detail);
  });

  it("unknown video: song_not_found", async () => {
    await expectError(edit("nosuchvideo", { note: "x" }), "song_not_found");
  });
});

describe("hidden videos disappear from every client path", () => {
  beforeAll(async () => {
    await insertVideos(db, [
      {
        video_id: "curhide0001",
        channel_id: STAR,
        artist: "Wham!",
        song: "Last Christmas",
        raw_title: "Wham! - Last Christmas (Karaoke)",
        duration_seconds: 260,
        published_at: "2026-12-01T00:00:00Z",
      },
    ]);
  });

  it("songs view, search_catalogue (query and default list), get_songs, add_to_queue", async () => {
    const guest = await joinAs(db, room.code, "Guest");
    const [item] = await db.rpc<{ id: string }>(guest.user, "add_to_queue", {
      p_room_id: room.roomId,
      p_video_id: "curhide0001",
    });
    const seen = async () => ({
      view: (
        await db.select(
          null,
          "select 1 from public.songs where video_id = 'curhide0001'",
          [],
          "service_role",
        )
      ).length,
      search: (
        await db.rpc<{ video_id: string }>(searcher, "search_catalogue", {
          p_query: "last christmas",
        })
      ).filter((r) => r.video_id === "curhide0001").length,
      list: (
        await db.rpc<{ video_id: string }>(searcher, "search_catalogue", {
          p_query: "",
          p_limit: 100,
        })
      ).filter((r) => r.video_id === "curhide0001").length,
      get: (await db.rpc(searcher, "get_songs", { p_video_ids: ["curhide0001"] })).length,
    });
    expect(await seen()).toEqual({ view: 1, search: 1, list: 1, get: 1 });

    await edit("curhide0001", { hidden: true });
    expect(await seen()).toEqual({ view: 0, search: 0, list: 0, get: 0 });
    await expectError(
      db.rpc(room.tv, "add_to_queue", { p_room_id: room.roomId, p_video_id: "curhide0001" }),
      "song_not_found",
    );

    // Already queued: it still plays, and the snapshot still shows it.
    expect(
      await db.rpcValue(room.tv, "advance_queue", {
        p_room_id: room.roomId,
        p_expected_item_id: null,
        p_outcome: "done",
      }),
    ).toBe(item.id);
    const snap = (await db.rpcValue<{ queue: { id: string; song: { song: string } }[] }>(
      room.tv,
      "room_snapshot",
      { p_room_id: room.roomId },
    ))!;
    expect(snap.queue[0]).toMatchObject({ id: item.id, song: { song: "Last Christmas" } });

    await edit("curhide0001", { hidden: false });
    expect(await seen()).toEqual({ view: 1, search: 1, list: 1, get: 1 });
  });

  it("the default-list index leaves hidden rows out", async () => {
    const [ix] = await db.sql<{ def: string }>(
      "select indexdef as def from pg_indexes where indexname = 'catalogue_videos_default_list_idx'",
    );
    expect(ix.def).toMatch(/embeddable AND \(NOT hidden\)/);
  });
});

describe("a video from a channel we do not sync", () => {
  it("shows its channel's title once an unstarred channels row exists, with no sync_state", async () => {
    await insertVideos(db, [
      {
        video_id: "curmanual02",
        channel_id: UNSYNCED,
        artist: "Someone",
        song: "Rare Song",
        raw_title: "Someone - Rare Song (Karaoke)",
        source: "manual",
        duration_seconds: 200,
      },
    ]);
    const before = await db.rpc<{ channel_title: string | null }>(searcher, "get_songs", {
      p_video_ids: ["curmanual02"],
    });
    expect(before[0].channel_title).toBeNull();
    // What the admin code does: upsert an unstarred channels row, no sync_state.
    await db.sql(
      "insert into public.channels (channel_id, title, starred) values ($1, 'Rare Channel', false)",
      [UNSYNCED],
    );
    const after = await db.rpc<{ channel_title: string; starred_channel: boolean }>(
      searcher,
      "get_songs",
      { p_video_ids: ["curmanual02"] },
    );
    expect(after[0]).toMatchObject({ channel_title: "Rare Channel", starred_channel: false });
    const stats = await svc<{
      channel_id: string;
      synced: boolean;
      sync_status: string | null;
      videos: number;
    }>("admin_channel_stats");
    expect(stats.find((s) => s.channel_id === UNSYNCED)).toMatchObject({
      synced: false,
      sync_status: null,
      videos: 1,
    });
  });
});

describe("admin functions are service_role only", () => {
  const calls: [string, Record<string, unknown>][] = [
    ["admin_search_catalogue", { p_query: "queen" }],
    ["admin_channel_stats", {}],
    ["admin_duplicate_songs", { p_limit: 5 }],
    ["admin_update_video", { p_video_id: "curbohem001", p_changes: '{"note": "x"}' }],
  ];
  it.each(calls)("%s: refused for authenticated (even a room's tv) and anon", async (fn, args) => {
    await expectError(
      db.rpc(room.tv, fn, args),
      new RegExp(`permission denied for function ${fn}`),
    );
    await expectError(db.rpc(null, fn, args, "anon"), /permission denied/);
  });
  it("none of them is executable by PUBLIC", async () => {
    const rows = await db.sql<{ proname: string; pub: boolean }>(
      `select p.proname, has_function_privilege('public', p.oid, 'execute') as pub
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname like 'admin\\_%'`,
    );
    // 0009's four, admin_update_videos and admin_end_room (0010), eight song list
    // functions (0011), three song report functions (0013), admin_sweep_idle_rooms (0015)
    expect(rows).toHaveLength(18);
    expect(rows.filter((r) => r.pub)).toEqual([]);
  });
});

describe("admin_search_catalogue", () => {
  type AdminRow = {
    video_id: string;
    total_count: number | string;
    hidden: boolean;
    embeddable: boolean;
    channel_title: string | null;
    open_reports: number;
  };
  const search = (args: Record<string, unknown>) => svc<AdminRow>("admin_search_catalogue", args);

  it("matches like search_catalogue (typos included) but over every row", async () => {
    await edit("curbohem001", { hidden: true });
    const rows = await search({ p_query: "bohemain rapsody" });
    expect(rows.map((r) => r.video_id)).toEqual(
      expect.arrayContaining(["curbohem001", "curbohem002", "curbohem003"]),
    );
    expect(rows.find((r) => r.video_id === "curbohem001")).toMatchObject({
      hidden: true,
      channel_title: "Starred Karaoke",
    });
    await edit("curbohem001", { hidden: false });
  });

  it("empty query: newest first, with a total count for paging", async () => {
    const page1 = await search({ p_limit: 2 });
    const page2 = await search({ p_limit: 2, p_offset: 2 });
    const [{ n }] = await db.sql<{ n: number }>(
      "select count(*)::int as n from public.catalogue_videos",
    );
    expect(Number(page1[0].total_count)).toBe(n);
    expect(Number(page2[0].total_count)).toBe(n);
    const all = await search({ p_limit: 200 });
    expect([...page1, ...page2].map((r) => r.video_id)).toEqual(
      all.slice(0, 4).map((r) => r.video_id),
    );
    const dates = (
      await db.sql<{ video_id: string; published_at: Date | null }>(
        "select video_id, published_at from public.catalogue_videos order by published_at desc nulls last, video_id",
      )
    ).map((r) => r.video_id);
    expect(all.map((r) => r.video_id)).toEqual(dates.slice(0, all.length));
  });

  it.each([
    ["playable", (r: AdminRow) => r.embeddable],
    ["unplayable", (r: AdminRow) => !r.embeddable],
    ["hidden", (r: AdminRow) => r.hidden],
  ])("state %s", async (state, pred) => {
    await edit("curshort001", { hidden: true });
    const rows = await search({ p_state: state, p_limit: 200 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(pred)).toBe(true);
    await edit("curshort001", { hidden: false });
  });

  it("states locked and short_or_long; channel and language filters", async () => {
    expect((await search({ p_state: "locked", p_limit: 200 })).map((r) => r.video_id)).toContain(
      "curhello001",
    );
    expect(
      (await search({ p_state: "short_or_long", p_limit: 200 })).map((r) => r.video_id),
    ).toEqual(["curshort001"]);
    const plain = await search({ p_channel_id: PLAIN, p_limit: 200 });
    expect(plain.length).toBeGreaterThan(0);
    expect(new Set(plain.map((r) => r.channel_title))).toEqual(new Set(["Plain Karaoke"]));
    expect((await search({ p_language: "th", p_limit: 200 })).map((r) => r.video_id)).toEqual([
      "curthai0001",
    ]);
    await db.sql(
      "update public.catalogue_videos set language = null where video_id = 'curmanual01'",
    );
    expect((await search({ p_language: "none", p_limit: 200 })).map((r) => r.video_id)).toEqual([
      "curmanual01",
    ]);
  });

  it("counts open failure reports", async () => {
    await db.sql(
      "insert into public.video_failure_reports (video_id, room_id, reported_by) values ('curbohem002', $1, $2)",
      [room.roomId, room.tv],
    );
    const [r] = (await search({ p_query: "bohemian", p_limit: 200 })).filter(
      (x) => x.video_id === "curbohem002",
    );
    expect(r.open_reports).toBe(1);
  });

  it("refuses a bad state or language", async () => {
    await expectError(search({ p_state: "deleted" }), "unknown");
    await expectError(search({ p_language: "fr" }), "unknown");
  });
});

describe("admin_channel_stats", () => {
  it("counts videos, playable, usable and hidden per channel, with sync state", async () => {
    await db.sql(
      "insert into public.sync_state (channel_id, status, last_error) values ($1, 'error', 'quota')",
      [PLAIN],
    );
    await edit("curthai0001", { hidden: true });
    const stats = await svc<Record<string, unknown>>("admin_channel_stats");
    const expectFor = async (channel: string) => {
      const [c] = await db.sql<Record<string, number>>(
        `select count(*)::int as videos,
                count(*) filter (where embeddable)::int as playable,
                count(*) filter (where embeddable and not hidden and (duration_seconds is null or duration_seconds between 60 and 900))::int as usable,
                count(*) filter (where hidden)::int as hidden
           from public.catalogue_videos where channel_id = $1`,
        [channel],
      );
      return c;
    };
    expect(stats.find((s) => s.channel_id === PLAIN)).toMatchObject({
      title: "Plain Karaoke",
      starred: false,
      synced: true,
      sync_status: "error",
      last_error: "quota",
      ...(await expectFor(PLAIN)),
    });
    expect(stats.find((s) => s.channel_id === STAR)).toMatchObject({
      starred: true,
      synced: false,
      ...(await expectFor(STAR)),
    });
    await edit("curthai0001", { hidden: false });
  });
});

describe("admin_duplicate_songs", () => {
  it("groups playable, not hidden videos by normalised artist + song, starred first", async () => {
    const groups = await svc<{
      song_key: string;
      copies: number;
      video_ids: string[];
      channel_titles: string[];
      version_tags_list: string[];
    }>("admin_duplicate_songs", { p_limit: 50 });
    const bohemian = groups.find((g) => g.song_key === "queen bohemian rhapsody");
    expect(bohemian).toBeDefined();
    expect(bohemian!.copies).toBe(3);
    expect(bohemian!.video_ids[0]).toBe("curbohem001"); // starred channel first
    expect(bohemian!.channel_titles[0]).toBe("Starred Karaoke");
    expect(bohemian!.version_tags_list).toHaveLength(3);
    // Hidden copies are left out.
    await edit("curbohem003", { hidden: true });
    const again = await svc<{ song_key: string; copies: number }>("admin_duplicate_songs", {
      p_limit: 50,
    });
    expect(again.find((g) => g.song_key === "queen bohemian rhapsody")!.copies).toBe(2);
    await edit("curbohem003", { hidden: false });
  });
});
