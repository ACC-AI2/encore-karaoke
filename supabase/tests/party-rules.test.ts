// @vitest-environment node
/**
 * Migration 0015: the singer as a participant (who may remove, who can't rate),
 * `special` stamped at insert, snapshot fields (finishedAt, ratingOpen,
 * singerParticipantId, special, reactionCounts, hostKeyRotatedAt), host key
 * rotation, demotion and removal, claims serialised with rotation, name rules
 * (hidden characters, blank names, marker names; parity with
 * src/lib/room/name-rules.ts over one shared table and every BMP code point), the
 * idle-room sweep, per-song reaction counts, 0015 over a live party, and its down.
 */
import path from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as rules from "../../src/lib/room/name-rules";
import cases from "./name-cases.json";
import {
  ageRoom,
  applyFile,
  buildDb,
  claimHost,
  expectError,
  freshDb,
  hostAs,
  insertVideos,
  joinAs,
  joinRoom,
  makeRoom,
  migrationFiles,
  MIGRATIONS_DIR,
  newUser,
  PROFILE,
  ROLLBACKS_DIR,
  TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];
beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 6; i++) vids.push(videoId("p"));
  await insertVideos(
    db,
    vids.map((v, i) => ({ video_id: v, raw_title: `Song ${i}`, song: `Song ${i}` })),
  );
}, 30_000);
afterAll(async () => {
  await db?.close();
});

type Item = {
  id: string;
  singer_name: string;
  singer_participant_id: string | null;
  participant_id: string;
  special: string | null;
};
const add = async (
  user: string,
  roomId: string,
  video: string,
  extra: Record<string, unknown> = {},
) =>
  (await db.rpc<Item>(user, "add_to_queue", { p_room_id: roomId, p_video_id: video, ...extra }))[0];

async function party() {
  const room = await makeRoom(db, { open: true });
  const host = await hostAs(db, room.code, room.hostKey);
  const nok = await joinAs(db, room.code, "Nok");
  const ploy = await joinAs(db, room.code, "Ploy");
  return { ...room, host, nok, ploy };
}

type SnapItem = {
  id: string;
  finishedAt: string | null;
  ratingOpen: boolean;
  singerParticipantId: string | null;
  special: string | null;
  reactionCounts?: Record<string, number>;
};
const snap = async (user: string, roomId: string) =>
  (await db.rpcValue<{
    room: { hostKeyRotatedAt: string | null };
    queue: SnapItem[];
    history: SnapItem[];
  }>(user, "room_snapshot", {
    p_room_id: roomId,
  }))!;
const advance = (tv: string, roomId: string, expected: string | null) =>
  db.rpcValue(tv, "advance_queue", {
    p_room_id: roomId,
    p_expected_item_id: expected,
    p_outcome: "done",
  });

describe("a song for someone in the room", () => {
  it("the host queues for a guest: who is recorded, their name is used unless another is given", async () => {
    const p = await party();
    const item = await add(p.host, p.roomId, vids[0], {
      p_singer_participant_id: p.nok.participantId,
    });
    expect(item).toMatchObject({ singer_name: "Nok", singer_participant_id: p.nok.participantId });
    expect(item.id).toMatch(/^[0-9a-f-]{36}$/);
    const named = await add(p.tv, p.roomId, vids[1], {
      p_singer_participant_id: p.nok.participantId,
      p_singer_name: "Nok & Ploy",
    });
    expect(named).toMatchObject({
      singer_name: "Nok & Ploy",
      singer_participant_id: p.nok.participantId,
    });
    expect(
      (await add(p.host, p.roomId, vids[2], { p_singer_name: "Grandma" })).singer_participant_id,
    ).toBeNull();
  });

  it("refuses a guest naming a singer, and a singer not in this room or removed", async () => {
    const p = await party();
    await expectError(
      add(p.nok.user, p.roomId, vids[0], { p_singer_participant_id: p.ploy.participantId }),
      "not_allowed",
    );
    const other = await party();
    await expectError(
      add(p.host, p.roomId, vids[0], { p_singer_participant_id: other.nok.participantId }),
      "not_allowed",
    );
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.ploy.participantId,
    });
    await expectError(
      add(p.host, p.roomId, vids[0], { p_singer_participant_id: p.ploy.participantId }),
      "not_allowed",
    );
  });

  it("the singer may remove it; another guest may not", async () => {
    const p = await party();
    const item = await add(p.host, p.roomId, vids[0], {
      p_singer_participant_id: p.nok.participantId,
    });
    await expectError(
      db.rpc(p.ploy.user, "remove_queue_item", { p_item_id: item.id }),
      "not_allowed",
    );
    await db.rpc(p.nok.user, "remove_queue_item", { p_item_id: item.id });
    expect(await db.sql("select status from public.queue_items where id = $1", [item.id])).toEqual([
      { status: "removed" },
    ]);
  });

  it("the singer can't rate it (nor the adder, nor the tv); others can; ratingOpen says the same", async () => {
    const p = await party();
    const item = await add(p.host, p.roomId, vids[0], {
      p_singer_participant_id: p.nok.participantId,
    });
    await advance(p.tv, p.roomId, null);
    await expectError(
      db.rpc(p.nok.user, "rate_song", { p_item_id: item.id, p_score: 5 }),
      "rating_closed",
    );
    await expectError(
      db.rpc(p.host, "rate_song", { p_item_id: item.id, p_score: 5 }),
      "rating_closed",
    );
    await expectError(
      db.rpc(p.tv, "rate_song", { p_item_id: item.id, p_score: 5 }),
      "rating_closed",
    );
    await db.rpc(p.ploy.user, "rate_song", { p_item_id: item.id, p_score: 4 });
    const open = async (user: string) =>
      (await snap(user, p.roomId)).queue.find((i) => i.id === item.id)!.ratingOpen;
    expect([
      await open(p.nok.user),
      await open(p.host),
      await open(p.tv),
      await open(p.ploy.user),
    ]).toEqual([false, false, false, true]);
    expect((await snap(p.ploy.user, p.roomId)).queue[0].singerParticipantId).toBe(
      p.nok.participantId,
    );
  });
});

describe("0014's rules survive 0015's new add_to_queue", () => {
  it("a library song in a room whose tv isn't trusted: still tv_not_trusted; trusted: queued, for a singer too", async () => {
    const id = "file:partyrulesaaaaaa".slice(0, 21);
    await db.sql(
      `insert into public.catalogue_videos (video_id, channel_id, raw_title, song, source)
       values ($1, 'encore-library', 'A - B', 'B', 'library') on conflict do nothing`,
      [id],
    );
    const p = await party();
    await expectError(add(p.nok.user, p.roomId, id), "tv_not_trusted");
    await expectError(
      add(p.host, p.roomId, id, { p_singer_participant_id: p.nok.participantId }),
      "tv_not_trusted",
    );
    await db.sql("insert into public.trusted_tv_devices (user_id, label) values ($1, 'TV')", [
      p.tv,
    ]);
    expect(
      (await add(p.host, p.roomId, id, { p_singer_participant_id: p.nok.participantId }))
        .singer_participant_id,
    ).toBe(p.nok.participantId);
    // The other 0014-and-earlier rules: locked rooms, hidden songs, the per-guest cap.
    await db.rpc(p.host, "set_locked", { p_room_id: p.roomId, p_locked: true });
    await expectError(add(p.ploy.user, p.roomId, vids[3]), "room_locked");
  });
});

describe("snapshot fields", () => {
  it("finishedAt for finished items, ratingOpen closing with the window, reactionCounts on finished items only", async () => {
    const p = await party();
    const a = await add(p.nok.user, p.roomId, vids[0]);
    const b = await add(p.ploy.user, p.roomId, vids[1]);
    await advance(p.tv, p.roomId, null);
    for (const e of ["👏", "👏", "🔥"])
      await db.rpc(p.host, "send_reaction", { p_room_id: p.roomId, p_emoji: e });
    await db.sql("delete from public.reactions"); // swept: the counts stay
    let s = await snap(p.ploy.user, p.roomId);
    expect(s.queue[0]).toMatchObject({ id: a.id, finishedAt: null, ratingOpen: true });
    expect(s.queue[0].reactionCounts).toBeUndefined();
    await advance(p.tv, p.roomId, a.id); // b plays: a stays rateable until b finishes
    s = await snap(p.ploy.user, p.roomId);
    const done = s.history.find((i) => i.id === a.id)!;
    expect(done.finishedAt).toBeTruthy();
    expect(done.ratingOpen).toBe(true);
    expect(done.reactionCounts).toEqual({ "👏": 2, "🔥": 1, "😍": 0, "😂": 0, "🎉": 0, "🙌": 0 });
    await advance(p.tv, p.roomId, b.id);
    s = await snap(p.ploy.user, p.roomId);
    expect(s.history.find((i) => i.id === a.id)!.ratingOpen).toBe(false);
    expect(s.history.find((i) => i.id === b.id)!.reactionCounts).toEqual({
      "👏": 0,
      "🔥": 0,
      "😍": 0,
      "😂": 0,
      "🎉": 0,
      "🙌": 0,
    });
  });

  it("queue_item_reactions: service-only, gone with its item", async () => {
    const [t] = await db.sql<Record<string, boolean>>(
      `select relrowsecurity as rls,
              has_table_privilege('authenticated', 'public.queue_item_reactions', 'select') as auth,
              has_table_privilege('anon', 'public.queue_item_reactions', 'select') as anon
         from pg_class where oid = 'public.queue_item_reactions'::regclass`,
    );
    expect(t).toEqual({ rls: true, auth: false, anon: false });
    expect(
      await db.sql("select 1 from pg_publication_tables where tablename = 'queue_item_reactions'"),
    ).toEqual([]);
  });
});

const pid = async (roomId: string, user: string) =>
  (
    await db.sql<{ id: string }>(
      "select id from public.participants where room_id = $1 and user_id = $2",
      [roomId, user],
    )
  )[0].id;
const role = async (id: string) =>
  (await db.sql<{ role: string }>("select role from public.participants where id = $1", [id]))[0]
    .role;

describe("special songs: stamped at insert, never from a name", () => {
  it("the host or tv asks: everyone and closing_carol get the server's names; midnight keeps the singer", async () => {
    const p = await party();
    expect(await add(p.host, p.roomId, vids[0], { p_special: "everyone" })).toMatchObject({
      singer_name: "Everyone",
      special: "everyone",
    });
    expect(await add(p.tv, p.roomId, vids[1], { p_special: "closing_carol" })).toMatchObject({
      singer_name: "Everyone, last song",
      special: "closing_carol",
    });
    expect(
      await add(p.host, p.roomId, vids[2], {
        p_special: "midnight",
        p_singer_participant_id: p.nok.participantId,
      }),
    ).toMatchObject({
      singer_name: "Nok",
      special: "midnight",
      singer_participant_id: p.nok.participantId,
    });
    expect(
      await add(p.host, p.roomId, vids[3], { p_special: "midnight", p_singer_name: "Grandma" }),
    ).toMatchObject({ singer_name: "Grandma", special: "midnight" });
    const s = await snap(p.ploy.user, p.roomId);
    expect(s.queue.map((i) => i.special)).toEqual([
      "everyone",
      "closing_carol",
      "midnight",
      "midnight",
    ]);
  });

  it("refused: a guest asking, an everyone song with a singer, an unknown kind", async () => {
    const p = await party();
    await expectError(add(p.nok.user, p.roomId, vids[0], { p_special: "midnight" }), "not_allowed");
    await expectError(
      add(p.host, p.roomId, vids[0], { p_special: "closing_carol", p_singer_name: "Nok" }),
      "not_allowed",
    );
    await expectError(
      add(p.host, p.roomId, vids[0], {
        p_special: "everyone",
        p_singer_participant_id: p.nok.participantId,
      }),
      "not_allowed",
    );
    await expectError(add(p.host, p.roomId, vids[0], { p_special: "carol" }), "unknown");
  });

  it("a name never makes a song special, whoever queues it", async () => {
    const p = await party();
    for (const [user, name] of [
      [p.host, "Everyone, last song"],
      [p.tv, "Everyone"],
      [p.host, "Nok (midnight)"],
    ] as const)
      expect((await add(user, p.roomId, vids[0], { p_singer_name: name })).special).toBeNull();
    // A guest who got a marker-looking name in (stored before 0015): their own song, plain.
    await db.sql("update public.participants set display_name = $2 where id = $1", [
      p.nok.participantId,
      "Every️one, last song",
    ]);
    expect((await add(p.nok.user, p.roomId, vids[1])).special).toBeNull();
  });
});

describe("a singer name taken from a guest's display name is never a marker", () => {
  it("the host queuing for a guest whose stored name is reserved-looking: invalid_name; for a host named so: fine", async () => {
    const p = await party();
    await db.sql("update public.participants set display_name = $2 where id = $1", [
      p.nok.participantId,
      "Every️one, last song", // found in review: a variation selector inside
    ]);
    await expectError(
      add(p.host, p.roomId, vids[0], { p_singer_participant_id: p.nok.participantId }),
      "invalid_name",
    );
    await expectError(
      add(p.tv, p.roomId, vids[0], { p_singer_participant_id: p.nok.participantId }),
      "invalid_name",
    );
    // With a name typed for them, or as the guest's own song: fine.
    expect(
      (
        await add(p.host, p.roomId, vids[0], {
          p_singer_participant_id: p.nok.participantId,
          p_singer_name: "Nok",
        })
      ).singer_name,
    ).toBe("Nok");
    const second = newUser();
    await claimHost(db, second, {
      p_code: p.code,
      p_host_key: p.hostKey,
      p_display_name: "Everyone",
      ...PROFILE,
    });
    expect(
      (
        await add(p.host, p.roomId, vids[1], {
          p_singer_participant_id: await pid(p.roomId, second),
        })
      ).singer_name,
    ).toBe("Everyone");
  });
});

describe("host keys", () => {
  const claim = (user: string, code: string, key: string, name = "Second") =>
    claimHost(db, user, { p_code: code, p_host_key: key, p_display_name: name, ...PROFILE });
  const rotatedAt = async (roomId: string) =>
    (
      await db.sql<{ t: string | null }>(
        "select host_key_rotated_at::text as t from public.rooms where id = $1",
        [roomId],
      )
    )[0].t;

  it("rotate_host_key: tv and host only; the old key is refused; the tv learns of it and reads the new one", async () => {
    const p = await party();
    expect((await snap(p.tv, p.roomId)).room.hostKeyRotatedAt).toBeNull();
    await expectError(
      db.rpc(p.nok.user, "rotate_host_key", { p_room_id: p.roomId }),
      "not_allowed",
    );
    const fresh = await db.rpcValue<string>(p.host, "rotate_host_key", { p_room_id: p.roomId });
    expect(fresh).toMatch(/^[0-9a-f]{64}$/);
    expect(fresh).not.toBe(p.hostKey);
    expect(await claim(newUser(), p.code, p.hostKey)).toMatchObject({
      ok: false,
      error: "bad_host_key",
    });
    expect((await claim(newUser(), p.code, fresh!)).ok).toBe(true);
    const stamp = (await snap(p.tv, p.roomId)).room.hostKeyRotatedAt;
    expect(stamp).toBeTruthy();
    expect(stamp).toBe((await snap(p.nok.user, p.roomId)).room.hostKeyRotatedAt);
    expect(await db.rpcValue(p.tv, "get_host_key", { p_room_id: p.roomId })).toBe(fresh);
    await expectError(db.rpc(p.host, "get_host_key", { p_room_id: p.roomId }), "not_allowed");
    // rooms is in the Realtime publication: the stamp rides on the rooms row.
    expect(
      await db.sql(
        "select 1 as ok from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'rooms'",
      ),
    ).toEqual([{ ok: 1 }]);
  });

  it("demote_host: only the tv demotes another host; a host steps down only themselves, never as the last", async () => {
    const p = await party();
    const hostPid = await pid(p.roomId, p.host);
    const tvPid = await pid(p.roomId, p.tv);
    const second = newUser();
    await claim(second, p.code, p.hostKey);
    const secondPid = await pid(p.roomId, second);

    // A host demoting another host: refused (and can't then remove them either).
    await expectError(
      db.rpc(p.host, "demote_host", { p_room_id: p.roomId, p_participant_id: secondPid }),
      "not_allowed",
    );
    await expectError(
      db.rpc(p.host, "remove_participant", { p_room_id: p.roomId, p_participant_id: secondPid }),
      "not_allowed",
    );
    expect(await role(secondPid)).toBe("host");
    // Nobody demotes the tv; guests demote nobody; a guest target is a no-op.
    await expectError(
      db.rpc(p.host, "demote_host", { p_room_id: p.roomId, p_participant_id: tvPid }),
      "not_allowed",
    );
    await expectError(
      db.rpc(p.nok.user, "demote_host", { p_room_id: p.roomId, p_participant_id: hostPid }),
      "not_allowed",
    );
    await db.rpc(p.tv, "demote_host", {
      p_room_id: p.roomId,
      p_participant_id: p.nok.participantId,
    });
    expect(await role(p.nok.participantId)).toBe("guest");

    // Stepping down with another host there: fine, and the key rotates.
    await db.rpc(p.host, "demote_host", { p_room_id: p.roomId, p_participant_id: hostPid });
    expect(await role(hostPid)).toBe("guest");
    expect(await rotatedAt(p.roomId)).toBeTruthy();
    expect(await claim(p.host, p.code, p.hostKey)).toMatchObject({
      ok: false,
      error: "bad_host_key",
    });
    // The last host can't step down by themselves...
    await expectError(
      db.rpc(second, "demote_host", { p_room_id: p.roomId, p_participant_id: secondPid }),
      "not_allowed",
    );
    // ...the tv can, and can always hand out a new key.
    await db.rpc(p.tv, "demote_host", { p_room_id: p.roomId, p_participant_id: secondPid });
    expect(await role(secondPid)).toBe("guest");
    await expectError(db.rpc(second, "skip_song", { p_room_id: p.roomId }), "not_allowed");
    const reissued = await db.rpcValue<string>(p.tv, "get_host_key", { p_room_id: p.roomId });
    expect((await claim(newUser(), p.code, reissued!)).ok).toBe(true);
  });

  it("claim_host and claim_tv take the room row before checking the key", async () => {
    // PGlite runs one session, so the race itself can't be staged here. What makes it
    // safe: rotate_host_key and demote_host hold the rooms row FOR UPDATE (enter_room)
    // while they change the key; a claim takes FOR NO KEY UPDATE on it before
    // host_key_matches, so it waits and then sees the new key.
    for (const fn of ["claim_host(text,text,text,text,text)", "claim_tv(text,text)"]) {
      const [row] = await db.sql<{ d: string }>(
        `select pg_get_functiondef('public.${fn}'::regprocedure) as d`,
      );
      const lock = row.d.indexOf("for no key update");
      expect(lock, fn).toBeGreaterThan(0);
      expect(lock, fn).toBeLessThan(row.d.indexOf("host_key_matches"));
    }
  });
});

describe("remove_participant (0015)", () => {
  it("hosts and the tv remove guests; only the tv removes a host; nobody removes the tv", async () => {
    const p = await party();
    const second = newUser();
    await claimHost(db, second, {
      p_code: p.code,
      p_host_key: p.hostKey,
      p_display_name: "Second",
      ...PROFILE,
    });
    const secondPid = await pid(p.roomId, second);
    await expectError(
      db.rpc(p.host, "remove_participant", { p_room_id: p.roomId, p_participant_id: secondPid }),
      "not_allowed",
    );
    await expectError(
      db.rpc(p.tv, "remove_participant", {
        p_room_id: p.roomId,
        p_participant_id: await pid(p.roomId, p.tv),
      }),
      "not_allowed",
    );
    // Removing a guest doesn't rotate the key.
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.ploy.participantId,
    });
    expect((await snap(p.tv, p.roomId)).room.hostKeyRotatedAt).toBeNull();
    await db.rpc(p.tv, "remove_participant", { p_room_id: p.roomId, p_participant_id: secondPid });
    // Removing a host does: the key they held is refused from a fresh session.
    expect((await snap(p.tv, p.roomId)).room.hostKeyRotatedAt).toBeTruthy();
    expect(
      await claimHost(db, newUser(), {
        p_code: p.code,
        p_host_key: p.hostKey,
        p_display_name: "Back",
        ...PROFILE,
      }),
    ).toMatchObject({ ok: false, error: "bad_host_key" });
    expect(
      (await db.sql("select removed_at from public.participants where id = $1", [secondPid]))[0],
    ).not.toEqual({ removed_at: null });
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.ploy.participantId,
    });
  });

  it("a removed guest's waiting songs go, and so do the waiting songs queued for them; playing ones stay", async () => {
    const p = await party();
    const playing = await add(p.host, p.roomId, vids[0], {
      p_singer_participant_id: p.nok.participantId,
    });
    await advance(p.tv, p.roomId, null);
    const own = await add(p.nok.user, p.roomId, vids[1]);
    const forThem = await add(p.host, p.roomId, vids[2], {
      p_singer_participant_id: p.nok.participantId,
    });
    const other = await add(p.host, p.roomId, vids[3]);
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.nok.participantId,
    });
    const status = Object.fromEntries(
      (
        await db.sql<{ id: string; status: string }>(
          "select id, status from public.queue_items where room_id = $1",
          [p.roomId],
        )
      ).map((r) => [r.id, r.status]),
    );
    expect([status[playing.id], status[own.id], status[forThem.id], status[other.id]]).toEqual([
      "playing",
      "removed",
      "removed",
      "queued",
    ]);
  });
});

const join = (code: string, name: string, user = newUser()) =>
  joinRoom(db, user, { p_code: code, p_display_name: name, ...PROFILE });

describe("names given now", () => {
  it("the shared table: name_unfit, reserved_name and fold_name agree with name-rules.ts and the expected answer", async () => {
    const names = cases.map((c) => c.name);
    // By position, not by the name read back: a text decoder drops a leading BOM.
    const rows = await db.sql<{ unfit: boolean; reserved: boolean; fold: string }>(
      `select private.name_unfit(private.clean_name(n)) as unfit,
              private.reserved_name(n) as reserved, private.fold_name(n) as fold
         from unnest($1::text[]) with ordinality as t(n, i) order by i`,
      [names],
    );
    for (const [k, c] of cases.entries()) {
      const r = rows[k];
      const label = JSON.stringify(c.name);
      expect([label, r.unfit, rules.nameUnfit(rules.cleanName(c.name))]).toEqual([
        label,
        c.unfit,
        c.unfit,
      ]);
      expect([label, r.reserved, rules.isReservedName(c.name)]).toEqual([
        label,
        c.reserved,
        c.reserved,
      ]);
      expect([label, r.fold]).toEqual([label, rules.foldName(c.name)]);
      if ("fold" in c) expect([label, r.fold]).toEqual([label, c.fold]);
    }
  });

  it("every BMP code point, and the astral ranges the rules name: SQL and TS agree", async () => {
    const chars: string[] = [];
    for (let c = 1; c <= 0xffff; c++)
      if (c < 0xd800 || c > 0xdfff) chars.push(String.fromCodePoint(c));
    for (const [a, b] of [
      [0xe0000, 0xe007f],
      [0xe0100, 0xe01ef],
      [0x1f3f4, 0x1f3f4],
      [0x1f9d1, 0x1f9d1],
      [0x10000, 0x10010],
    ])
      for (let c = a; c <= b; c++) chars.push(String.fromCodePoint(c));
    // In a name ("a" + c + "b"), so trimming and folding see the character inside a word.
    const rows = await db.sql<{ n: string; h: boolean; b: boolean; f: string }>(
      `select n, private.has_invisible(n) as h, private.is_blank_name(c) as b, private.fold_name(n) as f
         from unnest($1::text[]) with ordinality as t(c, i), lateral (select 'a' || c || 'b' as n) x
        order by i`,
      [chars],
    );
    const bad: string[] = [];
    rows.forEach((r, k) => {
      const c = chars[k];
      const hex = c.codePointAt(0)!.toString(16);
      if (r.h !== rules.hasInvisible(r.n)) bad.push(`has_invisible U+${hex}`);
      if (r.b !== rules.isBlankName(c)) bad.push(`is_blank_name U+${hex}`);
      if (r.f !== rules.foldName(r.n))
        bad.push(
          `fold_name U+${hex}: ${JSON.stringify(r.f)} vs ${JSON.stringify(rules.foldName(r.n))}`,
        );
    });
    expect(bad.slice(0, 20)).toEqual([]);
  }, 120_000);

  it.each([
    ["an emoji with a zero-width joiner", "Mia \u{1f9d1}‍\u{1f3a4}"],
    ["a family emoji", "\u{1f468}‍\u{1f469}‍\u{1f467} Fam"],
    ["a rainbow flag (variation selector and joiner)", "Ann \u{1f3f3}️‍\u{1f308}"],
    [
      "the England flag (tag characters)",
      "Ed \u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}",
    ],
    ["a Persian name with a zero-width non-joiner", "فاطمه‌زهرا"],
  ])("joins with %s", async (_label, name) => {
    const room = await makeRoom(db, { open: true });
    expect((await join(room.code, name)).ok).toBe(true);
  });

  it.each([
    ["zero-width space", "No​k"],
    ["right-to-left override", "Nok‮"],
    ["soft hyphen", "No­k"],
    ["BOM", "﻿Nok"],
    ["C1 control", "Nok\u0090"],
    ["Hangul filler", "ㅤ"],
    ["Hangul filler in a name", "Nokㅤ"],
    ["Hangul choseong/jungseong fillers", "ᅟᅠ"],
    ["Arabic letter mark", "Nok؜"],
    ["Mongolian vowel separator", "Nok᠎"],
    ["a lone tag character", "Nok\u{e0041}"],
    ["nothing but a joiner", "‍"],
    ["nothing but a variation selector", "️"],
    ["nothing but combining marks", "́́"],
  ])("refuses a display name with %s", async (_label, name) => {
    const room = await makeRoom(db, { open: true });
    expect(await join(room.code, name)).toMatchObject({ ok: false, error: "invalid_name" });
  });

  it("a typed singer name: the same rules (emoji joiners fine, hidden characters not)", async () => {
    const p = await party();
    expect(
      (await add(p.host, p.roomId, vids[0], { p_singer_name: "Mia \u{1f9d1}‍\u{1f3a4}" }))
        .singer_name,
    ).toBe("Mia \u{1f9d1}‍\u{1f3a4}");
    await expectError(
      add(p.host, p.roomId, vids[1], { p_singer_name: "Gran​dma" }),
      "invalid_name",
    );
    await expectError(add(p.host, p.roomId, vids[1], { p_singer_name: "ㅤ" }), "invalid_name");
  });

  it("stored names are never re-checked: a guest whose name has a hidden character still queues", async () => {
    const p = await party();
    await db.sql("update public.participants set display_name = $2 where id = $1", [
      p.nok.participantId,
      "No​k",
    ]);
    expect((await add(p.nok.user, p.roomId, vids[0])).singer_name).toBe("No​k");
    await db.sql("update public.participants set display_name = 'Everyone' where id = $1", [
      p.ploy.participantId,
    ]);
    expect((await add(p.ploy.user, p.roomId, vids[1])).singer_name).toBe("Everyone");
  });

  it.each([
    ["Everyone"],
    ["  ÉVERYONE  "],
    ["everyone, last song"],
    ["Every️one, last song"],
    ["Everyone!"],
    ["Ann (midnight)"],
    ["ann ( MIDNIGHT )"],
  ])("a guest can't take the marker name %j", async (name) => {
    const room = await makeRoom(db, { open: true });
    expect(await join(room.code, name)).toMatchObject({ ok: false, error: "invalid_name" });
  });

  it("names that only look close are fine; hosts and the tv may use markers", async () => {
    const room = await makeRoom(db, { open: true });
    for (const name of ["Everyoneelse", "Midnight", "Everly (mid)"])
      expect((await join(room.code, name)).ok, name).toBe(true);
    const host = newUser();
    expect(
      (
        await claimHost(db, host, {
          p_code: room.code,
          p_host_key: room.hostKey,
          p_display_name: "Everyone",
          ...PROFILE,
        })
      ).ok,
    ).toBe(true);
    expect((await join(room.code, "Everyone", host)).ok).toBe(true);
    expect(
      (await add(host, room.roomId, vids[0], { p_singer_name: "Everyone, last song" })).singer_name,
    ).toBe("Everyone, last song");
  });
});

describe("ratingOpen in the snapshot: the cheap path agrees with rate_song", () => {
  it("an old song stays open while the song after it, started inside its 10 minutes, still plays", async () => {
    const p = await party();
    const a = await add(p.nok.user, p.roomId, vids[0]);
    const b = await add(p.nok.user, p.roomId, vids[1]);
    await advance(p.tv, p.roomId, null);
    await advance(p.tv, p.roomId, a.id); // b plays
    // a ended 15 minutes ago; b started 14 minutes ago (inside a's window) and plays on.
    await db.sql(
      `update public.queue_items set ended_at = now() - interval '15 minutes' where id = $1`,
      [a.id],
    );
    await db.sql(
      `update public.queue_items set started_at = now() - interval '14 minutes' where id = $1`,
      [b.id],
    );
    const open = async () =>
      (await snap(p.ploy.user, p.roomId)).history.find((i) => i.id === a.id)!.ratingOpen;
    expect(await open()).toBe(true);
    await db.rpc(p.ploy.user, "rate_song", { p_item_id: a.id, p_score: 4 }); // and rate_song agrees
    // b started 12 minutes after a ended: a's window had closed.
    await db.sql(
      `update public.queue_items set started_at = now() - interval '3 minutes' where id = $1`,
      [b.id],
    );
    expect(await open()).toBe(false);
    await expectError(
      db.rpc(p.ploy.user, "rate_song", { p_item_id: a.id, p_score: 5 }),
      "rating_closed",
    );
  });
});

describe("admin_sweep_idle_rooms", () => {
  it("ends rooms idle past 12 hours; service_role only", async () => {
    const a = await makeRoom(db);
    const b = await makeRoom(db, { open: true });
    const fresh = await makeRoom(db, { open: true });
    await ageRoom(db, a.roomId, 13);
    await ageRoom(db, b.roomId, 30);
    const n = await db.rpcValue<number>(null, "admin_sweep_idle_rooms", {}, "service_role");
    expect(n).toBeGreaterThanOrEqual(2);
    expect(
      await db.sql("select id, status from public.rooms where id = any($1) order by status, id", [
        [a.roomId, b.roomId, fresh.roomId],
      ]),
    ).toEqual(
      expect.arrayContaining([
        { id: a.roomId, status: "ended" },
        { id: b.roomId, status: "ended" },
        { id: fresh.roomId, status: "open" },
      ]),
    );
    await expectError(db.rpc(newUser(), "admin_sweep_idle_rooms", {}), /permission denied/);
  });
});

describe("0015 on a database already at 0014, with a live party; and its down", () => {
  it("applies over a party with a ZWJ-emoji guest and a reserved-looking guest: they still queue, rate and react; the down refuses while 0015's data exists", async () => {
    const files = migrationFiles();
    const at = files.findIndex((f) => f.startsWith("20261129110000_"));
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
    const v = [videoId("u"), videoId("u"), videoId("u"), videoId("u"), videoId("u")];
    await insertVideos(
      old,
      v.map((x) => ({ video_id: x, raw_title: x, song: x })),
    );
    const room = await makeRoom(old, { open: true });
    // Joined under 0014's rules: neither name is refused there.
    const mia = await joinAs(old, room.code, "Mia \u{1f9d1}‍\u{1f3a4}");
    const carol = await joinAs(old, room.code, "Every️one, last song");
    const plain = await joinAs(old, room.code, "G");
    await old.rpc(plain.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: v[0] });
    await old.rpc(plain.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: v[1] });
    await old.rpc(room.tv, "advance_queue", {
      p_room_id: room.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    const before = await old.sql(
      "select video_id, status, position, singer_name from public.queue_items order by position",
    );

    await applyFile(old.pg, path.join(MIGRATIONS_DIR, files[at]));
    old = await reopen(old.pg as PGlite);
    try {
      expect(
        await old.sql(
          "select video_id, status, position, singer_name from public.queue_items order by position",
        ),
      ).toEqual(before);
      // Both guests carry on: queue (two- and three-argument calls), rate, react.
      const [m] = await old.rpc<Item>(mia.user, "add_to_queue", {
        p_room_id: room.roomId,
        p_video_id: v[2],
      });
      expect(m).toMatchObject({ singer_name: "Mia \u{1f9d1}‍\u{1f3a4}", special: null });
      const [c] = await old.rpc<Item>(carol.user, "add_to_queue", {
        p_room_id: room.roomId,
        p_video_id: v[3],
        p_singer_name: null,
      });
      expect(c).toMatchObject({ singer_name: "Every️one, last song", special: null });
      const playing = (
        await old.sql<{ id: string }>("select id from public.queue_items where status = 'playing'")
      )[0].id;
      await old.rpc(mia.user, "rate_song", { p_item_id: playing, p_score: 5 });
      await old.rpc(carol.user, "rate_song", { p_item_id: playing, p_score: 4 });
      await old.rpc(mia.user, "send_reaction", { p_room_id: room.roomId, p_emoji: "🎉" });
      await old.rpc(carol.user, "send_reaction", { p_room_id: room.roomId, p_emoji: "👏" });
      // And they can join again under the same names (a reload, a second device).
      expect(
        (
          await joinRoom(old, mia.user, {
            p_code: room.code,
            p_display_name: "Mia \u{1f9d1}‍\u{1f3a4}",
            ...PROFILE,
          })
        ).ok,
      ).toBe(true);
      const s = await old.rpcValue<{ queue: SnapItem[]; room: { hostKeyRotatedAt: null } }>(
        plain.user,
        "room_snapshot",
        { p_room_id: room.roomId },
      );
      expect(s!.queue.map((i) => [i.singerParticipantId, i.special])).toEqual(
        s!.queue.map(() => [null, null]),
      );
      expect(s!.room.hostKeyRotatedAt).toBeNull();

      // Its down: refused while 0015's data exists (here: reaction counts)...
      const down = path.join(ROLLBACKS_DIR, files[at].replace(".sql", ".down.sql"));
      await expect(applyFile(old.pg, down)).rejects.toThrow(
        /0015 data would be lost: 2 reaction counts/,
      );
      old = await reopen(old.pg as PGlite);
      expect(await old.sql("select to_regclass('public.queue_item_reactions') as t")).toEqual([
        { t: "queue_item_reactions" },
      ]);
      // ...and runs when told to discard it.
      await old.sql("set encore.down_discards_data = 'yes'");
      await applyFile(old.pg, down);
      old = await reopen(old.pg as PGlite);
      expect(
        await old.sql(
          `select to_regclass('public.queue_item_reactions') as t,
                  to_regprocedure('public.add_to_queue(uuid, text, text)') is not null as three,
                  to_regprocedure('public.add_to_queue(uuid, text, text, uuid, text)') as five,
                  to_regprocedure('public.rotate_host_key(uuid)') as rot,
                  (select count(*)::int from information_schema.columns
                    where (table_name, column_name) in (('queue_items', 'special'),
                      ('rooms', 'host_key_rotated_at'), ('catalogue_videos', 'recheck_missing_since'),
                      ('queue_items', 'singer_participant_id'))) as cols`,
        ),
      ).toEqual([{ t: null, three: true, five: null, rot: null, cols: 0 }]);
      // 0014's add_to_queue, with its trusted-screen gate, and 0014's claims and removal.
      const defs = await old.sql<{ d: string }>(
        `select pg_get_functiondef(f::regprocedure) as d from unnest($1::text[]) f`,
        [
          [
            "public.add_to_queue(uuid, text, text)",
            "public.claim_host(text,text,text,text,text)",
            "public.remove_participant(uuid,uuid)",
          ],
        ],
      );
      expect(defs[0].d).toContain("tv_not_trusted");
      expect(defs[0].d).not.toContain("p_singer_participant_id");
      expect(defs[1].d).not.toContain("for no key update");
      expect(defs[2].d).toContain("only guests can be removed");
      // room_snapshot is 0014's again (no ratingOpen), as the guest (claims set, superuser).
      const [row] = await old.sql<{ s: { queue: Record<string, unknown>[] } }>(
        `select set_config('request.jwt.claims', $1, false), public.room_snapshot($2) as s`,
        [JSON.stringify({ sub: plain.user, role: "authenticated" }), room.roomId],
      );
      expect(row.s.queue[0]).not.toHaveProperty("ratingOpen");
      expect(row.s.queue[0]).toHaveProperty("myRating");
    } finally {
      await old.close();
    }
  }, 120_000);
});
