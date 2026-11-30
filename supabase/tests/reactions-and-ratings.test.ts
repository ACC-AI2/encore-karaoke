// @vitest-environment node
/**
 * Migration 0012: send_reaction (membership, the emoji set, the rate limit,
 * retention, RLS and Realtime on reactions) and rate_song (who may rate,
 * the window at each boundary, aggregates, myRating in room_snapshot).
 * Concurrency (parallel taps, a rating racing advance_queue, two raters at
 * once) is in postgres.test.ts; 0012 on a database already at 0011 too.
 */
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ageRoom,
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
  newUser,
  ROLLBACKS_DIR,
  TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];

beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 8; i++) vids.push(videoId("r"));
  await insertVideos(
    db,
    vids.map((v, i) => ({ video_id: v, raw_title: `Rated ${i} (Karaoke)`, song: `Rated ${i}` })),
  );
}, 30_000);
afterAll(async () => {
  await db?.close();
});

type Snapshot = {
  queue: { id: string; crowdScore: number | null; ratingCount: number; myRating: number | null }[];
  history: {
    id: string;
    crowdScore: number | null;
    ratingCount: number;
    myRating: number | null;
  }[];
};

const react = (
  user: string | null,
  roomId: string,
  emoji: string,
  role?: "anon" | "service_role",
) => db.rpc(user, "send_reaction", { p_room_id: roomId, p_emoji: emoji }, role);
const rate = (
  user: string | null,
  itemId: string,
  score: number | null,
  role?: "anon" | "service_role",
) => db.rpc(user, "rate_song", { p_item_id: itemId, p_score: score }, role);
const snapshot = async (user: string, roomId: string) =>
  (await db.rpcValue<Snapshot>(user, "room_snapshot", { p_room_id: roomId }))!;
const itemOf = (s: Snapshot, id: string) => [...s.queue, ...s.history].find((i) => i.id === id)!;

/** An open room: tv, host, guests Ann and Bob; Ann, Bob and the host queue one song each. */
async function party(opts: { open?: boolean } = {}) {
  const room = await makeRoom(db, { open: opts.open ?? true });
  const host = await hostAs(db, room.code, room.hostKey);
  const ann = await joinAs(db, room.code, "Ann");
  const bob = await joinAs(db, room.code, "Bob");
  const add = async (user: string, v: string) =>
    (
      await db.rpc<{ id: string }>(user, "add_to_queue", { p_room_id: room.roomId, p_video_id: v })
    )[0].id;
  const items = {
    ann: await add(ann.user, vids[0]),
    bob: await add(bob.user, vids[1]),
    host: await add(host, vids[2]),
  };
  const advance = (expected: string | null, outcome = "done") =>
    db.rpcValue<string | null>(room.tv, "advance_queue", {
      p_room_id: room.roomId,
      p_expected_item_id: expected,
      p_outcome: outcome,
    });
  return { ...room, host, ann, bob, items, advance };
}

/** Move a finished item's end (and the start of whatever followed it) into the past. */
async function endedAgo(itemId: string, minutes: number) {
  await db.sql(
    `update public.queue_items set ended_at = now() - make_interval(secs => $2::float8 * 60) where id = $1`,
    [itemId, minutes],
  );
}

// ---------------------------------------------------------------------------
describe("send_reaction", () => {
  it("permissions: anon and service_role cannot execute; outsiders, removed guests, ended rooms refused", async () => {
    const p = await party();
    await expectError(
      react(null, p.roomId, "👏", "anon"),
      /permission denied for function send_reaction/,
    );
    // service_role has no auth.uid(): a stranger to every room.
    await expectError(react(null, p.roomId, "👏", "service_role"), "not_joined");
    await expectError(react(newUser(), p.roomId, "👏"), "not_joined");
    await expectError(react(p.ann.user, crypto.randomUUID(), "👏"), "room_not_found");
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.bob.participantId,
    });
    await expectError(react(p.bob.user, p.roomId, "👏"), "removed");
    // Guest, host and tv may all react.
    await react(p.ann.user, p.roomId, "👏");
    await react(p.host, p.roomId, "🔥");
    await react(p.tv, p.roomId, "🎉");
    await db.rpc(p.host, "end_room", { p_room_id: p.roomId });
    await expectError(react(p.ann.user, p.roomId, "👏"), "room_ended");
  });

  it("refused in the lobby and in an idle room", async () => {
    const lobby = await party({ open: false });
    await expectError(react(lobby.ann.user, lobby.roomId, "👏"), "not_allowed");
    const idle = await party();
    await ageRoom(db, idle.roomId, 13);
    await expectError(react(idle.ann.user, idle.roomId, "👏"), "room_ended");
  });

  it("only the six emoji", async () => {
    const p = await party();
    for (const bad of ["💩", "", "👏👏", ":clap:", "👏 "]) {
      await expectError(react(p.ann.user, p.roomId, bad), "unknown");
    }
    await expectError(react(p.ann.user, p.roomId, null as never), "unknown");
    for (const e of ["👏", "🔥", "😍", "😂"]) await react(p.ann.user, p.roomId, e);
    await expect(
      db.sql("insert into public.reactions (room_id, participant_id, emoji) values ($1, $2, 'x')", [
        p.roomId,
        p.ann.participantId,
      ]),
    ).rejects.toThrow(/check/);
  });

  it("records who, the playing item (or none) and when; touches no published row", async () => {
    const p = await party();
    const before = await db.sql<{ p: string }>(
      `select string_agg(id::text || ctid::text, ',' order by id) as p from public.participants where room_id = $1`,
      [p.roomId],
    );
    const roomRow = await db.sql<{ ctid: string; last: string }>(
      "select ctid::text, last_activity_at::text as last from public.rooms where id = $1",
      [p.roomId],
    );
    await react(p.ann.user, p.roomId, "😍");
    const after = await db.sql<{ ctid: string; last: string }>(
      "select ctid::text, last_activity_at::text as last from public.rooms where id = $1",
      [p.roomId],
    );
    // Same tuple: the room row was not updated (an UPDATE always writes a new version).
    expect(after).toEqual(roomRow);
    const afterPeople = await db.sql<{ p: string }>(
      `select string_agg(id::text || ctid::text, ',' order by id) as p from public.participants where room_id = $1`,
      [p.roomId],
    );
    expect(afterPeople[0].p).toBe(before[0].p);

    await p.advance(null);
    await react(p.bob.user, p.roomId, "😂");
    const rows = await db.sql<{ participant_id: string; item_id: string | null; emoji: string }>(
      "select participant_id, item_id, emoji from public.reactions where room_id = $1 order by created_at",
      [p.roomId],
    );
    expect(rows).toEqual([
      { participant_id: p.ann.participantId, item_id: null, emoji: "😍" },
      { participant_id: p.bob.participantId, item_id: p.items.ann, emoji: "😂" },
    ]);
  });

  it("rate limit: 4 per participant in any 2 seconds; refused taps are not stored", async () => {
    const p = await party();
    for (let i = 0; i < 4; i++) await react(p.ann.user, p.roomId, "👏");
    await expectError(react(p.ann.user, p.roomId, "👏"), "too_fast");
    await expectError(react(p.ann.user, p.roomId, "👏"), "too_fast");
    await react(p.bob.user, p.roomId, "👏"); // someone else is not affected
    const count = async () =>
      (
        await db.sql<{ n: number }>(
          "select count(*)::int as n from public.reactions where participant_id = $1",
          [p.ann.participantId],
        )
      )[0].n;
    expect(await count()).toBe(4);
    // Just inside the window: still refused. Just past it: allowed again.
    await db.sql(
      "update public.reactions set created_at = now() - interval '1.9 seconds' where participant_id = $1",
      [p.ann.participantId],
    );
    await expectError(react(p.ann.user, p.roomId, "👏"), "too_fast");
    await db.sql(
      "update public.reactions set created_at = now() - interval '2.01 seconds' where participant_id = $1",
      [p.ann.participantId],
    );
    await react(p.ann.user, p.roomId, "👏");
    expect(await count()).toBe(5);
  });

  it("room ceiling: 20 reactions in any second per room, from anyone; other rooms unaffected", async () => {
    const p = await party();
    const other = await party();
    const crowd = await Promise.all(
      Array.from({ length: 5 }, (_, i) => joinAs(db, p.code, `C${i}`)),
    );
    // 20 taps in the last second from five people (4 each: their own limit is full too).
    for (const c of crowd) {
      await db.sql(
        `insert into public.reactions (room_id, participant_id, emoji, created_at)
         select $1, $2, '🎉', now() - interval '0.5 seconds' from generate_series(1, 4)`,
        [p.roomId, c.participantId],
      );
    }
    await expectError(react(p.ann.user, p.roomId, "👏"), "too_fast"); // Ann has sent nothing
    await react(other.ann.user, other.roomId, "👏");
    await db.sql(
      "update public.reactions set created_at = now() - interval '1.01 seconds' where room_id = $1",
      [p.roomId],
    );
    await react(p.ann.user, p.roomId, "👏");
  });

  it("retention: each call deletes up to 200 rows older than 2 minutes, from any room", async () => {
    const a = await party();
    const b = await party();
    await db.sql(
      `insert into public.reactions (room_id, participant_id, emoji, created_at)
       select $1, $2, '👏', now() - interval '3 minutes' - make_interval(secs => g)
       from generate_series(1, 250) g`,
      [b.roomId, b.ann.participantId],
    );
    await db.sql(
      `insert into public.reactions (room_id, participant_id, emoji, created_at)
       values ($1, $2, '🔥', now() - interval '119 seconds')`,
      [b.roomId, b.bob.participantId],
    );
    const left = async () =>
      (
        await db.sql<{ n: number }>(
          "select count(*)::int as n from public.reactions where room_id = $1",
          [b.roomId],
        )
      )[0].n;
    await react(a.ann.user, a.roomId, "👏");
    expect(await left()).toBe(51);
    await react(a.bob.user, a.roomId, "👏");
    expect(await left()).toBe(1); // the 119-second-old one stays
  });

  it("RLS: members read their room's reactions; other rooms, removed guests and anon do not", async () => {
    const a = await party();
    const b = await party();
    await react(a.ann.user, a.roomId, "👏");
    await react(b.ann.user, b.roomId, "🔥");
    const seen = async (user: string) =>
      (
        await db.select<{ emoji: string }>(
          user,
          "select emoji from public.reactions order by created_at",
        )
      ).map((r) => r.emoji);
    expect(await seen(a.bob.user)).toEqual(["👏"]);
    expect(await seen(a.tv)).toEqual(["👏"]);
    expect(await seen(b.host)).toEqual(["🔥"]);
    expect(await seen(newUser())).toEqual([]);
    await db.rpc(a.host, "remove_participant", {
      p_room_id: a.roomId,
      p_participant_id: a.bob.participantId,
    });
    expect(await seen(a.bob.user)).toEqual([]);
    await expectError(
      db.select(null, "select * from public.reactions", [], "anon"),
      /permission denied for table reactions/,
    );
    await expectError(
      db.as(a.ann.user, (tx) =>
        tx.query(
          "insert into public.reactions (room_id, participant_id, emoji) values ($1, $2, '👏')",
          [a.roomId, a.ann.participantId],
        ),
      ),
      /permission denied for table reactions/,
    );
    await expectError(
      db.as(a.ann.user, (tx) => tx.query("delete from public.reactions")),
      /permission denied for table reactions/,
    );
  });

  it("is in supabase_realtime; song_ratings is not", async () => {
    const rows = await db.sql<{ tablename: string }>(
      "select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1",
    );
    expect(rows.map((r) => r.tablename)).toEqual([
      "participants",
      "queue_items",
      "reactions",
      "rooms",
    ]);
  });
});

// ---------------------------------------------------------------------------
describe("rate_song: who may rate", () => {
  it("anon and service_role cannot execute; outsiders, removed guests, ended and idle rooms refused", async () => {
    const p = await party();
    await p.advance(null); // Ann's song plays
    await expectError(
      rate(null, p.items.ann, 5, "anon"),
      /permission denied for function rate_song/,
    );
    await expectError(rate(null, p.items.ann, 5, "service_role"), "not_joined");
    await expectError(rate(newUser(), p.items.ann, 5), "not_joined");
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.bob.participantId,
    });
    await expectError(rate(p.bob.user, p.items.ann, 5), "removed");
    await ageRoom(db, p.roomId, 13);
    await expectError(rate(p.host, p.items.ann, 5), "room_ended");
    await db.sql("update public.rooms set last_activity_at = now() where id = $1", [p.roomId]);
    await rate(p.host, p.items.ann, 5);
    await db.rpc(p.host, "end_room", { p_room_id: p.roomId });
    await expectError(rate(p.host, p.items.ann, 4), "room_ended");
  });

  it("guests and hosts rate other people's songs; never their own; the tv never", async () => {
    const p = await party();
    await p.advance(null);
    await expectError(rate(p.ann.user, p.items.ann, 5), "rating_closed");
    await expectError(rate(p.tv, p.items.ann, 5), "rating_closed");
    await rate(p.bob.user, p.items.ann, 5);
    await rate(p.host, p.items.ann, 4);
    // The host's own song, also when queued for someone else.
    const [forGran] = await db.rpc<{ id: string }>(p.host, "add_to_queue", {
      p_room_id: p.roomId,
      p_video_id: vids[3],
      p_singer_name: "Grandma",
    });
    await db.sql("update public.queue_items set position = -1 where id = $1", [forGran.id]);
    await p.advance(p.items.ann);
    await expectError(rate(p.host, forGran.id, 5), "rating_closed");
    await rate(p.ann.user, forGran.id, 5);
  });

  it("bad scores and unknown items", async () => {
    const p = await party();
    await p.advance(null);
    for (const s of [0, 6, -1, null])
      await expectError(rate(p.bob.user, p.items.ann, s), "unknown");
    await expectError(rate(p.bob.user, p.items.ann, 2.5), /invalid input syntax for type integer/);
    // An unknown item answers like someone else's room: nothing to learn from it.
    await expectError(rate(p.bob.user, crypto.randomUUID(), 3), "not_joined");
    const stranger = newUser();
    await expectError(rate(stranger, crypto.randomUUID(), 3), "not_joined");
    await expectError(rate(stranger, p.items.ann, 3), "not_joined");
  });

  it("clients cannot read or write song_ratings directly", async () => {
    const p = await party();
    await p.advance(null);
    await rate(p.bob.user, p.items.ann, 5);
    await expectError(
      db.select(p.bob.user, "select * from public.song_ratings"),
      /permission denied for table song_ratings/,
    );
    await expectError(
      db.select(null, "select * from public.song_ratings", [], "anon"),
      /permission denied for table song_ratings/,
    );
    await expectError(
      db.as(p.bob.user, (tx) => tx.query("update public.song_ratings set score = 1")),
      /permission denied for table song_ratings/,
    );
    expect(
      await db.select(
        null,
        "select score from public.song_ratings where participant_id = $1",
        [p.bob.participantId],
        "service_role",
      ),
    ).toEqual([{ score: 5 }]);
  });
});

describe("rate_song: the window", () => {
  it("queued: closed; playing: open; done: open while the next song plays, closed once it finishes", async () => {
    const p = await party();
    await expectError(rate(p.ann.user, p.items.bob, 4), "rating_closed"); // waiting
    await p.advance(null); // Ann's plays
    await rate(p.bob.user, p.items.ann, 4);
    await db.rpc(p.host, "set_playback", { p_room_id: p.roomId, p_state: "paused" });
    await rate(p.host, p.items.ann, 5); // paused is still playing
    await db.rpc(p.host, "set_playback", { p_room_id: p.roomId, p_state: "playing" });
    await p.advance(p.items.ann); // Bob's plays
    await endedAgo(p.items.ann, 25); // a long song: way past 10 minutes, but Bob's still plays
    await db.sql(
      "update public.queue_items set started_at = now() - interval '25 minutes' where id = $1",
      [p.items.bob],
    );
    await rate(p.bob.user, p.items.ann, 3);
    await db.rpc(p.host, "restart_song", { p_room_id: p.roomId }); // a restart keeps it open
    await rate(p.bob.user, p.items.ann, 2);
    await p.advance(p.items.bob); // Bob's done: Ann's closes
    await expectError(rate(p.bob.user, p.items.ann, 5), "rating_closed");
    await rate(p.ann.user, p.items.bob, 5); // Bob's is open while the host's plays
  });

  it("nothing after it: open for 10 minutes from its end, then closed; a later song does not reopen it", async () => {
    const p = await party();
    await db.rpc(p.host, "remove_queue_item", { p_item_id: p.items.bob });
    await db.rpc(p.host, "remove_queue_item", { p_item_id: p.items.host });
    await p.advance(null);
    await p.advance(p.items.ann); // idle: nothing after Ann's
    await endedAgo(p.items.ann, 9.9);
    await rate(p.bob.user, p.items.ann, 5);
    await endedAgo(p.items.ann, 10);
    await expectError(rate(p.bob.user, p.items.ann, 4), "rating_closed");

    // 11 minutes idle, then a song starts: Ann's stays closed.
    await endedAgo(p.items.ann, 11);
    const [late] = await db.rpc<{ id: string }>(p.bob.user, "add_to_queue", {
      p_room_id: p.roomId,
      p_video_id: vids[4],
    });
    await p.advance(null);
    await expectError(rate(p.host, p.items.ann, 4), "rating_closed");

    // A song that starts within the 10 minutes keeps the previous one open while it plays.
    await p.advance(late.id);
    const [next] = await db.rpc<{ id: string }>(p.ann.user, "add_to_queue", {
      p_room_id: p.roomId,
      p_video_id: vids[5],
    });
    await p.advance(null);
    await db.sql(
      `update public.queue_items set ended_at = now() - interval '15 minutes' where id = $1`,
      [late.id],
    );
    await db.sql(
      `update public.queue_items set started_at = now() - interval '6 minutes' where id = $1`,
      [next.id],
    );
    await rate(p.ann.user, late.id, 3);
    // ...but not one that started after them.
    await db.sql(
      `update public.queue_items set started_at = now() - interval '4 minutes' where id = $1`,
      [next.id],
    );
    await expectError(rate(p.ann.user, late.id, 3), "rating_closed");
  });

  it("skipped and failed songs, and songs failed on the way, are never rated", async () => {
    const p = await party();
    await p.advance(null);
    await db.rpcValue(p.host, "skip_song", {
      p_room_id: p.roomId,
      p_expected_item_id: p.items.ann,
    });
    await expectError(rate(p.bob.user, p.items.ann, 3), "rating_closed");
    await p.advance(p.items.bob, "failed");
    await expectError(rate(p.ann.user, p.items.bob, 3), "rating_closed");
    // The host's song now plays: its window ignores the skipped and failed ones before it.
    await rate(p.ann.user, p.items.host, 3);
  });
});

describe("rate_song: the limit", () => {
  it("a flip-flood from one device is refused after a burst of 3; same-score re-rates are free; the window frees up", async () => {
    const p = await party();
    await p.advance(null); // Ann's plays
    const events = async () =>
      (
        await db.sql<{ n: number }>(
          "select count(*)::int as n from public.rating_events where participant_id = $1",
          [p.bob.participantId],
        )
      )[0].n;
    await rate(p.bob.user, p.items.ann, 1);
    await rate(p.bob.user, p.items.ann, 2);
    await rate(p.bob.user, p.items.ann, 1);
    await expectError(rate(p.bob.user, p.items.ann, 2), "too_fast");
    await expectError(rate(p.bob.user, p.items.ann, 5), "too_fast");
    await rate(p.bob.user, p.items.ann, 1); // the same score: a no-op, not refused
    expect(await events()).toBe(3);
    await rate(p.host, p.items.ann, 4); // someone else is not affected
    // Just inside the window: still refused. Past it: allowed, and the old events go.
    await db.sql(
      "update public.rating_events set at = now() - interval '2.9 seconds' where participant_id = $1",
      [p.bob.participantId],
    );
    await expectError(rate(p.bob.user, p.items.ann, 2), "too_fast");
    await db.sql(
      "update public.rating_events set at = now() - interval '3 seconds' where participant_id = $1",
      [p.bob.participantId],
    );
    await rate(p.bob.user, p.items.ann, 2);
    expect(await events()).toBe(1);
    expect(
      (
        await db.sql<{ s: number }>(
          "select score as s from public.song_ratings where participant_id = $1",
          [p.bob.participantId],
        )
      )[0].s,
    ).toBe(2);
  });

  it("counts across items", async () => {
    const p = await party();
    await p.advance(null); // Ann's plays
    await rate(p.bob.user, p.items.ann, 3);
    await p.advance(p.items.ann); // Bob's plays; Ann's stays open
    await rate(p.ann.user, p.items.bob, 3);
    await rate(p.ann.user, p.items.bob, 4);
    await rate(p.host, p.items.ann, 5);
    await rate(p.host, p.items.bob, 5);
    await rate(p.host, p.items.ann, 4);
    await expectError(rate(p.host, p.items.bob, 4), "too_fast");
  });

  it("a same-score re-rate writes nothing: no queue_items update, no limiter row", async () => {
    const p = await party();
    await p.advance(null);
    await rate(p.bob.user, p.items.ann, 4);
    const tuple = async () =>
      (
        await db.sql<{ c: string; u: string }>(
          "select ctid::text as c, updated_at::text as u from public.queue_items where id = $1",
          [p.items.ann],
        )
      )[0];
    const before = await tuple();
    const ratingRow = await db.sql(
      "select ctid::text, updated_at::text from public.song_ratings where item_id = $1",
      [p.items.ann],
    );
    for (let i = 0; i < 5; i++) await rate(p.bob.user, p.items.ann, 4);
    expect(await tuple()).toEqual(before); // same tuple: never updated
    expect(
      await db.sql(
        "select ctid::text, updated_at::text from public.song_ratings where item_id = $1",
        [p.items.ann],
      ),
    ).toEqual(ratingRow);
    expect(
      (
        await db.sql<{ n: number }>(
          "select count(*)::int as n from public.rating_events where participant_id = $1",
          [p.bob.participantId],
        )
      )[0].n,
    ).toBe(1);
  });

  it("over the room's broadcast ceiling an honest rating is stored, not refused, not broadcast; snapshots show it", async () => {
    const p = await party();
    const crowd = await Promise.all(
      Array.from({ length: 4 }, (_, i) => joinAs(db, p.code, `C${i}`)),
    );
    await p.advance(null);
    await rate(p.host, p.items.ann, 2); // broadcast: the cache says 2.0 / 1
    // 10 broadcasts in the last 2 seconds from five other people (2 each).
    const [hostRow] = await db.sql<{ id: string }>(
      "select id from public.participants where room_id = $1 and user_id = $2",
      [p.roomId, p.host],
    );
    for (const id of [...crowd.map((x) => x.participantId), hostRow.id]) {
      await db.sql(
        `insert into public.rating_events (room_id, participant_id, at, broadcast)
         select $1, $2, now() - interval '1.5 seconds', true from generate_series(1, 2)`,
        [p.roomId, id],
      );
    }
    const tuple = async () =>
      (
        await db.sql<{ c: string; s: string; n: number }>(
          "select ctid::text as c, crowd_score::text as s, rating_count as n from public.queue_items where id = $1",
          [p.items.ann],
        )
      )[0];
    const before = await tuple();
    await rate(p.bob.user, p.items.ann, 5); // no error
    expect(await tuple()).toEqual(before); // no UPDATE, no Realtime event: the cache is stale
    expect(before).toMatchObject({ s: "2.0", n: 1 });
    expect(
      await db.sql("select score from public.song_ratings where item_id = $1 order by score", [
        p.items.ann,
      ]),
    ).toEqual([{ score: 2 }, { score: 5 }]);
    expect(
      await db.sql("select broadcast from public.rating_events where participant_id = $1", [
        p.bob.participantId,
      ]),
    ).toEqual([{ broadcast: false }]);
    for (const [user, mine] of [
      [p.bob.user, 5],
      [p.ann.user, null],
      [p.tv, null],
    ] as const) {
      expect(itemOf(await snapshot(user, p.roomId), p.items.ann)).toMatchObject({
        crowdScore: 3.5,
        ratingCount: 2,
        myRating: mine,
      });
    }
    // Once the room is under the ceiling, the next change broadcasts and the cache catches up.
    await db.sql(
      "update public.rating_events set at = now() - interval '2 seconds' where room_id = $1",
      [p.roomId],
    );
    await rate(crowd[0].user, p.items.ann, 5);
    expect(await tuple()).toMatchObject({ s: "4.0", n: 3 });
  });

  it("the ceiling counts broadcasts only: throttled votes do not hold the room back", async () => {
    const p = await party();
    await p.advance(null);
    await db.sql(
      `insert into public.rating_events (room_id, participant_id, at, broadcast)
       select $1, $2, now() - interval '1 second', false from generate_series(1, 30)`,
      [p.roomId, p.ann.participantId],
    );
    await rate(p.bob.user, p.items.ann, 4);
    expect(
      await db.sql("select crowd_score::text as s from public.queue_items where id = $1", [
        p.items.ann,
      ]),
    ).toEqual([{ s: "4.0" }]);
  });

  it("five identities flooding cannot get a sixth refused", async () => {
    const p = await party();
    const flood = await Promise.all(
      Array.from({ length: 5 }, (_, i) => joinAs(db, p.code, `F${i}`)),
    );
    const honest = await joinAs(db, p.code, "Honest");
    await p.advance(null); // Ann's plays
    await p.advance(p.items.ann); // Bob's plays; Ann's stays open
    // Each flooder makes its 3 allowed changes, across both songs, as fast as it can.
    for (const f of flood) {
      await rate(f.user, p.items.ann, 1);
      await rate(f.user, p.items.bob, 1);
      await rate(f.user, p.items.ann, 2);
    }
    await rate(honest.user, p.items.ann, 5);
    await rate(honest.user, p.items.bob, 5);
    const s = await snapshot(honest.user, p.roomId);
    expect(itemOf(s, p.items.ann)).toMatchObject({ crowdScore: 2.5, ratingCount: 6, myRating: 5 });
    expect(itemOf(s, p.items.bob)).toMatchObject({ crowdScore: 1.7, ratingCount: 6, myRating: 5 });
    const [b] = await db.sql<{ n: number }>(
      "select count(*)::int as n from public.rating_events where room_id = $1 and broadcast",
      [p.roomId],
    );
    expect(b.n).toBeLessThanOrEqual(10);
  });

  it("rating_events: no client access, not in Realtime", async () => {
    const p = await party();
    await expectError(
      db.select(p.bob.user, "select * from public.rating_events"),
      /permission denied for table rating_events/,
    );
    await expectError(
      db.select(null, "select * from public.rating_events", [], "anon"),
      /permission denied for table rating_events/,
    );
    expect(
      await db.sql(
        "select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'rating_events'",
      ),
    ).toEqual([]);
  });
});

describe("rate_song: scores", () => {
  it("re-rating replaces; aggregates are the mean to one decimal; the same score is a no-op", async () => {
    const p = await party();
    const extra = await joinAs(db, p.code, "Cat");
    await p.advance(null);
    const agg = async () =>
      (
        await db.sql<{ crowd_score: string | null; rating_count: number; updated_at: string }>(
          "select crowd_score::text, rating_count, updated_at::text from public.queue_items where id = $1",
          [p.items.ann],
        )
      )[0];
    expect(await agg()).toMatchObject({ crowd_score: null, rating_count: 0 });
    await rate(p.bob.user, p.items.ann, 4);
    await rate(p.host, p.items.ann, 5);
    expect(await agg()).toMatchObject({ crowd_score: "4.5", rating_count: 2 });
    await rate(p.bob.user, p.items.ann, 2);
    expect(await agg()).toMatchObject({ crowd_score: "3.5", rating_count: 2 });
    await rate(extra.user, p.items.ann, 5); // 2, 5, 5 = 4.0
    expect(await agg()).toMatchObject({ crowd_score: "4.0", rating_count: 3 });
    await rate(p.bob.user, p.items.ann, 1); // 1, 5, 5 = 3.67
    const before = await agg();
    expect(before).toMatchObject({ crowd_score: "3.7", rating_count: 3 });
    await rate(p.bob.user, p.items.ann, 1);
    expect(await agg()).toEqual(before); // no update at all: no Realtime event
    expect(
      await db.sql("select score from public.song_ratings where item_id = $1 order by score", [
        p.items.ann,
      ]),
    ).toEqual([{ score: 1 }, { score: 5 }, { score: 5 }]);
  });

  it("a changed score that leaves count and rounded mean alone updates song_ratings only", async () => {
    const p = await party();
    const raters = await Promise.all(
      Array.from({ length: 12 }, (_, i) => joinAs(db, p.code, `R${i}`)),
    );
    await p.advance(null);
    // Keep the room-wide limiter out of the way: this test is about the write.
    const cool = () =>
      db.sql(
        "update public.rating_events set at = now() - interval '10 seconds' where room_id = $1",
        [p.roomId],
      );
    for (const [i, r] of raters.entries()) {
      if (i % 5 === 4) await cool();
      await rate(r.user, p.items.ann, i < 9 ? 4 : 5); // 9 x 4 + 3 x 5 = 51 / 12 = 4.25
    }
    await cool();
    const stamp = async () =>
      (
        await db.sql<{ s: string; n: number; c: string }>(
          "select crowd_score::text as s, rating_count as n, ctid::text as c from public.queue_items where id = $1",
          [p.items.ann],
        )
      )[0];
    const before = await stamp();
    expect(before).toMatchObject({ s: "4.3", n: 12 });
    await rate(raters[0].user, p.items.ann, 5); // 52 / 12 = 4.33: still 4.3
    expect(await stamp()).toEqual(before); // same tuple: no UPDATE, no Realtime event
    const [mine] = await db.sql<{ score: number }>(
      "select score from public.song_ratings where item_id = $1 and participant_id = $2",
      [p.items.ann, raters[0].participantId],
    );
    expect(mine.score).toBe(5);
    expect(itemOf(await snapshot(raters[0].user, p.roomId), p.items.ann).myRating).toBe(5);
    await rate(raters[1].user, p.items.ann, 5); // 53 / 12 = 4.42: 4.4, so the item changes
    const after = await stamp();
    expect(after.s).toBe("4.4");
    expect(after.c).not.toBe(before.c);
  });

  it("room_snapshot: crowdScore and ratingCount for all, myRating per device, in queue and history", async () => {
    const p = await party();
    await p.advance(null);
    await rate(p.bob.user, p.items.ann, 2);
    await rate(p.host, p.items.ann, 5);
    for (const [user, mine] of [
      [p.bob.user, 2],
      [p.host, 5],
      [p.ann.user, null],
      [p.tv, null],
    ] as const) {
      expect(itemOf(await snapshot(user, p.roomId), p.items.ann)).toMatchObject({
        crowdScore: 3.5,
        ratingCount: 2,
        myRating: mine,
      });
    }
    const unrated = itemOf(await snapshot(p.bob.user, p.roomId), p.items.bob);
    expect(unrated).toMatchObject({ crowdScore: null, ratingCount: 0, myRating: null });
    await p.advance(p.items.ann);
    const s = await snapshot(p.bob.user, p.roomId);
    expect(s.history[0]).toMatchObject({
      id: p.items.ann,
      crowdScore: 3.5,
      ratingCount: 2,
      myRating: 2,
    });
  });

  it("removing a guest withdraws their ratings on songs still open, and recomputes those scores", async () => {
    const p = await party();
    const cat = await joinAs(db, p.code, "Cat");
    await p.advance(null); // Ann's plays
    await rate(p.bob.user, p.items.ann, 1);
    await rate(cat.user, p.items.ann, 5);
    await p.advance(p.items.ann); // Bob's plays; Ann's stays open
    await p.advance(p.items.bob); // the host's plays: Ann's closes, Bob's stays open
    await rate(cat.user, p.items.host, 2); // Cat alone on the host's song
    // Cat on a closed song (Ann's: kept) and on two open ones.
    await rate(cat.user, p.items.bob, 4);
    await rate(p.ann.user, p.items.bob, 2);
    const before = await db.sql<{ c: string }>(
      "select ctid::text as c from public.queue_items where id = $1",
      [p.items.ann],
    );
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: cat.participantId,
    });
    const s = await snapshot(p.host, p.roomId);
    expect(itemOf(s, p.items.ann)).toMatchObject({ crowdScore: 3, ratingCount: 2 }); // closed: kept
    expect(itemOf(s, p.items.bob)).toMatchObject({ crowdScore: 2, ratingCount: 1 });
    expect(itemOf(s, p.items.host)).toMatchObject({ crowdScore: null, ratingCount: 0 });
    expect(
      await db.sql("select ctid::text as c from public.queue_items where id = $1", [p.items.ann]),
    ).toEqual(before); // the closed song was not touched
    expect(
      await db.sql(
        "select item_id from public.song_ratings where participant_id = $1 order by item_id",
        [cat.participantId],
      ),
    ).toEqual([{ item_id: p.items.ann }]);
    // Every item's snapshot aggregate is exactly song_ratings'.
    const truth = await db.sql<{ id: string; mean: string | null; n: number }>(
      `select q.id, round(avg(r.score), 1)::text as mean, count(r.score)::int as n
         from public.queue_items q left join public.song_ratings r on r.item_id = q.id
        where q.room_id = $1 and q.status <> 'removed' group by q.id`,
      [p.roomId],
    );
    for (const t of truth) {
      expect(itemOf(s, t.id)).toMatchObject({
        crowdScore: t.mean === null ? null : Number(t.mean),
        ratingCount: t.n,
      });
    }
  });

  it("remove_participant keeps 0011's rules: hosts and tv only, guests only, repeats are no-ops", async () => {
    const p = await party();
    await expectError(
      db.rpc(p.ann.user, "remove_participant", {
        p_room_id: p.roomId,
        p_participant_id: p.bob.participantId,
      }),
      "not_allowed",
    );
    const [tvRow] = await db.sql<{ id: string }>(
      "select id from public.participants where room_id = $1 and role = 'tv'",
      [p.roomId],
    );
    await expectError(
      db.rpc(p.host, "remove_participant", { p_room_id: p.roomId, p_participant_id: tvRow.id }),
      "not_allowed",
    );
    await db.rpc(p.tv, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.bob.participantId,
    });
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.bob.participantId,
    });
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: crypto.randomUUID(),
    });
    expect(
      await db.sql("select status from public.queue_items where id = $1", [p.items.bob]),
    ).toEqual([{ status: "removed" }]);
  });
});

// ---------------------------------------------------------------------------
describe("0012 on a database already at 0011, with rows", () => {
  const files = migrationFiles();
  const at = files.findIndex((f) => f.startsWith("20261128140000_"));
  let old: TestDb;

  /** Apply `list` to `pg`, each file in a fresh session (as harness.ts does); returns a fresh session. */
  async function applyEach(pg: PGlite, list: string[]): Promise<PGlite> {
    for (const f of list) {
      const next = (await pg.clone()) as PGlite;
      await pg.close();
      pg = next;
      await applyFile(pg, path.join(MIGRATIONS_DIR, f));
    }
    const done = (await pg.clone()) as PGlite;
    await pg.close();
    return done;
  }

  beforeAll(async () => {
    old = new TestDb(
      await applyEach((await buildDb({ migrate: false })) as PGlite, files.slice(0, at)),
    );
  }, 60_000);
  afterAll(async () => {
    await old?.close();
  });

  it("applies over a live party; existing items get no score and count 0; rating works at once", async () => {
    expect(at).toBeGreaterThan(0);
    const v = [videoId("u"), videoId("u")];
    await insertVideos(
      old,
      v.map((id) => ({ video_id: id, raw_title: id, song: id })),
    );
    const tv = newUser();
    const [room] = await old.rpc<{ room_id: string; code: string; host_key: string }>(
      tv,
      "create_room",
      { p_theme_id: "christmas" },
    );
    await old.rpc(tv, "open_room", { p_room_id: room.room_id });
    const g = newUser();
    await old.rpc(g, "join_room", {
      p_code: room.code,
      p_display_name: "G",
      p_avatar: "star",
      p_colour: "#ff3366",
    });
    const [item] = await old.rpc<{ id: string }>(g, "add_to_queue", {
      p_room_id: room.room_id,
      p_video_id: v[0],
    });
    await old.rpc(tv, "add_to_queue", { p_room_id: room.room_id, p_video_id: v[1] });
    await old.rpcValue(tv, "advance_queue", {
      p_room_id: room.room_id,
      p_expected_item_id: null,
      p_outcome: "done",
    });

    old = new TestDb(await applyEach(old.pg as PGlite, files.slice(at)));

    expect(
      await old.sql("select crowd_score, rating_count from public.queue_items order by created_at"),
    ).toEqual([
      { crowd_score: null, rating_count: 0 },
      { crowd_score: null, rating_count: 0 },
    ]);
    await old.rpc(tv, "send_reaction", { p_room_id: room.room_id, p_emoji: "👏" });
    const [h] = await old.rpc<{ ok: boolean }>(newUser(), "claim_host", {
      p_code: room.code,
      p_host_key: room.host_key,
      p_display_name: "H",
      p_avatar: "star",
      p_colour: "#ff3366",
    });
    void h;
    const host = (
      await old.sql<{ user_id: string }>(
        "select user_id from public.participants where role = 'host'",
      )
    )[0].user_id;
    await old.rpc(host, "rate_song", { p_item_id: item.id, p_score: 4 });
    const s = (await old.rpcValue<Snapshot>(host, "room_snapshot", { p_room_id: room.room_id }))!;
    expect(itemOf(s, item.id)).toMatchObject({ crowdScore: 4, ratingCount: 1, myRating: 4 });
  }, 60_000);

  it("its down refuses to run while 0013 is applied (roll back 0013 first)", async () => {
    const scratch = (await (await buildDb()).clone()) as PGlite;
    try {
      await expect(
        applyFile(
          scratch,
          path.join(ROLLBACKS_DIR, "20261128140000_reactions_and_ratings.down.sql"),
        ),
      ).rejects.toThrow(/roll back 0013/);
      const check = new TestDb(scratch);
      expect(await check.sql("select to_regclass('public.reactions')::text as t")).toEqual([
        { t: "reactions" },
      ]);
    } finally {
      await scratch.close();
    }
  }, 60_000);

  it("refuses to run when the reserved crowd_score column has values (nothing rewritten silently)", async () => {
    const scratch = new TestDb(
      await applyEach(
        (await (await buildDb({ migrate: false })).clone()) as PGlite,
        files.slice(0, at),
      ),
    );
    try {
      const v = videoId("u");
      await insertVideos(scratch, [{ video_id: v, raw_title: v, song: v }]);
      const tv = newUser();
      const [room] = await scratch.rpc<{ room_id: string }>(tv, "create_room", {
        p_theme_id: "christmas",
      });
      await scratch.rpc(tv, "add_to_queue", { p_room_id: room.room_id, p_video_id: v });
      await scratch.sql("update public.queue_items set crowd_score = 80");
      const again = (await scratch.pg.clone()) as PGlite;
      try {
        await expect(applyFile(again, path.join(MIGRATIONS_DIR, files[at]))).rejects.toThrow(
          /crowd_score has values/,
        );
        // The failed apply left that database exactly as it was.
        const check = new TestDb(again);
        expect(await check.sql("select crowd_score from public.queue_items")).toEqual([
          { crowd_score: 80 },
        ]);
        expect(await check.sql("select to_regclass('public.reactions')::text as t")).toEqual([
          { t: null },
        ]);
      } finally {
        await again.close();
      }
    } finally {
      await scratch.close();
    }
  }, 60_000);
});
