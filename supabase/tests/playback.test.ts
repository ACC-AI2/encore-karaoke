// @vitest-environment node
/**
 * The playback loop: advance_queue, skip_song, set_playback, restart_song,
 * plus room settings (set_locked, set_theme, open_room, end_room).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  expectError,
  freshDb,
  hostAs,
  insertVideos,
  joinAs,
  makeRoom,
  newUser,
  PROFILE,
  type TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];

beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 12; i++) vids.push(videoId("p"));
  await insertVideos(
    db,
    vids.map((v, i) => ({ video_id: v, raw_title: `Track ${i} karaoke`, song: `Track ${i}` })),
  );
}, 30_000);
afterAll(async () => {
  await db?.close();
});

type Room = {
  status: string;
  playback: string;
  current_item_id: string | null;
  restart_nonce: number;
  locked: boolean;
  theme_id: string;
};

const room = async (id: string) =>
  (await db.sql<Room>("select * from public.rooms where id = $1", [id]))[0];
const statusOf = async (itemId: string) =>
  (
    await db.sql<{ status: string }>("select status from public.queue_items where id = $1", [
      itemId,
    ])
  )[0]?.status;

/** An open room with a guest who has queued `n` songs. */
async function party(n: number) {
  const r = await makeRoom(db, { open: true });
  const ann = await joinAs(db, r.code, "Ann");
  const items: string[] = [];
  for (let i = 0; i < n; i++) {
    const [it] = await db.rpc<{ id: string }>(ann.user, "add_to_queue", {
      p_room_id: r.roomId,
      p_video_id: vids[i],
    });
    items.push(it.id);
  }
  const host = await hostAs(db, r.code, r.hostKey);
  return { ...r, ann, host, items };
}

const advance = (user: string, roomId: string, expected: string | null, outcome = "done") =>
  db.rpcValue<string | null>(user, "advance_queue", {
    p_room_id: roomId,
    p_expected_item_id: expected,
    p_outcome: outcome,
  });

describe("advance_queue", () => {
  it("starts from idle with null, then walks the queue, then goes idle", async () => {
    const { tv, roomId, items } = await party(2);
    expect(await advance(tv, roomId, null)).toBe(items[0]);
    expect(await room(roomId)).toMatchObject({ playback: "playing", current_item_id: items[0] });
    expect(await statusOf(items[0])).toBe("playing");

    expect(await advance(tv, roomId, items[0])).toBe(items[1]);
    expect(await statusOf(items[0])).toBe("done");
    expect(await advance(tv, roomId, items[1])).toBeNull();
    expect(await room(roomId)).toMatchObject({ playback: "idle", current_item_id: null });
    expect(await statusOf(items[1])).toBe("done");
  });

  it("is a no-op when the expected item is no longer current (double call)", async () => {
    const { tv, roomId, items } = await party(3);
    await advance(tv, roomId, null);
    await advance(tv, roomId, items[0]);
    // The same "video ended" event delivered twice: second call does nothing.
    expect(await advance(tv, roomId, items[0])).toBe(items[1]);
    expect(await statusOf(items[1])).toBe("playing");
    expect(await statusOf(items[2])).toBe("queued");
    // null while something is playing: also a no-op.
    expect(await advance(tv, roomId, null)).toBe(items[1]);
  });

  it("locks the room row even when it turns out to be a no-op", async () => {
    // Two concurrent advance calls serialise on this lock, and the second
    // then re-reads current_item_id and becomes a no-op (above). PGlite has a
    // single connection, so prove the lock is taken: inside the caller's
    // transaction the room row's xmax is the caller's own transaction id.
    const { tv, roomId, items } = await party(2);
    await advance(tv, roomId, null);
    const locked = await db.as(tv, async (tx) => {
      await tx.query("select public.advance_queue($1, $2, 'done')", [roomId, items[1]]); // stale: no-op
      const r = await tx.query<{ mine: boolean }>(
        "select xmax::text = pg_current_xact_id()::text as mine from public.rooms where id = $1",
        [roomId],
      );
      return r.rows[0].mine;
    });
    expect(locked).toBe(true);
  });

  it("on failed: marks the item failed and files a report, but leaves the catalogue alone", async () => {
    const { tv, roomId, items } = await party(2);
    await advance(tv, roomId, null);
    expect(await advance(tv, roomId, items[0], "failed")).toBe(items[1]);
    expect(await statusOf(items[0])).toBe("failed");

    // Global catalogue state is untouched: anyone can be a tv.
    const [v] = await db.sql<{ embeddable: boolean; last_checked: Date | null }>(
      "select embeddable, last_checked from public.catalogue_videos where video_id = $1",
      [vids[0]],
    );
    expect(v).toEqual({ embeddable: true, last_checked: null });
    expect(
      await db.select(
        null,
        "select 1 from public.songs where video_id = $1",
        [vids[0]],
        "service_role",
      ),
    ).toHaveLength(1);

    // A report for the worker to re-check.
    const reports = await db.sql(
      "select video_id, room_id, reported_by, checked_at from public.video_failure_reports where room_id = $1",
      [roomId],
    );
    expect(reports).toEqual([
      { video_id: vids[0], room_id: roomId, reported_by: tv, checked_at: null },
    ]);
  });

  it("a reported video is refused and skipped in that room for good, other rooms unaffected", async () => {
    const one = await party(1);
    await advance(one.tv, one.roomId, null);
    await advance(one.tv, one.roomId, one.items[0], "failed"); // vids[0] reported in room one

    // This room: refused when added again.
    await expectError(
      db.rpc(one.ann.user, "add_to_queue", { p_room_id: one.roomId, p_video_id: vids[0] }),
      "not_embeddable",
    );
    // Another room: fine.
    const two = await party(0);
    await db.rpc(two.ann.user, "add_to_queue", { p_room_id: two.roomId, p_video_id: vids[0] });

    // Someone else in room one had it waiting already: it is passed over.
    const bob = await joinAs(db, one.code, "Bob");
    const [later] = await db.rpc<{ id: string }>(bob.user, "add_to_queue", {
      p_room_id: one.roomId,
      p_video_id: vids[1],
    });
    await db.sql(
      `insert into public.queue_items (room_id, video_id, participant_id, singer_name, position)
       values ($1, $2, $3, 'Bob', 0)`,
      [one.roomId, vids[0], bob.participantId],
    );
    expect(await advance(one.tv, one.roomId, null)).toBe(later.id);

    // The worker re-checks and YouTube says it is fine: it failed on this TV,
    // so this room still refuses it.
    await db.sql("update public.video_failure_reports set checked_at = now() where video_id = $1", [
      vids[0],
    ]);
    await expectError(
      db.rpc(one.ann.user, "add_to_queue", { p_room_id: one.roomId, p_video_id: vids[0] }),
      "not_embeddable",
    );
  });

  it("no client-callable function writes catalogue_videos", async () => {
    // Every function in public or private that a client RPC could reach.
    // Excluded: trigger functions (they fire on writes clients cannot make:
    // channel starring keeps catalogue_videos.channel_starred in step) and the
    // service_role-only counters and writers (the scanner's availability
    // reconcile among them); the next query proves no client can call those.
    const all = await db.sql<{ name: string; src: string }>(
      `select n.nspname || '.' || p.proname as name, p.prosrc as src
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'private')
          and p.prorettype <> 'trigger'::regtype
          and p.proname not in ('record_api_usage', 'consume_user_quota', 'admin_update_video', 'admin_update_videos', 'curator_update', 'library_reconcile_availability')`,
    );
    expect(all.length).toBeGreaterThan(30);
    // The excluded ones are not callable by clients.
    const [x] = await db.sql<{ any: boolean }>(
      `select bool_or(has_function_privilege('authenticated', p.oid, 'execute')
                   or has_function_privilege('anon', p.oid, 'execute')) as any
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in ('public', 'private')
          and p.proname in ('record_api_usage', 'consume_user_quota', 'admin_update_video', 'admin_update_videos', 'curator_update', 'library_reconcile_availability')`,
    );
    expect(x.any).toBe(false);
    const writers = all.filter((f) =>
      /(update|insert\s+into|delete\s+from)\s+public\.catalogue_videos/i.test(f.src),
    );
    expect(writers.map((f) => f.name)).toEqual([]);
  });

  it("skips over waiting items whose video became non-embeddable, marking them failed", async () => {
    const { tv, roomId, items } = await party(3);
    await advance(tv, roomId, null);
    await db.sql("update public.catalogue_videos set embeddable = false where video_id = $1", [
      vids[1],
    ]);
    expect(await advance(tv, roomId, items[0])).toBe(items[2]);
    expect(await statusOf(items[1])).toBe("failed");
    await db.sql("update public.catalogue_videos set embeddable = true where video_id = $1", [
      vids[1],
    ]);
  });

  it("is tv only", async () => {
    const { roomId, host, ann } = await party(1);
    await expectError(advance(host, roomId, null), "not_allowed");
    await expectError(advance(ann.user, roomId, null), "not_allowed");
    await expectError(advance(newUser(), roomId, null), "not_joined");
  });

  it("refuses a room still in the lobby, an ended room and a bad outcome", async () => {
    const r = await makeRoom(db);
    await expectError(advance(r.tv, r.roomId, null), "not_allowed");
    await expectError(advance(r.tv, r.roomId, null, "skipped"), "unknown");
    await db.rpc(r.tv, "end_room", { p_room_id: r.roomId });
    await expectError(advance(r.tv, r.roomId, null), "room_ended");
  });

  it("stays idle from idle with an empty queue", async () => {
    const r = await makeRoom(db, { open: true });
    expect(await advance(r.tv, r.roomId, null)).toBeNull();
    expect(await room(r.roomId)).toMatchObject({ playback: "idle", current_item_id: null });
  });
});

describe("skip_song", () => {
  const skip = (user: string, roomId: string, expected?: string | null) =>
    db.rpcValue<string | null>(
      user,
      "skip_song",
      expected === undefined
        ? { p_room_id: roomId }
        : { p_room_id: roomId, p_expected_item_id: expected },
    );

  it("host and tv skip: current is marked skipped and the next starts", async () => {
    const { tv, host, roomId, items } = await party(3);
    await advance(tv, roomId, null);
    expect(await skip(host, roomId)).toBe(items[1]);
    expect(await statusOf(items[0])).toBe("skipped");
    expect(await skip(tv, roomId)).toBe(items[2]);
    expect(await skip(tv, roomId)).toBeNull();
    expect(await room(roomId)).toMatchObject({ playback: "idle", current_item_id: null });
  });

  it("with an expected item, two taps skip one song", async () => {
    const { tv, host, roomId, items } = await party(3);
    await advance(tv, roomId, null);
    await skip(host, roomId, items[0]);
    await skip(tv, roomId, items[0]);
    expect(await statusOf(items[1])).toBe("playing");
    expect(await statusOf(items[2])).toBe("queued");
  });

  it("is a no-op when idle, and refuses guests", async () => {
    const { tv, ann, roomId } = await party(0);
    expect(await skip(tv, roomId)).toBeNull();
    await expectError(skip(ann.user, roomId), "not_allowed");
  });
});

describe("set_playback and restart_song", () => {
  it("pauses, resumes and restarts the current song (host or tv)", async () => {
    const { tv, host, ann, roomId } = await party(1);
    await advance(tv, roomId, null);
    await db.rpc(host, "set_playback", { p_room_id: roomId, p_state: "paused" });
    expect((await room(roomId)).playback).toBe("paused");
    await db.rpc(tv, "set_playback", { p_room_id: roomId, p_state: "playing" });
    expect((await room(roomId)).playback).toBe("playing");

    await db.rpc(host, "set_playback", { p_room_id: roomId, p_state: "paused" });
    await db.rpc(host, "restart_song", { p_room_id: roomId });
    expect(await room(roomId)).toMatchObject({ restart_nonce: 1, playback: "playing" });

    await expectError(
      db.rpc(ann.user, "set_playback", { p_room_id: roomId, p_state: "paused" }),
      "not_allowed",
    );
    await expectError(db.rpc(ann.user, "restart_song", { p_room_id: roomId }), "not_allowed");
    await expectError(
      db.rpc(host, "set_playback", { p_room_id: roomId, p_state: "idle" }),
      "unknown",
    );
  });

  it("does nothing when idle", async () => {
    const { tv, roomId } = await party(0);
    await db.rpc(tv, "set_playback", { p_room_id: roomId, p_state: "playing" });
    await db.rpc(tv, "restart_song", { p_room_id: roomId });
    expect(await room(roomId)).toMatchObject({ playback: "idle", restart_nonce: 0 });
  });
});

describe("room settings", () => {
  it("set_locked and set_theme: host and tv only", async () => {
    const { tv, host, ann, roomId } = await party(0);
    await db.rpc(host, "set_locked", { p_room_id: roomId, p_locked: true });
    expect((await room(roomId)).locked).toBe(true);
    await db.rpc(tv, "set_theme", { p_room_id: roomId, p_theme_id: "newyear" });
    expect((await room(roomId)).theme_id).toBe("newyear");
    await expectError(
      db.rpc(ann.user, "set_locked", { p_room_id: roomId, p_locked: false }),
      "not_allowed",
    );
    await expectError(
      db.rpc(ann.user, "set_theme", { p_room_id: roomId, p_theme_id: "x" }),
      "not_allowed",
    );
    await expectError(
      db.rpc(host, "set_theme", { p_room_id: roomId, p_theme_id: "NO" }),
      "unknown",
    );
    await expectError(db.rpc(host, "set_locked", { p_room_id: roomId, p_locked: null }), "unknown");
  });

  it("open_room: lobby to open, idempotent, host or tv", async () => {
    const r = await makeRoom(db);
    const ann = await joinAs(db, r.code, "Ann");
    await expectError(db.rpc(ann.user, "open_room", { p_room_id: r.roomId }), "not_allowed");
    await db.rpc(r.tv, "open_room", { p_room_id: r.roomId });
    await db.rpc(r.tv, "open_room", { p_room_id: r.roomId });
    expect((await room(r.roomId)).status).toBe("open");
  });

  it("end_room freezes the room: every write is refused, reads still work", async () => {
    const { tv, host, ann, roomId, items, code, hostKey } = await party(3);
    await advance(tv, roomId, null);
    await expectError(db.rpc(ann.user, "end_room", { p_room_id: roomId }), "not_allowed");
    await db.rpc(host, "end_room", { p_room_id: roomId });
    await db.rpc(host, "end_room", { p_room_id: roomId }); // twice: no-op

    expect(await room(roomId)).toMatchObject({
      status: "ended",
      playback: "idle",
      current_item_id: null,
      locked: true,
    });
    expect(await statusOf(items[0])).toBe("done");
    expect(await statusOf(items[1])).toBe("queued");

    const writes: [string, string, Record<string, unknown>][] = [
      ["add_to_queue", ann.user, { p_room_id: roomId, p_video_id: vids[9] }],
      ["remove_queue_item", ann.user, { p_item_id: items[1] }],
      ["move_queue_item", host, { p_item_id: items[2], p_before_item_id: items[1] }],
      ["set_playback", host, { p_room_id: roomId, p_state: "playing" }],
      ["restart_song", host, { p_room_id: roomId }],
      ["skip_song", host, { p_room_id: roomId }],
      ["advance_queue", tv, { p_room_id: roomId, p_expected_item_id: null, p_outcome: "done" }],
      ["set_locked", host, { p_room_id: roomId, p_locked: false }],
      ["set_theme", host, { p_room_id: roomId, p_theme_id: "newyear" }],
      ["open_room", host, { p_room_id: roomId }],
      ["get_host_key", tv, { p_room_id: roomId }],
    ];
    for (const [fn, user, args] of writes) {
      await expectError(db.rpc(user, fn, args), "room_ended");
    }
    expect(
      await db.rpcValue(newUser(), "join_room", {
        p_code: code,
        p_display_name: "Late",
        ...PROFILE,
      }),
    ).toEqual({ ok: false, error: "room_ended" });
    expect(
      await db.rpcValue(newUser(), "claim_host", {
        p_code: code,
        p_host_key: hostKey,
        p_display_name: "Late",
        ...PROFILE,
      }),
    ).toEqual({ ok: false, error: "room_ended" });

    // The recap can still be read.
    const snap = (await db.rpcValue<{ room: { status: string }; history: unknown[] }>(
      ann.user,
      "room_snapshot",
      {
        p_room_id: roomId,
      },
    ))!;
    expect(snap.room.status).toBe("ended");
    expect(snap.history).toHaveLength(1);
    expect(
      await db.select(ann.user, "select id from public.rooms where id = $1", [roomId]),
    ).toHaveLength(1);
  });
});
