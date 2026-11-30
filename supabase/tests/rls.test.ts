// @vitest-environment node
/**
 * Row-level security and privileges: who can read what, and that no client
 * can write any table directly.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  expectError,
  freshDb,
  insertChannel,
  insertVideos,
  joinAs,
  makeRoom,
  newUser,
  type TestDb,
  videoId,
} from "./harness";

let db: TestDb;
let A: Awaited<ReturnType<typeof setup>>;
let B: Awaited<ReturnType<typeof setup>>;
const v1 = videoId("r");
const v2 = videoId("r");
const hidden = videoId("h");

async function setup(name: string) {
  const room = await makeRoom(db, { open: true });
  const guest = await joinAs(db, room.code, name);
  const [item] = await db.rpc<{ id: string }>(guest.user, "add_to_queue", {
    p_room_id: room.roomId,
    p_video_id: v1,
  });
  return { ...room, guest, itemId: item.id };
}

beforeAll(async () => {
  db = await freshDb();
  await insertChannel(db, "UCrlsTestChannel000000", "RLS Channel", true);
  await insertVideos(db, [
    { video_id: v1, channel_id: "UCrlsTestChannel000000", raw_title: "One", song: "One" },
    { video_id: v2, raw_title: "Two", song: "Two" },
    { video_id: hidden, raw_title: "Hidden", song: "Hidden", embeddable: false },
  ]);
  A = await setup("Ann");
  B = await setup("Bob");
  // Something in every service-only table.
  await db.sql("insert into public.search_fallbacks (query_norm) values ('x')");
  await db.sql("insert into public.api_usage (day, kind, count) values (current_date, 'units', 5)");
  await db.sql(
    "insert into public.video_failure_reports (video_id, room_id, reported_by) values ($1, $2, $3)",
    [v2, A.roomId, A.tv],
  );
}, 30_000);
afterAll(async () => {
  await db?.close();
});

describe("room data is limited to rooms the caller has joined", () => {
  it.each([
    ["rooms", "id"],
    ["participants", "room_id"],
    ["queue_items", "room_id"],
  ])("%s: a member of A sees A only", async (table, col) => {
    const rows = await db.select<{ r: string }>(
      A.guest.user,
      `select ${col} as r from public.${table}`,
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((x) => x.r))).toEqual(new Set([A.roomId]));
  });

  it("a member of A cannot read B's queue or participants even by id", async () => {
    expect(
      await db.select(A.guest.user, "select * from public.queue_items where id = $1", [B.itemId]),
    ).toEqual([]);
    expect(
      await db.select(A.guest.user, "select * from public.participants where room_id = $1", [
        B.roomId,
      ]),
    ).toEqual([]);
    expect(
      await db.select(A.guest.user, "select * from public.rooms where id = $1", [B.roomId]),
    ).toEqual([]);
  });

  it("a device in no room sees nothing; after joining it sees that room", async () => {
    const user = newUser();
    for (const t of ["rooms", "participants", "queue_items"]) {
      expect(await db.select(user, `select 1 from public.${t}`)).toEqual([]);
    }
    await joinAs(db, B.code, "Cat", user);
    const rows = await db.select<{ room_id: string }>(
      user,
      "select room_id from public.participants",
    );
    expect(new Set(rows.map((r) => r.room_id))).toEqual(new Set([B.roomId]));
  });

  it("the tv sees its own room's participants", async () => {
    const rows = await db.select<{ role: string }>(
      A.tv,
      "select role from public.participants order by role",
    );
    expect(rows.map((r) => r.role)).toEqual(["guest", "tv"]);
  });

  it("anon (no session) cannot read room tables at all", async () => {
    for (const t of ["rooms", "participants", "queue_items"]) {
      await expectError(
        db.select(null, `select 1 from public.${t}`, [], "anon"),
        /permission denied/,
      );
    }
  });
});

describe("catalogue", () => {
  it("is not readable directly by any client role (search_catalogue and room_snapshot only)", async () => {
    for (const t of ["channels", "catalogue_videos", "songs"]) {
      await expectError(db.select(A.guest.user, `select 1 from public.${t}`), /permission denied/);
      await expectError(
        db.select(null, `select 1 from public.${t}`, [], "anon"),
        /permission denied/,
      );
    }
  });

  it("service_role reads songs: title and starred flag joined, non-embeddable hidden", async () => {
    const [s] = await db.select<{ channel_title: string; starred_channel: boolean }>(
      null,
      "select channel_title, starred_channel from public.songs where video_id = $1",
      [v1],
      "service_role",
    );
    expect(s).toEqual({ channel_title: "RLS Channel", starred_channel: true });
    expect(
      await db.select(
        null,
        "select 1 from public.songs where video_id = $1",
        [hidden],
        "service_role",
      ),
    ).toEqual([]);
  });

  it("songs is a security_invoker view", async () => {
    const [r] = await db.sql<{ opts: string[] }>(
      "select reloptions as opts from pg_class where oid = 'public.songs'::regclass",
    );
    expect(r.opts).toContain("security_invoker=true");
  });

  it("channel_starred follows channels.starred", async () => {
    const read = async () =>
      (
        await db.sql<{ channel_starred: boolean }>(
          "select channel_starred from public.catalogue_videos where video_id = $1",
          [v1],
        )
      )[0].channel_starred;
    expect(await read()).toBe(true);
    await db.sql(
      "update public.channels set starred = false where channel_id = 'UCrlsTestChannel000000'",
    );
    expect(await read()).toBe(false);
    await db.sql(
      "update public.channels set starred = true where channel_id = 'UCrlsTestChannel000000'",
    );
    expect(await read()).toBe(true);
    // A video moved to an unknown channel is not starred.
    await db.sql("update public.catalogue_videos set channel_id = 'UCnobody' where video_id = $1", [
      v1,
    ]);
    expect(await read()).toBe(false);
    await db.sql(
      "update public.catalogue_videos set channel_id = 'UCrlsTestChannel000000' where video_id = $1",
      [v1],
    );
    expect(await read()).toBe(true);
  });
});

describe("service-only tables", () => {
  const SERVICE_ONLY = [
    "households",
    "channels",
    "catalogue_videos",
    "api_user_usage",
    "room_secrets",
    "sync_state",
    "search_fallbacks",
    "api_usage",
    "video_failure_reports",
    "room_code_misses",
  ];

  it.each(SERVICE_ONLY)("%s is not readable by authenticated or anon", async (table) => {
    await expectError(
      db.select(A.tv, `select * from public.${table}`),
      new RegExp(`permission denied for table ${table}`),
    );
    await expectError(
      db.select(null, `select * from public.${table}`, [], "anon"),
      /permission denied/,
    );
  });

  it("nobody can read room_secrets, not even the tv that owns the room", async () => {
    await expectError(
      db.select(A.tv, "select host_key from public.room_secrets where room_id = $1", [A.roomId]),
      /permission denied for table room_secrets/,
    );
  });

  it("service_role reads and writes them (the worker and server routes)", async () => {
    for (const t of SERVICE_ONLY) {
      await db.select(null, `select * from public.${t} limit 1`, [], "service_role");
    }
    await db.as(
      null,
      (tx) => tx.query("update public.sync_state set last_error = null"),
      "service_role",
    );
  });
});

describe("no direct writes by clients", () => {
  const writes: [string, string][] = [
    [
      "rooms insert",
      "insert into public.rooms (code, theme_id, created_by) values ('ZZZZ', 'x', gen_random_uuid())",
    ],
    ["rooms update", "update public.rooms set locked = true"],
    ["rooms delete", "delete from public.rooms"],
    ["participants update", "update public.participants set role = 'host'"],
    [
      "participants insert",
      "insert into public.participants (room_id, user_id, display_name, avatar, colour) select id, gen_random_uuid(), 'x', 'x', '#fff' from public.rooms limit 1",
    ],
    ["queue_items update", "update public.queue_items set position = 0"],
    ["queue_items delete", "delete from public.queue_items"],
    ["catalogue_videos update", "update public.catalogue_videos set embeddable = false"],
    [
      "catalogue_videos insert",
      "insert into public.catalogue_videos (video_id, raw_title, song) values ('zzzzzzzzzzz', 'x', 'x')",
    ],
    ["channels update", "update public.channels set starred = true"],
    ["room_secrets update", "update public.room_secrets set host_key = repeat('a', 64)"],
    [
      "video_failure_reports insert",
      "insert into public.video_failure_reports (video_id, reported_by) values ('zzzzzzzzzzz', gen_random_uuid())",
    ],
    [
      "api_usage insert",
      "insert into public.api_usage (day, kind, count) values (current_date, 'search', 1)",
    ],
    [
      "songs view insert",
      "insert into public.songs (video_id, song, raw_title) values ('zzzzzzzzzzz', 'x', 'x')",
    ],
    [
      "api_user_usage insert",
      "insert into public.api_user_usage (day, user_id, kind, count) values (current_date, gen_random_uuid(), 'search', 0)",
    ],
    ...[
      "rooms",
      "participants",
      "queue_items",
      "room_secrets",
      "catalogue_videos",
      "channels",
      "room_code_misses",
      "api_usage",
      "api_user_usage",
      "video_failure_reports",
    ].map((t): [string, string] => [`${t} truncate`, `truncate public.${t} cascade`]),
    ["sequence nextval", "select nextval('public.room_code_misses_id_seq')"],
    ["sequence setval", "select setval('public.room_code_misses_id_seq', 1)"],
  ];

  // A join view is not insertable at all, so Postgres refuses that one
  // before it reaches the privilege check.
  const refused = /permission denied|cannot insert into view "songs"/;

  it("covers every sequence in public", async () => {
    const seqs = await db.sql<{ name: string }>(
      "select sequencename as name from pg_sequences where schemaname = 'public'",
    );
    expect(seqs.map((x) => x.name).sort()).toEqual([
      "rating_events_id_seq",
      "room_code_misses_id_seq",
    ]);
    for (const { name } of seqs) {
      const [p] = await db.sql<{ auth: boolean; anon: boolean }>(
        `select has_sequence_privilege('authenticated', $1, 'usage,select,update') as auth,
                has_sequence_privilege('anon', $1, 'usage,select,update') as anon`,
        [`public.${name}`],
      );
      expect(p).toEqual({ auth: false, anon: false });
    }
  });

  it.each(writes)("%s is refused for a room member", async (_label, sql) => {
    await expectError(db.select(A.tv, sql), refused);
  });

  it.each(writes)("%s is refused for anon", async (_label, sql) => {
    await expectError(db.select(null, sql, [], "anon"), refused);
  });

  it("nothing changed", async () => {
    const [r] = await db.sql<{ locked: boolean }>("select locked from public.rooms where id = $1", [
      A.roomId,
    ]);
    expect(r.locked).toBe(false);
    const [v] = await db.sql<{ embeddable: boolean }>(
      "select embeddable from public.catalogue_videos where video_id = $1",
      [v1],
    );
    expect(v.embeddable).toBe(true);
  });
});
