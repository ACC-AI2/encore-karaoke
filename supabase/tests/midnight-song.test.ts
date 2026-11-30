// @vitest-environment node
/**
 * Migration 0016: the midnight song (queue_items.special = 'midnight') never
 * starts unless the tv's advance_queue passes p_allow_midnight_song. Without
 * it, midnight songs are passed over (left queued) and, with only midnight
 * songs waiting, the room goes idle; skip_song never starts one. Also: 0016
 * over a live party at 0015, and its down.
 */
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyFile,
  buildDb,
  expectError,
  freshDb,
  hostAs,
  insertVideos,
  joinAs,
  makeRoom,
  migrationFiles,
  MIGRATIONS_DIR,
  ROLLBACKS_DIR,
  TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];
beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 8; i++) vids.push(videoId("m"));
  await insertVideos(
    db,
    vids.map((v, i) => ({ video_id: v, raw_title: `Song ${i}`, song: `Song ${i}` })),
  );
}, 30_000);
afterAll(async () => {
  await db?.close();
});

type RoomRow = { current_item_id: string | null; playback: string };
const roomOf = async (t: TestDb, id: string) =>
  (
    await t.sql<RoomRow>("select current_item_id, playback from public.rooms where id = $1", [id])
  )[0];
const statusOf = async (t: TestDb, id: string) =>
  (await t.sql<{ status: string }>("select status from public.queue_items where id = $1", [id]))[0]
    ?.status;

/** An open room with a host and a guest. `on` names the database (it may be reopened). */
async function party(on: () => TestDb = () => db) {
  const r = await makeRoom(on(), { open: true, theme: "new-year" });
  const host = await hostAs(on(), r.code, r.hostKey);
  const nok = await joinAs(on(), r.code, "Nok");
  /** Queue `video`; `midnight` makes it the midnight song (host only). */
  const add = async (video: string, midnight = false) =>
    (
      await on().rpc<{ id: string }>(midnight ? host : nok.user, "add_to_queue", {
        p_room_id: r.roomId,
        p_video_id: video,
        ...(midnight ? { p_special: "midnight", p_singer_name: "Nok" } : {}),
      })
    )[0].id;
  const advance = (expected: string | null, allow?: boolean | null) =>
    on().rpcValue<string | null>(r.tv, "advance_queue", {
      p_room_id: r.roomId,
      p_expected_item_id: expected,
      p_outcome: "done",
      ...(allow === undefined ? {} : { p_allow_midnight_song: allow }),
    });
  return { ...r, host, nok, add, advance };
}

describe("advance_queue and the midnight song", () => {
  it("a song ends with only the midnight song waiting: the room goes idle, the midnight song still waits", async () => {
    const p = await party();
    const a = await p.add(vids[0]);
    const m = await p.add(vids[1], true);
    expect(await p.advance(null)).toBe(a);
    expect(await p.advance(a)).toBeNull();
    expect(await roomOf(db, p.roomId)).toEqual({ current_item_id: null, playback: "idle" });
    expect(await statusOf(db, a)).toBe("done");
    expect(await statusOf(db, m)).toBe("queued");
    // Every screen's snapshot shows it waiting.
    const snap = await db.rpcValue<{ queue: { id: string; status: string; special: string }[] }>(
      p.nok.user,
      "room_snapshot",
      { p_room_id: p.roomId },
    );
    expect(snap!.queue).toEqual([
      expect.objectContaining({ id: m, status: "queued", special: "midnight" }),
    ]);
  });

  it("with the midnight song first and another waiting, the other plays; the midnight song keeps its place", async () => {
    const p = await party();
    const a = await p.add(vids[0]);
    const m = await p.add(vids[1], true);
    const x = await p.add(vids[2]);
    await p.advance(null);
    await db.rpc(p.host, "move_queue_item", { p_item_id: m, p_before_item_id: x });
    const before = await db.sql("select id, position from public.queue_items where id = $1", [m]);
    expect(await p.advance(a)).toBe(x);
    expect(await statusOf(db, m)).toBe("queued");
    expect(await db.sql("select id, position from public.queue_items where id = $1", [m])).toEqual(
      before,
    );
  });

  it("an idle room with only the midnight song: starting without the flag stays idle; with it, the song starts", async () => {
    const p = await party();
    const m = await p.add(vids[0], true);
    expect(await p.advance(null)).toBeNull();
    expect(await p.advance(null, false)).toBeNull();
    expect(await p.advance(null, null)).toBeNull(); // null counts as false
    expect(await roomOf(db, p.roomId)).toEqual({ current_item_id: null, playback: "idle" });
    expect(await statusOf(db, m)).toBe("queued");
    expect(await p.advance(null, true)).toBe(m);
    expect(await roomOf(db, p.roomId)).toEqual({ current_item_id: m, playback: "playing" });
  });

  it("with the flag, the midnight song at the front plays first; then the queue carries on in order", async () => {
    const p = await party();
    const a = await p.add(vids[0]);
    const x = await p.add(vids[1]);
    const m = await p.add(vids[2], true);
    await p.advance(null);
    await db.rpc(p.host, "move_queue_item", { p_item_id: m, p_before_item_id: x });
    expect(await p.advance(a, true)).toBe(m);
    expect(await p.advance(m, true)).toBe(x);
  });

  it("several midnight songs: none plays without the flag; with it, they play in queue order", async () => {
    const p = await party();
    const m1 = await p.add(vids[0], true);
    const x = await p.add(vids[1]);
    const m2 = await p.add(vids[2], true);
    expect(await p.advance(null)).toBe(x);
    expect(await p.advance(x)).toBeNull();
    expect([await statusOf(db, m1), await statusOf(db, m2)]).toEqual(["queued", "queued"]);
    expect(await p.advance(null, true)).toBe(m1);
    expect(await p.advance(m1, true)).toBe(m2);
    expect(await p.advance(m2, true)).toBeNull();
  });

  it("an unplayable song in front is marked failed on the way; a passed-over midnight song is not", async () => {
    const p = await party();
    const bad = await p.add(vids[3]);
    const m = await p.add(vids[4], true);
    await db.sql("update public.catalogue_videos set embeddable = false where video_id = $1", [
      vids[3],
    ]);
    try {
      expect(await p.advance(null)).toBeNull();
      expect(await statusOf(db, bad)).toBe("failed");
      expect(await statusOf(db, m)).toBe("queued");
    } finally {
      await db.sql("update public.catalogue_videos set embeddable = true where video_id = $1", [
        vids[3],
      ]);
    }
  });

  it("a failed song with only the midnight song waiting also goes idle", async () => {
    const p = await party();
    const a = await p.add(vids[0]);
    const m = await p.add(vids[1], true);
    await p.advance(null);
    expect(
      await db.rpcValue(p.tv, "advance_queue", {
        p_room_id: p.roomId,
        p_expected_item_id: a,
        p_outcome: "failed",
      }),
    ).toBeNull();
    expect(await statusOf(db, a)).toBe("failed");
    expect(await statusOf(db, m)).toBe("queued");
  });

  it("the flag doesn't widen who may advance: host and guest are still refused", async () => {
    const p = await party();
    await p.add(vids[0], true);
    for (const user of [p.host, p.nok.user]) {
      await expectError(
        db.rpc(user, "advance_queue", {
          p_room_id: p.roomId,
          p_expected_item_id: null,
          p_outcome: "done",
          p_allow_midnight_song: true,
        }),
        "not_allowed",
      );
    }
  });

  it("a stale expected item is still a no-op, flag or not", async () => {
    const p = await party();
    const a = await p.add(vids[0]);
    const m = await p.add(vids[1], true);
    await p.advance(null);
    expect(await p.advance(m, true)).toBe(a); // m is not current
    expect(await statusOf(db, m)).toBe("queued");
  });
});

describe("skip_song and the midnight song", () => {
  it("never starts it: with only the midnight song waiting the room goes idle; with another, that one plays", async () => {
    const p = await party();
    const a = await p.add(vids[0]);
    const m = await p.add(vids[1], true);
    const x = await p.add(vids[2]);
    await p.advance(null);
    await db.rpc(p.host, "move_queue_item", { p_item_id: m, p_before_item_id: x });
    expect(
      await db.rpcValue(p.host, "skip_song", { p_room_id: p.roomId, p_expected_item_id: a }),
    ).toBe(x);
    expect(
      await db.rpcValue(p.host, "skip_song", { p_room_id: p.roomId, p_expected_item_id: x }),
    ).toBeNull();
    expect(await statusOf(db, m)).toBe("queued");
    expect(await roomOf(db, p.roomId)).toEqual({ current_item_id: null, playback: "idle" });
  });
});

describe("the function", () => {
  it("is one advance_queue with four arguments, for authenticated (not anon); start_next stays private", async () => {
    const rows = await db.sql<{ sig: string; anon: boolean; auth: boolean }>(
      `select p.oid::regprocedure::text as sig,
              has_function_privilege('anon', p.oid, 'execute') as anon,
              has_function_privilege('authenticated', p.oid, 'execute') as auth
         from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where (n.nspname, p.proname) in (('public', 'advance_queue'), ('private', 'start_next'))
        order by 1`,
    );
    expect(rows).toEqual([
      { sig: "advance_queue(uuid,uuid,text,boolean)", anon: false, auth: true },
      { sig: "private.start_next(uuid)", anon: false, auth: false },
      { sig: "private.start_next(uuid,boolean)", anon: false, auth: false },
    ]);
  });
});

describe("0016 on a database already at 0015, with a live party; and its down", () => {
  it("applies over a party (a song playing, the midnight song and another waiting): nothing changes, then the rule holds; the down restores 0015's behaviour", async () => {
    const files = migrationFiles();
    const at = files.findIndex((f) => f.startsWith("20261129120000_"));
    expect(at).toBeGreaterThan(0);
    let pg = (await buildDb({ migrate: false })) as PGlite;
    for (const f of files.slice(0, at)) {
      const next = (await pg.clone()) as PGlite;
      await pg.close();
      pg = next;
      await applyFile(pg, path.join(MIGRATIONS_DIR, f));
    }
    const reopen = async (from: PGlite) => {
      const n = (await from.clone()) as PGlite; // a fresh session, as harness.ts does
      await from.close();
      return new TestDb(n);
    };
    let old = await reopen(pg);
    const v = [videoId("w"), videoId("w"), videoId("w"), videoId("w")];
    await insertVideos(
      old,
      v.map((x) => ({ video_id: x, raw_title: x, song: x })),
    );
    const p = await party(() => old);
    const a = await p.add(v[0]);
    const m = await p.add(v[1], true);
    const x = await p.add(v[2]);
    // 0015's three-argument call starts the party.
    await old.rpc(p.tv, "advance_queue", {
      p_room_id: p.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    const rows = () =>
      old.sql(
        "select id, status, position, special, singer_name from public.queue_items where room_id = $1 order by position",
        [p.roomId],
      );
    const before = await rows();
    const roomBefore = await roomOf(old, p.roomId);

    await applyFile(old.pg, path.join(MIGRATIONS_DIR, files[at]));
    old = await reopen(old.pg as PGlite);
    try {
      expect(await rows()).toEqual(before);
      expect(await roomOf(old, p.roomId)).toEqual(roomBefore);
      // The app from before 0016 (three arguments) carries on; the rule applies.
      expect(
        await old.rpcValue(p.tv, "advance_queue", {
          p_room_id: p.roomId,
          p_expected_item_id: a,
          p_outcome: "done",
        }),
      ).toBe(x);
      expect(await statusOf(old, m)).toBe("queued");
      expect(
        await old.rpcValue(p.tv, "advance_queue", {
          p_room_id: p.roomId,
          p_expected_item_id: x,
          p_outcome: "done",
        }),
      ).toBeNull();
      // Positional, as the embedded-Postgres suite calls it.
      expect(
        (
          await old.as(p.tv, (tx) =>
            tx.query<{ a: string | null }>("select public.advance_queue($1, null, 'done') as a", [
              p.roomId,
            ]),
          )
        ).rows[0].a,
      ).toBeNull();
      const y = await p.add(v[3]);

      // The down: 0015's functions again (midnight songs by position), nothing else.
      const down = path.join(ROLLBACKS_DIR, files[at].replace(".sql", ".down.sql"));
      await applyFile(old.pg, down);
      old = await reopen(old.pg as PGlite);
      expect(
        await old.sql(
          `select to_regprocedure('public.advance_queue(uuid, uuid, text)') is not null as three,
                  to_regprocedure('public.advance_queue(uuid, uuid, text, boolean)') as four,
                  to_regprocedure('private.start_next(uuid, boolean)') as two,
                  has_function_privilege('authenticated', 'public.advance_queue(uuid, uuid, text)', 'execute') as granted,
                  has_function_privilege('anon', 'public.advance_queue(uuid, uuid, text)', 'execute') as anon`,
        ),
      ).toEqual([{ three: true, four: null, two: null, granted: true, anon: false }]);
      expect(await statusOf(old, m)).toBe("queued");
      expect(
        await old.rpcValue(p.tv, "advance_queue", {
          p_room_id: p.roomId,
          p_expected_item_id: null,
          p_outcome: "done",
        }),
      ).toBe(m); // by position, as before 0016
      expect(await statusOf(old, y)).toBe("queued");

      // And 0016 applies again over the rolled-back database.
      await applyFile(old.pg, path.join(MIGRATIONS_DIR, files[at]));
      old = await reopen(old.pg as PGlite);
      expect(
        await old.sql(
          "select to_regprocedure('public.advance_queue(uuid, uuid, text, boolean)') is not null as four",
        ),
      ).toEqual([{ four: true }]);
    } finally {
      await old.close();
    }
  }, 120_000);
});
