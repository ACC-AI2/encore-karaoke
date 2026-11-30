// @vitest-environment node
/**
 * Migration 0011: curated song lists (client reads and admin functions),
 * remove_participant and everything that must then refuse the removed
 * device, and add_to_queue for a named singer.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claimHost,
  claimTv,
  expectError,
  freshDb,
  hostAs,
  HOUSEHOLD_ID,
  insertVideos,
  joinAs,
  joinRoom,
  makeRoom,
  newUser,
  PROFILE,
  type Args,
  type TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];
let hiddenVid: string;
let deadVid: string;
let shortVid: string;
let pastedVid: string;

const svc = <R = Record<string, unknown>>(fn: string, args: Args = {}) =>
  db.rpc<R>(null, fn, args, "service_role");
const svcValue = async <T>(fn: string, args: Args = {}) =>
  (await db.rpcValue<T>(null, fn, args, "service_role")) as T;

async function newList(
  title: string,
  opts: { theme?: string | null; published?: boolean; videos?: string[] } = {},
) {
  const id = await svcValue<string>("admin_upsert_song_list", {
    p_id: null,
    p_title: title,
    p_description: null,
    p_theme_id: opts.theme ?? null,
    p_published: opts.published ?? true,
  });
  if (opts.videos?.length) {
    await svc("admin_add_to_song_list", { p_id: id, p_video_ids: opts.videos });
  }
  return id;
}

type ListRow = {
  id: string;
  title: string;
  description: string | null;
  theme_id: string | null;
  song_count: number;
};

const lists = (user: string, roomId: string | null) =>
  db.rpc<ListRow>(user, "get_song_lists", { p_room_id: roomId });
const listSongs = (user: string, listId: string) =>
  db.rpc<{ video_id: string }>(user, "get_song_list", { p_list_id: listId });

beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 12; i++) vids.push(videoId("l"));
  hiddenVid = videoId("h");
  deadVid = videoId("d");
  shortVid = videoId("s");
  pastedVid = videoId("p");
  await insertVideos(db, [
    ...vids.map((v, i) => ({ video_id: v, raw_title: `List ${i} (Karaoke)`, song: `List ${i}` })),
    { video_id: hiddenVid, raw_title: "Hidden (Karaoke)", song: "Hidden" },
    { video_id: deadVid, raw_title: "Dead (Karaoke)", song: "Dead", embeddable: false },
    { video_id: shortVid, raw_title: "Short (Karaoke)", song: "Short", duration_seconds: 30 },
    { video_id: pastedVid, raw_title: "Pasted", song: "Pasted", source: "link" },
  ]);
  await svc("admin_update_video", {
    p_video_id: hiddenVid,
    p_changes: JSON.stringify({ hidden: true }),
  });
}, 30_000);
afterAll(async () => {
  await db?.close();
});

/** A room with tv, host and two guests. */
async function party(opts: { theme?: string; open?: boolean } = {}) {
  const room = await makeRoom(db, { theme: opts.theme ?? "christmas", open: opts.open });
  const host = await hostAs(db, room.code, room.hostKey);
  const ann = await joinAs(db, room.code, "Ann");
  const bob = await joinAs(db, room.code, "Bob");
  return { ...room, host, ann, bob };
}

const participantOf = async (roomId: string, user: string) =>
  (
    await db.sql<{ id: string; role: string; removed_at: string | null }>(
      "select id, role, removed_at from public.participants where room_id = $1 and user_id = $2",
      [roomId, user],
    )
  )[0];

// ===========================================================================
describe("permissions on the new functions", () => {
  it("client RPCs: anon cannot execute them; service_role and outsiders are not_joined", async () => {
    const p = await party();
    const list = await newList("Perms", { videos: [vids[0]] });
    const calls: [string, Args][] = [
      ["get_song_lists", { p_room_id: p.roomId }],
      ["get_song_list", { p_list_id: list }],
      ["remove_participant", { p_room_id: p.roomId, p_participant_id: p.ann.participantId }],
      ["add_to_queue", { p_room_id: p.roomId, p_video_id: vids[0], p_singer_name: "Gran" }],
    ];
    for (const [fn, args] of calls) {
      await expectError(db.rpc(null, fn, args, "anon"), /permission denied/);
      // Like every client RPC (0005), service_role may call them, but has no
      // device identity, so it is refused as a non-member.
      await expectError(db.rpc(null, fn, args, "service_role"), "not_joined");
    }
    const outsider = newUser();
    await expectError(lists(outsider, p.roomId), "not_joined");
    await expectError(listSongs(outsider, list), "not_joined");
    await expectError(
      db.rpc(outsider, "remove_participant", {
        p_room_id: p.roomId,
        p_participant_id: p.ann.participantId,
      }),
      "not_joined",
    );
    await expectError(
      db.rpc(outsider, "add_to_queue", { p_room_id: p.roomId, p_video_id: vids[0] }),
      "not_joined",
    );
    // No session at all, as authenticated.
    await expectError(lists(null as unknown as string, p.roomId), "not_joined");
  });

  it("client RPCs: guest, host and tv", async () => {
    const p = await party();
    await newList("Roles", { videos: [vids[1]] });
    for (const user of [p.tv, p.host, p.ann.user]) {
      expect((await lists(user, p.roomId)).length).toBeGreaterThan(0);
    }
    await expectError(
      db.rpc(p.ann.user, "remove_participant", {
        p_room_id: p.roomId,
        p_participant_id: p.bob.participantId,
      }),
      "not_allowed",
    );
    await expectError(
      db.rpc(p.ann.user, "add_to_queue", {
        p_room_id: p.roomId,
        p_video_id: vids[1],
        p_singer_name: "Gran",
      }),
      "not_allowed",
    );
    for (const user of [p.tv, p.host]) {
      await db.rpc(user, "add_to_queue", {
        p_room_id: p.roomId,
        p_video_id: vids[1],
        p_singer_name: `For ${user.slice(0, 4)}`,
      });
    }
  });

  it("admin functions: service_role only", async () => {
    const p = await party();
    const list = await newList("Admin perms");
    const calls: [string, Args][] = [
      ["admin_list_song_lists", {}],
      [
        "admin_upsert_song_list",
        { p_id: null, p_title: "x", p_description: null, p_theme_id: null, p_published: true },
      ],
      ["admin_reorder_song_lists", { p_ids: [list] }],
      ["admin_get_song_list", { p_id: list }],
      ["admin_add_to_song_list", { p_id: list, p_video_ids: [vids[0]] }],
      ["admin_remove_from_song_list", { p_id: list, p_video_ids: [vids[0]] }],
      ["admin_reorder_song_list", { p_id: list, p_video_ids: [vids[0]] }],
      ["admin_delete_song_list", { p_id: list }], // last: the others need the list
    ];
    for (const [fn, args] of calls) {
      await expectError(db.rpc(null, fn, args, "anon"), /permission denied/);
      for (const user of [p.tv, p.host, p.ann.user, newUser()]) {
        await expectError(db.rpc(user, fn, args), /permission denied/);
      }
    }
    for (const [fn, args] of calls) await svc(fn, args);
  });

  it("clients cannot read the list tables directly", async () => {
    const p = await party();
    await newList("Direct", { videos: [vids[2]] });
    for (const table of ["song_lists", "song_list_items"]) {
      await expectError(
        db.select(p.host, `select * from public.${table}`),
        /permission denied for table/,
      );
      await expectError(
        db.select(null, `select * from public.${table}`, [], "anon"),
        /permission denied for table/,
      );
    }
  });
});

// ===========================================================================
describe("song lists for clients", () => {
  it("only published lists with playable songs; counts are playable songs only", async () => {
    const p = await party({ theme: "classic" });
    const mixed = await newList("Mixed", {
      videos: [vids[3], hiddenVid, deadVid, shortVid, pastedVid],
    });
    const draft = await newList("Draft", { published: false, videos: [vids[3]] });
    const dud = await newList("Only dead ones", { videos: [hiddenVid, deadVid] });
    const empty = await newList("Empty");
    const got = await lists(p.ann.user, p.roomId);
    const ids = got.map((l) => l.id);
    expect(ids).toContain(mixed);
    expect(ids).not.toContain(draft);
    expect(ids).not.toContain(dud);
    expect(ids).not.toContain(empty);
    // Short and pasted songs count: a curator put them there.
    expect(got.find((l) => l.id === mixed)?.song_count).toBe(3);
    expect(await listSongs(p.ann.user, draft)).toEqual([]);
    expect((await listSongs(p.ann.user, mixed)).map((s) => s.video_id)).toEqual([
      vids[3],
      shortVid,
      pastedVid,
    ]);
  });

  it("the room's theme first, then the curator's order", async () => {
    const p = await party({ theme: "new-year" });
    const a = await newList("Order A", { videos: [vids[4]] });
    const ny = await newList("Order NY", { theme: "new-year", videos: [vids[4]] });
    const b = await newList("Order B", { theme: "christmas", videos: [vids[4]] });
    const order = (await lists(p.tv, p.roomId))
      .map((l) => l.id)
      .filter((id) => [a, ny, b].includes(id));
    expect(order).toEqual([ny, a, b]);
    await svc("admin_reorder_song_lists", { p_ids: [b, a] });
    const again = (await lists(p.tv, p.roomId))
      .map((l) => l.id)
      .filter((id) => [a, ny, b].includes(id));
    expect(again).toEqual([ny, b, a]);
  });

  it("get_song_list rows have exactly get_songs' shape, in the curator's order", async () => {
    const p = await party();
    const list = await newList("Shape", { videos: [vids[6], vids[5]] });
    const fromList = await db.rpc<Record<string, unknown>>(p.host, "get_song_list", {
      p_list_id: list,
    });
    const fromSongs = await db.rpc<Record<string, unknown>>(p.host, "get_songs", {
      p_video_ids: [vids[6], vids[5]],
    });
    expect(fromList).toEqual(fromSongs);
  });

  it("p_room_id null means the caller's live room; wrong, ended and idle rooms are not_joined", async () => {
    const p = await party({ theme: "christmas" });
    const xmas = await newList("Null room", { theme: "christmas", videos: [vids[7]] });
    const viaRoom = await lists(p.ann.user, p.roomId);
    expect(viaRoom.map((l) => l.id)).toContain(xmas);
    expect(viaRoom[0].theme_id).toBe("christmas");
    expect(await lists(p.ann.user, null)).toEqual(viaRoom);
    const other = await makeRoom(db);
    await expectError(lists(p.ann.user, other.roomId), "not_joined");
    await expectError(lists(p.ann.user, crypto.randomUUID()), "not_joined");
    await db.rpc(p.tv, "end_room", { p_room_id: p.roomId });
    await expectError(lists(p.ann.user, p.roomId), "not_joined");
    await expectError(lists(p.ann.user, null), "not_joined");
    await expectError(listSongs(p.ann.user, xmas), "not_joined");
  });

  it("a different household's lists are invisible", async () => {
    const p = await party();
    const [other] = await db.sql<{ id: string }>(
      "insert into public.households (name) values ('Elsewhere') returning id",
    );
    const [list] = await db.sql<{ id: string }>(
      `insert into public.song_lists (household_id, title, published, position)
       values ($1, 'Theirs', true, 1) returning id`,
      [other.id],
    );
    await db.sql(
      "insert into public.song_list_items (list_id, video_id, position) values ($1, $2, 1)",
      [list.id, vids[8]],
    );
    expect((await lists(p.ann.user, p.roomId)).map((l) => l.id)).not.toContain(list.id);
    expect(await listSongs(p.ann.user, list.id)).toEqual([]);
    expect(other.id).not.toBe(HOUSEHOLD_ID);
  });
});

// ===========================================================================
describe("admin song list functions", () => {
  type AdminRow = {
    id: string;
    title: string;
    description: string | null;
    theme_id: string | null;
    published: boolean;
    position: number;
    song_count: number;
    playable_count: number;
    updated_at: string;
  };
  const adminRow = async (id: string) =>
    (await svc<AdminRow>("admin_list_song_lists")).find((r) => r.id === id)!;
  const upsert = (args: Partial<Record<string, unknown>>) =>
    svcValue<string>("admin_upsert_song_list", {
      p_id: null,
      p_title: "T",
      p_description: null,
      p_theme_id: null,
      p_published: null,
      ...args,
    });

  it("creates appended last, cleans input, updates in place", async () => {
    const before = await svc<AdminRow>("admin_list_song_lists");
    const id = await upsert({
      p_title: "  Big   Hits  ",
      p_description: "   ",
      p_theme_id: "",
    });
    const row = await adminRow(id);
    expect(row).toMatchObject({
      title: "Big Hits",
      description: null,
      theme_id: null,
      published: false,
      song_count: 0,
      playable_count: 0,
    });
    expect(row.position).toBe(Math.max(0, ...before.map((r) => r.position)) + 1);

    await upsert({ p_id: id, p_title: "Big Hits", p_published: true });
    await upsert({
      p_id: id,
      p_title: "Bigger Hits",
      p_description: "Loud",
      p_theme_id: "christmas",
      p_published: null, // unchanged
    });
    expect(await adminRow(id)).toMatchObject({
      title: "Bigger Hits",
      description: "Loud",
      theme_id: "christmas",
      published: true,
      position: row.position,
    });
  });

  it("refuses bad input with invalid_edit, unknown ids with list_not_found", async () => {
    await expectError(upsert({ p_title: "   " }), "invalid_edit");
    await expectError(upsert({ p_title: "x".repeat(81) }), "invalid_edit");
    await upsert({ p_title: "x".repeat(80) });
    await expectError(upsert({ p_title: "a\u0007b" }), "invalid_edit");
    await expectError(upsert({ p_description: "x".repeat(301) }), "invalid_edit");
    await upsert({ p_description: "line one\nline two" });
    await expectError(upsert({ p_theme_id: "Not A Theme" }), "invalid_edit");
    const nope = crypto.randomUUID();
    await expectError(upsert({ p_id: nope }), "list_not_found");
    await expectError(svc("admin_get_song_list", { p_id: nope }), "list_not_found");
    await expectError(
      svc("admin_add_to_song_list", { p_id: nope, p_video_ids: [vids[0]] }),
      "list_not_found",
    );
    await expectError(
      svc("admin_remove_from_song_list", { p_id: nope, p_video_ids: [vids[0]] }),
      "list_not_found",
    );
    await expectError(
      svc("admin_reorder_song_list", { p_id: nope, p_video_ids: [] }),
      "list_not_found",
    );
    await svc("admin_delete_song_list", { p_id: nope }); // no-op
  });

  it("add appends, skipping repeats, unknown ids and songs already there", async () => {
    const id = await newList("Adds");
    expect(
      await svcValue("admin_add_to_song_list", {
        p_id: id,
        p_video_ids: [vids[2], "nosuchvideo", vids[1], vids[2], hiddenVid],
      }),
    ).toBe(3);
    expect(
      await svcValue("admin_add_to_song_list", { p_id: id, p_video_ids: [vids[1], vids[0]] }),
    ).toBe(1);
    const got = await svcValue<{
      list: AdminRow;
      items: { video_id: string; position: number; playable: boolean; song: string }[];
    }>("admin_get_song_list", { p_id: id });
    expect(got.items.map((i) => i.video_id)).toEqual([vids[2], vids[1], hiddenVid, vids[0]]);
    expect(got.items.map((i) => i.position)).toEqual([1, 2, 3, 4]);
    expect(got.items.find((i) => i.video_id === hiddenVid)?.playable).toBe(false);
    expect(Object.keys(got.items[0]).sort()).toEqual(
      [
        "artist",
        "channel_title",
        "duration_seconds",
        "playable",
        "position",
        "raw_title",
        "song",
        "thumbnail_url",
        "video_id",
      ].sort(),
    );
    expect(got.list).toMatchObject({ id, title: "Adds", song_count: 4, playable_count: 3 });
    expect(Object.keys(got.list).sort()).toEqual(
      [
        "description",
        "id",
        "playable_count",
        "position",
        "published",
        "song_count",
        "theme_id",
        "title",
        "updated_at",
      ].sort(),
    );
  });

  it("caps a list at 500 songs: a call that would go over adds nothing", async () => {
    const many = Array.from({ length: 501 }, (_, i) => `cap${String(i).padStart(8, "0")}`);
    await insertVideos(
      db,
      many.map((v) => ({ video_id: v, raw_title: v, song: v })),
    );
    const id = await newList("Big");
    expect(
      await svcValue("admin_add_to_song_list", { p_id: id, p_video_ids: many.slice(0, 499) }),
    ).toBe(499);
    await expectError(
      svc("admin_add_to_song_list", { p_id: id, p_video_ids: many.slice(499) }),
      "invalid_edit",
    );
    expect((await adminRow(id)).song_count).toBe(499);
    expect(await svcValue("admin_add_to_song_list", { p_id: id, p_video_ids: [many[499]] })).toBe(
      1,
    );
    await expectError(
      svc("admin_add_to_song_list", { p_id: id, p_video_ids: Array(1001).fill(vids[0]) }),
      "invalid_edit",
    );
  });

  it("remove and reorder", async () => {
    const id = await newList("Moves", { videos: [vids[0], vids[1], vids[2], vids[3], vids[4]] });
    expect(
      await svcValue("admin_remove_from_song_list", {
        p_id: id,
        p_video_ids: [vids[1], "nosuchvideo"],
      }),
    ).toBe(1);
    // Partial order: listed first; the rest keep their relative order after.
    await svc("admin_reorder_song_list", {
      p_id: id,
      p_video_ids: [vids[4], "nosuchvideo", vids[2], vids[4]],
    });
    const got = await svcValue<{ items: { video_id: string; position: number }[] }>(
      "admin_get_song_list",
      { p_id: id },
    );
    expect(got.items.map((i) => i.video_id)).toEqual([vids[4], vids[2], vids[0], vids[3]]);
    expect(got.items.map((i) => i.position)).toEqual([1, 2, 3, 4]);
  });

  it("delete cascades to items; deleting a catalogue video drops it from lists", async () => {
    const gone = videoId("g");
    await insertVideos(db, [{ video_id: gone, raw_title: "Gone", song: "Gone" }]);
    const id = await newList("Cascade", { videos: [vids[0], gone] });
    await db.sql("delete from public.catalogue_videos where video_id = $1", [gone]);
    expect((await adminRow(id)).song_count).toBe(1);
    await svc("admin_delete_song_list", { p_id: id });
    expect(await db.sql("select 1 from public.song_list_items where list_id = $1", [id])).toEqual(
      [],
    );
    expect(await adminRow(id)).toBeUndefined();
  });
});

// ===========================================================================
describe("add_to_queue for a named singer", () => {
  type Item = { id: string; singer_name: string; participant_id: string; status: string };
  const add = async (user: string, roomId: string, video: string, singer?: string | null) =>
    (
      await db.rpc<Item>(user, "add_to_queue", {
        p_room_id: roomId,
        p_video_id: video,
        ...(singer === undefined ? {} : { p_singer_name: singer }),
      })
    )[0];

  it("is one function, and the old two-argument call still works (named and positional)", async () => {
    const rows = await db.sql<{ args: string }>(
      `select pg_get_function_identity_arguments(p.oid) as args
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'add_to_queue'`,
    );
    expect(rows).toEqual([
      {
        args: "p_room_id uuid, p_video_id text, p_singer_name text, p_singer_participant_id uuid, p_special text",
      },
    ]);
    const p = await party();
    expect((await add(p.ann.user, p.roomId, vids[0])).singer_name).toBe("Ann");
    const [item] = await db.as(
      p.bob.user,
      async (tx) =>
        (await tx.query<Item>("select * from public.add_to_queue($1, $2)", [p.roomId, vids[0]]))
          .rows,
    );
    expect(item.singer_name).toBe("Bob");
    expect((await add(p.host, p.roomId, vids[1], null)).singer_name).toBe("Sam");
  });

  it("host and tv set the singer; the item stays theirs; names are validated", async () => {
    const p = await party();
    const hostPid = (await participantOf(p.roomId, p.host)).id;
    const item = await add(p.host, p.roomId, vids[0], "  Grandma   Joy ");
    expect(item).toMatchObject({ singer_name: "Grandma Joy", participant_id: hostPid });
    expect((await add(p.tv, p.roomId, vids[0], "Uncle Bob")).singer_name).toBe("Uncle Bob");
    await expectError(add(p.host, p.roomId, vids[1], "   "), "invalid_name");
    await expectError(add(p.host, p.roomId, vids[1], ""), "invalid_name");
    await expectError(add(p.host, p.roomId, vids[1], "x".repeat(31)), "invalid_name");
    await expectError(add(p.host, p.roomId, vids[1], "a\u0007b"), "invalid_name");
    expect((await add(p.host, p.roomId, vids[1], "x".repeat(30))).singer_name).toHaveLength(30);
  });

  it("guests may not, even with their own name, even in an unlocked room", async () => {
    const p = await party();
    await expectError(add(p.ann.user, p.roomId, vids[0], "Ann"), "not_allowed");
    await expectError(add(p.ann.user, p.roomId, vids[0], "Gran"), "not_allowed");
  });

  it("already_queued is per (adder, video, singer), case-insensitive", async () => {
    const p = await party();
    await add(p.host, p.roomId, vids[2], "Grandma");
    await add(p.host, p.roomId, vids[2], "Grandpa");
    await add(p.host, p.roomId, vids[2]); // as Sam
    await expectError(add(p.host, p.roomId, vids[2], "GRANDMA"), "already_queued");
    await expectError(add(p.host, p.roomId, vids[2], "Sam"), "already_queued");
    await add(p.ann.user, p.roomId, vids[2]);
    await expectError(add(p.ann.user, p.roomId, vids[2]), "already_queued");
  });

  it("a locked room still takes the host's adds for others", async () => {
    const p = await party();
    await db.rpc(p.tv, "set_locked", { p_room_id: p.roomId, p_locked: true });
    expect((await add(p.host, p.roomId, vids[3], "Gran")).status).toBe("queued");
    await expectError(add(p.ann.user, p.roomId, vids[3]), "room_locked");
  });
});

// ===========================================================================
describe("removing a guest", () => {
  const remove = (user: string, roomId: string, participantId: string) =>
    db.rpc(user, "remove_participant", { p_room_id: roomId, p_participant_id: participantId });
  const snapshot = async (user: string, roomId: string) =>
    (await db.rpcValue<{
      participants: { id: string }[];
      queue: { id: string; participantId: string; status: string }[];
      history: { id: string }[];
    }>(user, "room_snapshot", { p_room_id: roomId }))!;

  it("end to end: songs, snapshot, RLS, every way back in", async () => {
    const p = await party({ open: true });
    for (const v of [vids[0], vids[1], vids[2]]) {
      await db.rpc(p.ann.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: v });
    }
    await db.rpc(p.bob.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: vids[3] });
    // Ann's first song plays.
    await db.rpc(p.tv, "advance_queue", {
      p_room_id: p.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });

    await remove(p.host, p.roomId, p.ann.participantId);

    const statuses = await db.sql<{ video_id: string; status: string }>(
      `select video_id, status from public.queue_items
        where room_id = $1 and participant_id = $2 order by position`,
      [p.roomId, p.ann.participantId],
    );
    expect(statuses).toEqual([
      { video_id: vids[0], status: "playing" }, // left alone
      { video_id: vids[1], status: "removed" },
      { video_id: vids[2], status: "removed" },
    ]);
    expect((await participantOf(p.roomId, p.ann.user)).removed_at).not.toBeNull();

    // Everyone else: Ann is gone from the snapshot; her playing song stays.
    const s = await snapshot(p.bob.user, p.roomId);
    expect(s.participants.map((x) => x.id)).not.toContain(p.ann.participantId);
    expect(s.queue.map((i) => [i.participantId, i.status])).toEqual([
      [p.ann.participantId, "playing"],
      [p.bob.participantId, "queued"],
    ]);

    // Ann: refused everywhere.
    await expectError(snapshot(p.ann.user, p.roomId), "removed");
    await expectError(
      db.rpc(p.ann.user, "get_membership", { p_code: p.code.toLowerCase() }),
      "removed",
    );
    await expectError(
      db.rpc(p.ann.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: vids[5] }),
      "removed",
    );
    await expectError(
      db.rpc(p.ann.user, "remove_queue_item", { p_item_id: s.queue[1].id }),
      "removed",
    );
    await expectError(lists(p.ann.user, p.roomId), "removed");
    await expectError(lists(p.ann.user, null), "not_joined");
    await expectError(db.rpc(p.ann.user, "search_catalogue", { p_query: "list" }), "not_joined");
    await expectError(db.rpc(p.ann.user, "get_songs", { p_video_ids: [vids[0]] }), "not_joined");
    const join = { p_code: p.code, p_display_name: "Ann again", ...PROFILE };
    expect(await joinRoom(db, p.ann.user, join)).toEqual({ ok: false, error: "removed" });
    expect(await claimHost(db, p.ann.user, { ...join, p_host_key: p.hostKey })).toEqual({
      ok: false,
      error: "removed",
    });
    expect(await claimTv(db, p.ann.user, { p_code: p.code, p_host_key: p.hostKey })).toEqual({
      ok: false,
      error: "removed",
    });
    // Refusals for removal are not code misses.
    expect(
      await db.sql("select 1 from public.room_code_misses where user_id = $1", [p.ann.user]),
    ).toEqual([]);

    // RLS: Ann reads only her own participant row (that is how her Realtime
    // subscription hears the removal); nothing else about the room.
    expect(await db.select(p.ann.user, "select id from public.rooms")).toEqual([]);
    expect(await db.select(p.ann.user, "select id from public.queue_items")).toEqual([]);
    const own = await db.select<{ id: string; removed_at: string | null }>(
      p.ann.user,
      "select id, removed_at from public.participants",
    );
    expect(own.map((r) => r.id)).toEqual([p.ann.participantId]);
    expect(own[0].removed_at).not.toBeNull();
    // Others still read every participant row of the room directly.
    expect((await db.select(p.bob.user, "select id from public.participants")).length).toBe(4);

    // Her playing song finishes normally and lands in history.
    const current = s.queue[0].id;
    await db.rpc(p.tv, "advance_queue", {
      p_room_id: p.roomId,
      p_expected_item_id: current,
      p_outcome: "done",
    });
    expect((await snapshot(p.tv, p.roomId)).history.map((h) => h.id)).toEqual([current]);
  });

  it("only hosts and the tv remove, never the tv; repeats and unknown ids are no-ops", async () => {
    const p = await party();
    const hostPid = (await participantOf(p.roomId, p.host)).id;
    const tvPid = (await participantOf(p.roomId, p.tv)).id;
    await expectError(remove(p.ann.user, p.roomId, p.bob.participantId), "not_allowed");
    await expectError(remove(p.host, p.roomId, tvPid), "not_allowed");
    // (The tv removing a host is allowed from migration 15: party-rules.test.ts.)
    await expectError(remove(p.host, p.roomId, hostPid), "not_allowed");
    await remove(p.tv, p.roomId, p.bob.participantId);
    await remove(p.host, p.roomId, p.bob.participantId); // second host tap
    await remove(p.host, p.roomId, crypto.randomUUID());
    // A participant of another room: not found here, no-op.
    const other = await party();
    await remove(p.host, p.roomId, other.ann.participantId);
    expect((await participantOf(other.roomId, other.ann.user)).removed_at).toBeNull();
    // A removed host cannot act either (hosts are never removed, but the TV
    // re-pair makes the old tv a guest, who can then be removed).
    const newTv = newUser();
    await claimTv(db, newTv, { p_code: p.code, p_host_key: p.hostKey });
    await remove(newTv, p.roomId, tvPid);
    await expectError(
      db.rpc(p.tv, "set_locked", { p_room_id: p.roomId, p_locked: true }),
      "removed",
    );
  });

  it("an ended room still answers removed (recap refused); other rooms are open to the device", async () => {
    const p = await party();
    await remove(p.host, p.roomId, p.ann.participantId);
    await db.rpc(p.tv, "end_room", { p_room_id: p.roomId });
    await expectError(snapshot(p.ann.user, p.roomId), "removed");
    await expectError(db.rpc(p.ann.user, "get_membership", { p_code: p.code }), "removed");
    const other = await makeRoom(db);
    await joinAs(db, other.code, "Ann", p.ann.user);
    expect(await db.rpc(p.ann.user, "get_membership", { p_code: other.code })).toHaveLength(1);
  });

  it("removed people free their place in a full room", async () => {
    const p = await party(); // tv, host, Ann, Bob
    for (let i = 0; i < 46; i++) await joinAs(db, p.code, `P${i}`);
    const late = newUser();
    const join = { p_code: p.code, p_display_name: "Late", ...PROFILE };
    expect((await joinRoom(db, late, join)).error).toBe("room_full");
    await remove(p.host, p.roomId, p.bob.participantId);
    expect((await joinRoom(db, late, join)).ok).toBe(true);
  });

  it("the limit of the protection: a new anonymous identity can join again", async () => {
    // Removal is per device identity (auth.uid()). Clearing the browser's
    // storage mints a new anonymous user, which is a stranger to the room.
    const p = await party();
    await remove(p.host, p.roomId, p.ann.participantId);
    const fresh = await joinAs(db, p.code, "Ann");
    expect(fresh.role).toBe("guest");
  });
});
