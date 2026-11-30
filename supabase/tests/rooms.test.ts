// @vitest-environment node
/**
 * Joining a room: create_room (and its caps), join_room and claim_host (and
 * the code-guessing rate limit), get_membership, get_host_key, room_snapshot.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  claimHost,
  claimTv,
  expectError,
  freshDb,
  hostAs,
  ageRoom,
  insertVideos,
  joinAs,
  joinRoom,
  makeRoom,
  newUser,
  PROFILE,
  type TestDb,
  videoId,
} from "./harness";

let db: TestDb;
beforeAll(async () => {
  db = await freshDb();
}, 30_000);
afterAll(async () => {
  await db?.close();
});

const CODE = /^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/;

/** create_room as `tv` with a fixed random seed (so the candidate codes repeat). */
async function createSeeded(tv: string, seed: number) {
  return db.as(tv, async (tx) => {
    await tx.query("select setseed($1)", [seed]);
    return (
      await tx.query<{ code: string; room_id: string; host_key: string }>(
        "select * from public.create_room('christmas')",
      )
    ).rows[0];
  });
}

describe("create_room", () => {
  it("creates a lobby room with a code, a host key and the caller as tv", async () => {
    const { tv, roomId, code, hostKey } = await makeRoom(db);
    expect(code).toMatch(CODE);
    // 64 hex characters from two v4 UUIDs: 244 random bits.
    expect(hostKey).toMatch(/^[0-9a-f]{64}$/);

    const [room] = await db.sql<Record<string, unknown>>(
      "select * from public.rooms where id = $1",
      [roomId],
    );
    expect(room).toMatchObject({
      status: "lobby",
      locked: false,
      playback: "idle",
      current_item_id: null,
      restart_nonce: 0,
      theme_id: "christmas",
      created_by: tv,
      household_id: "00000000-0000-4000-8000-000000000001",
    });
    const people = await db.sql(
      "select user_id, role from public.participants where room_id = $1",
      [roomId],
    );
    expect(people).toEqual([{ user_id: tv, role: "tv" }]);
  });

  it("issues a different host key every time", async () => {
    const keys = new Set<string>();
    for (let i = 0; i < 5; i++) keys.add((await makeRoom(db)).hostKey);
    expect(keys.size).toBe(5);
  });

  it("refuses a caller with no session", async () => {
    await expectError(db.rpc(null, "create_room", { p_theme_id: "christmas" }), "not_allowed");
  });

  it("refuses a malformed theme id", async () => {
    await expectError(db.rpc(newUser(), "create_room", { p_theme_id: "Bad Theme!" }), "unknown");
  });

  it("is not executable by anon (no session at all)", async () => {
    await expectError(
      db.rpc(null, "create_room", { p_theme_id: "christmas" }, "anon"),
      /permission denied for function create_room/,
    );
  });

  it("retries when the random code collides with a live room", async () => {
    // Same seed, same first candidate: the second create must collide once
    // and then succeed with a different code.
    const a = await createSeeded(newUser(), 0.42);
    const b = await createSeeded(newUser(), 0.42);
    expect(b.code).toMatch(CODE);
    expect(b.code).not.toBe(a.code);
  });

  it("reuses a code once its room has ended", async () => {
    const tvA = newUser();
    const a = await createSeeded(tvA, 0.77);
    await db.rpc(tvA, "end_room", { p_room_id: a.room_id });
    const b = await createSeeded(newUser(), 0.77);
    expect(b.code).toBe(a.code);
  });

  it("never issues a code with lookalike letters (I, L, O) over many rooms", async () => {
    const codes: string[] = [];
    for (let u = 0; u < 200; u++) {
      const [r] = await db.rpc<{ code: string }>(newUser(), "create_room", {
        p_theme_id: "newyear",
      });
      codes.push(r.code);
    }
    for (const code of codes) expect(code).toMatch(CODE);
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("one device, one live party: a new room ends the caller's earlier ones", async () => {
    const tv = newUser();
    const first = await createSeeded(tv, 0.31);
    const guest = await joinAs(db, first.code, "Ann");
    const [second] = await db.rpc<{ room_id: string }>(tv, "create_room", {
      p_theme_id: "newyear",
    });
    const rooms = await db.sql<{ id: string; status: string }>(
      "select id, status from public.rooms where id = any($1) order by created_at",
      [[first.room_id, second.room_id]],
    );
    expect(rooms).toEqual([
      { id: first.room_id, status: "ended" },
      { id: second.room_id, status: "lobby" },
    ]);
    // The guest's tab now sees the old room as ended.
    expect(
      await joinRoom(db, guest.user, { p_code: first.code, p_display_name: "Ann", ...PROFILE }),
    ).toEqual({ ok: false, error: "room_ended" });
  });

  it("ends only rooms where the caller is still the tv", async () => {
    const tv = newUser();
    const room = await createSeeded(tv, 0.32);
    // Another device takes over as tv.
    const newTv = newUser();
    expect((await claimTv(db, newTv, { p_code: room.code, p_host_key: room.host_key })).ok).toBe(
      true,
    );
    await db.rpc(tv, "create_room", { p_theme_id: "christmas" });
    const [r] = await db.sql<{ status: string }>("select status from public.rooms where id = $1", [
      room.room_id,
    ]);
    expect(r.status).toBe("lobby");
  });

  it("caps a device at 20 rooms created per 24 hours, ended or not", async () => {
    const tv = newUser();
    for (let i = 0; i < 20; i++) {
      const [r] = await db.rpc<{ room_id: string }>(tv, "create_room", { p_theme_id: "christmas" });
      await db.rpc(tv, "end_room", { p_room_id: r.room_id });
    }
    await expectError(db.rpc(tv, "create_room", { p_theme_id: "christmas" }), "too_many_rooms");
    // A day later the oldest have aged out.
    await db.sql(
      "update public.rooms set created_at = now() - interval '25 hours' where created_by = $1",
      [tv],
    );
    expect(await db.rpc(tv, "create_room", { p_theme_id: "christmas" })).toHaveLength(1);
  });
});

describe("join_room", () => {
  it("joins as guest and returns the participant", async () => {
    const { code, roomId } = await makeRoom(db);
    const user = newUser();
    const res = await joinRoom(db, user, {
      p_code: code,
      p_display_name: "  Noi   Chan ",
      ...PROFILE,
    });
    expect(res).toEqual({
      ok: true,
      participant: {
        id: expect.any(String),
        roomId,
        userId: user,
        displayName: "Noi Chan",
        avatar: PROFILE.p_avatar,
        colour: PROFILE.p_colour,
        role: "guest",
      },
    });
  });

  it("accepts the code in lower case with spaces", async () => {
    const { code } = await makeRoom(db);
    const loose = ` ${code.slice(0, 2).toLowerCase()} ${code.slice(2).toLowerCase()} `;
    const res = await joinRoom(db, newUser(), { p_code: loose, p_display_name: "Ann", ...PROFILE });
    expect(res.participant?.role).toBe("guest");
  });

  it("is idempotent per device: rejoining updates the profile, keeps the id and role", async () => {
    const { code, roomId, hostKey } = await makeRoom(db);
    const user = newUser();
    const first = await joinAs(db, code, "Ann", user);
    await hostAs(db, code, hostKey, user);
    const again = await joinRoom(db, user, {
      p_code: code,
      p_display_name: "Annie",
      p_avatar: "reindeer",
      p_colour: "#00ff00",
    });
    expect(again.participant).toMatchObject({
      id: first.participantId,
      displayName: "Annie",
      avatar: "reindeer",
      colour: "#00ff00",
      role: "host",
    });
    const [{ n }] = await db.sql<{ n: number }>(
      "select count(*)::int as n from public.participants where room_id = $1 and user_id = $2",
      [roomId, user],
    );
    expect(n).toBe(1);
  });

  it("keeps the tv as tv when the tv joins its own room", async () => {
    const { code, tv } = await makeRoom(db);
    const res = await joinRoom(db, tv, { p_code: code, p_display_name: "Living room", ...PROFILE });
    expect(res.participant?.role).toBe("tv");
  });

  it.each([
    ["empty name", { p_display_name: "   " }, "invalid_name"],
    ["name too long", { p_display_name: "x".repeat(31) }, "invalid_name"],
    ["control character", { p_display_name: "Ann\u0007" }, "invalid_name"],
    ["null name", { p_display_name: null }, "invalid_name"],
    ["bad avatar", { p_avatar: "../../etc" }, "invalid_profile"],
    ["null avatar", { p_avatar: null }, "invalid_profile"],
    ["bad colour", { p_colour: "red;background:url(x)" }, "invalid_profile"],
  ])(
    "refuses an invalid profile (%s) with %s, writing nothing",
    async (_label, override, error) => {
      const { code, roomId } = await makeRoom(db);
      const user = newUser();
      const res = await joinRoom(db, user, {
        p_code: code,
        p_display_name: "Ann",
        ...PROFILE,
        ...override,
      });
      expect(res).toEqual({ ok: false, error });
      expect(
        await db.sql("select 1 from public.participants where room_id = $1 and user_id = $2", [
          roomId,
          user,
        ]),
      ).toEqual([]);
      // Not a miss: the code was right.
      expect(await misses(user)).toBe(0);
    },
  );

  it("accepts Thai names and common CSS colour forms", async () => {
    const { code } = await makeRoom(db);
    for (const colour of ["#abc", "#AABBCC", "tomato", "hsl(200 80% 50%)", "oklch(0.7 0.1 200)"]) {
      const res = await joinRoom(db, newUser(), {
        p_code: code,
        p_display_name: "น้องหมูแดง",
        p_avatar: "star",
        p_colour: colour,
      });
      expect(res.participant?.displayName).toBe("น้องหมูแดง");
    }
  });

  it("refuses an unknown or malformed code with room_not_found", async () => {
    for (const p_code of ["QQQQ", "AB1!", null]) {
      expect(await joinRoom(db, newUser(), { p_code, p_display_name: "A", ...PROFILE })).toEqual({
        ok: false,
        error: "room_not_found",
      });
    }
  });

  it("refuses a room that just ended with room_ended", async () => {
    const { code, roomId, tv } = await makeRoom(db);
    await db.rpc(tv, "end_room", { p_room_id: roomId });
    const res = await joinRoom(db, newUser(), { p_code: code, p_display_name: "A", ...PROFILE });
    expect(res).toEqual({ ok: false, error: "room_ended" });
  });

  it("says room_not_found, not room_ended, for a code whose room ended long ago", async () => {
    const { code, roomId, tv } = await makeRoom(db);
    await db.rpc(tv, "end_room", { p_room_id: roomId });
    await db.sql("update public.rooms set ended_at = now() - interval '2 days' where id = $1", [
      roomId,
    ]);
    const res = await joinRoom(db, newUser(), { p_code: code, p_display_name: "A", ...PROFILE });
    expect(res).toEqual({ ok: false, error: "room_not_found" });
  });

  it("refuses a caller with no session, and anon cannot execute it", async () => {
    const { code } = await makeRoom(db);
    expect(await joinRoom(db, null, { p_code: code, p_display_name: "A", ...PROFILE })).toEqual({
      ok: false,
      error: "not_allowed",
    });
    await expectError(
      db.rpc(null, "join_room", { p_code: code, p_display_name: "A", ...PROFILE }, "anon"),
      /permission denied for function join_room/,
    );
  });
});

describe("claim_host", () => {
  const claim = (user: string, code: string, key: string | null, name = "Sam") =>
    claimHost(db, user, { p_code: code, p_host_key: key, p_display_name: name, ...PROFILE });

  it("joins and upgrades a new device to host with the right key", async () => {
    const { code, hostKey } = await makeRoom(db);
    const res = await claim(newUser(), code, hostKey);
    expect(res.ok).toBe(true);
    expect(res.participant?.role).toBe("host");
  });

  it("upgrades an existing guest in place", async () => {
    const { code, hostKey } = await makeRoom(db);
    const guest = await joinAs(db, code, "Ann");
    const res = await claim(guest.user, code, hostKey, "Ann");
    expect(res.participant).toMatchObject({ id: guest.participantId, role: "host" });
  });

  it("keeps the tv as tv", async () => {
    const { code, hostKey, tv } = await makeRoom(db);
    expect((await claim(tv, code, hostKey, "TV")).participant?.role).toBe("tv");
  });

  it("refuses a wrong, empty or null key with bad_host_key and joins nothing", async () => {
    const { code, roomId, hostKey } = await makeRoom(db);
    const user = newUser();
    const wrong = hostKey.slice(0, -1) + (hostKey.endsWith("0") ? "1" : "0");
    for (const key of [wrong, "", null, hostKey.toUpperCase()]) {
      expect(await claim(user, code, key, "Mallory")).toEqual({ ok: false, error: "bad_host_key" });
    }
    const rows = await db.sql(
      "select 1 from public.participants where room_id = $1 and user_id = $2",
      [roomId, user],
    );
    expect(rows).toEqual([]);
  });

  it("does not leave a guest's role changed after a bad key", async () => {
    const { code } = await makeRoom(db);
    const guest = await joinAs(db, code, "Ann");
    await claim(guest.user, code, "guess");
    const [me] = await db.rpc<{ role: string }>(guest.user, "get_membership", { p_code: code });
    expect(me.role).toBe("guest");
  });

  it("never returns the key", async () => {
    const { code, hostKey } = await makeRoom(db);
    const bad = await claim(newUser(), code, "guess");
    const good = await claim(newUser(), code, hostKey);
    expect(JSON.stringify([bad, good])).not.toContain(hostKey);
  });

  it("refuses an ended room and an unknown code", async () => {
    const { code, roomId, tv, hostKey } = await makeRoom(db);
    await db.rpc(tv, "end_room", { p_room_id: roomId });
    expect(await claim(newUser(), code, hostKey)).toEqual({ ok: false, error: "room_ended" });
    expect(await claim(newUser(), "ZZZZ", hostKey)).toEqual({ ok: false, error: "room_not_found" });
  });

  it("validates the profile after the key", async () => {
    const { code, hostKey } = await makeRoom(db);
    expect(await claim(newUser(), code, hostKey, "")).toEqual({ ok: false, error: "invalid_name" });
  });
});

async function misses(user: string) {
  const [{ n }] = await db.sql<{ n: number }>(
    "select count(*)::int as n from public.room_code_misses where user_id = $1",
    [user],
  );
  return n;
}

describe("code-guessing rate limit", () => {
  it("records each miss even though the call reports an error", async () => {
    const user = newUser();
    await joinRoom(db, user, { p_code: "QQQQ", p_display_name: "A", ...PROFILE });
    expect(await misses(user)).toBe(1);
    const { code } = await makeRoom(db);
    await claimHost(db, user, {
      p_code: code,
      p_host_key: "nope",
      p_display_name: "A",
      ...PROFILE,
    });
    const kinds = await db.sql<{ kind: string }>(
      "select kind from public.room_code_misses where user_id = $1 order by id",
      [user],
    );
    expect(kinds.map((k) => k.kind)).toEqual(["code", "host_key"]);
  });

  it("after 10 misses in 10 minutes refuses everything with too_many_attempts, even a right code", async () => {
    const { code, hostKey, roomId } = await makeRoom(db);
    const user = newUser();
    for (let i = 0; i < 6; i++) {
      expect(
        (await joinRoom(db, user, { p_code: "QQQQ", p_display_name: "A", ...PROFILE })).error,
      ).toBe("room_not_found");
    }
    for (let i = 0; i < 4; i++) {
      expect(
        (
          await claimHost(db, user, {
            p_code: code,
            p_host_key: "x",
            p_display_name: "A",
            ...PROFILE,
          })
        ).error,
      ).toBe("bad_host_key");
    }
    const blocked = { ok: false, error: "too_many_attempts" };
    expect(await joinRoom(db, user, { p_code: code, p_display_name: "A", ...PROFILE })).toEqual(
      blocked,
    );
    expect(
      await claimHost(db, user, {
        p_code: code,
        p_host_key: hostKey,
        p_display_name: "A",
        ...PROFILE,
      }),
    ).toEqual(blocked);
    // Blocked calls are not misses themselves, and joined nothing.
    expect(await misses(user)).toBe(10);
    expect(
      await db.sql("select 1 from public.participants where room_id = $1 and user_id = $2", [
        roomId,
        user,
      ]),
    ).toEqual([]);

    // Another device is unaffected.
    expect(
      (await joinRoom(db, newUser(), { p_code: code, p_display_name: "B", ...PROFILE })).ok,
    ).toBe(true);

    // Ten minutes later the misses have aged out.
    await db.sql(
      "update public.room_code_misses set missed_at = now() - interval '11 minutes' where user_id = $1",
      [user],
    );
    expect((await joinRoom(db, user, { p_code: code, p_display_name: "A", ...PROFILE })).ok).toBe(
      true,
    );
  });

  it("does not count successes", async () => {
    const { code, hostKey } = await makeRoom(db);
    const user = newUser();
    for (let i = 0; i < 15; i++) {
      expect((await joinRoom(db, user, { p_code: code, p_display_name: "A", ...PROFILE })).ok).toBe(
        true,
      );
    }
    for (let i = 0; i < 3; i++) await hostAs(db, code, hostKey, user);
    expect(await misses(user)).toBe(0);
  });

  it("allows nine misses and then still lets a right code in", async () => {
    const { code } = await makeRoom(db);
    const user = newUser();
    for (let i = 0; i < 9; i++)
      await joinRoom(db, user, { p_code: "QQQQ", p_display_name: "A", ...PROFILE });
    expect((await joinRoom(db, user, { p_code: code, p_display_name: "A", ...PROFILE })).ok).toBe(
      true,
    );
  });

  it("the miss log is not readable by clients", async () => {
    const user = newUser();
    await joinRoom(db, user, { p_code: "QQQQ", p_display_name: "A", ...PROFILE });
    await expectError(
      db.select(user, "select * from public.room_code_misses"),
      /permission denied for table room_code_misses/,
    );
  });
});

describe("get_membership", () => {
  it("returns the caller's participant, or no row when not joined", async () => {
    const { code } = await makeRoom(db);
    const guest = await joinAs(db, code, "Ann");
    const mine = await db.rpc<{ id: string }>(guest.user, "get_membership", {
      p_code: code.toLowerCase(),
    });
    expect(mine.map((p) => p.id)).toEqual([guest.participantId]);
    expect(await db.rpc(newUser(), "get_membership", { p_code: code })).toEqual([]);
    expect(await db.rpc(guest.user, "get_membership", { p_code: "??" })).toEqual([]);
    expect(await db.rpc(null, "get_membership", { p_code: code })).toEqual([]);
  });

  it("prefers the live room over an older ended room with the same code", async () => {
    const user = newUser();
    const tvA = newUser();
    const a = await createSeeded(tvA, 0.13);
    await joinAs(db, a.code, "Ann", user);
    await db.rpc(tvA, "end_room", { p_room_id: a.room_id });

    // Ended room only: membership still found (the recap opens).
    const ended = await db.rpc<{ room_id: string }>(user, "get_membership", { p_code: a.code });
    expect(ended.map((p) => p.room_id)).toEqual([a.room_id]);

    // A new live room takes the code: not joined yet, so no row.
    const b = await createSeeded(newUser(), 0.13);
    expect(b.code).toBe(a.code);
    expect(await db.rpc(user, "get_membership", { p_code: a.code })).toEqual([]);
  });
});

describe("get_host_key", () => {
  it("returns the key to the tv only", async () => {
    const { code, roomId, tv, hostKey } = await makeRoom(db);
    expect(await db.rpcValue(tv, "get_host_key", { p_room_id: roomId })).toBe(hostKey);

    const guest = await joinAs(db, code, "Ann");
    await expectError(db.rpc(guest.user, "get_host_key", { p_room_id: roomId }), "not_allowed");

    const host = await hostAs(db, code, hostKey);
    await expectError(db.rpc(host, "get_host_key", { p_room_id: roomId }), "not_allowed");
    await expectError(db.rpc(newUser(), "get_host_key", { p_room_id: roomId }), "not_joined");
  });
});

describe("room_snapshot", () => {
  it("returns a RoomSnapshot-shaped document", async () => {
    const [v1, v2] = [videoId("s"), videoId("s")];
    await insertVideos(db, [
      {
        video_id: v1,
        raw_title: "Queen - Bohemian Rhapsody (Karaoke)",
        artist: "Queen",
        song: "Bohemian Rhapsody",
      },
      { video_id: v2, raw_title: "Adele - Hello (Karaoke)", artist: "Adele", song: "Hello" },
    ]);
    const { code, roomId, tv } = await makeRoom(db, { open: true });
    const ann = await joinAs(db, code, "Ann");
    await db.rpc(ann.user, "add_to_queue", { p_room_id: roomId, p_video_id: v1 });
    await db.rpc(ann.user, "add_to_queue", { p_room_id: roomId, p_video_id: v2 });
    await db.rpc(tv, "advance_queue", {
      p_room_id: roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const snap = (await db.rpcValue<Record<string, any>>(ann.user, "room_snapshot", {
      p_room_id: roomId,
    }))!;
    expect(Object.keys(snap).sort()).toEqual(["history", "me", "participants", "queue", "room"]);
    expect(snap.room).toMatchObject({
      id: roomId,
      code,
      themeId: "christmas",
      status: "open",
      locked: false,
      playback: "playing",
      restartNonce: 0,
    });
    expect(snap.me).toMatchObject({ id: ann.participantId, role: "guest", displayName: "Ann" });
    expect(snap.participants.map((p: { role: string }) => p.role).sort()).toEqual(["guest", "tv"]);
    expect(snap.queue).toHaveLength(2);
    expect(snap.queue[0]).toMatchObject({ status: "playing", singerName: "Ann" });
    expect(snap.room.currentItemId).toBe(snap.queue[0].id);
    expect(snap.queue[0].song).toEqual({
      videoId: v1,
      song: "Bohemian Rhapsody",
      artist: "Queen",
      versionTags: [],
      rawTitle: "Queen - Bohemian Rhapsody (Karaoke)",
      channelId: null,
      channelTitle: null,
      durationSeconds: null,
      language: "en",
      thumbnailUrl: null,
      source: "sync",
      starredChannel: false,
    });
    expect(typeof snap.queue[0].position).toBe("number");
    expect(typeof snap.queue[0].createdAt).toBe("string");
    // startedAt: set once playing, null while waiting.
    expect(typeof snap.queue[0].startedAt).toBe("string");
    expect(snap.queue[1].startedAt).toBeNull();
    expect(snap.history).toEqual([]);
  });

  it("refuses non-members and unknown rooms", async () => {
    const { roomId } = await makeRoom(db);
    await expectError(db.rpc(newUser(), "room_snapshot", { p_room_id: roomId }), "not_joined");
    await expectError(
      db.rpc(newUser(), "room_snapshot", { p_room_id: crypto.randomUUID() }),
      "room_not_found",
    );
  });
});

describe("peek_room", () => {
  const peek = async (user: string | null, code: string | null) =>
    (await db.rpcValue<{ ok: boolean; error?: string; room?: unknown }>(user, "peek_room", {
      p_code: code,
    }))!;

  it("shows a live room's code, theme, status and lock before joining, and joins nothing", async () => {
    const { code, roomId, tv } = await makeRoom(db);
    await db.rpc(tv, "set_locked", { p_room_id: roomId, p_locked: true });
    const user = newUser();
    expect(await peek(user, code.toLowerCase())).toEqual({
      ok: true,
      room: { code, themeId: "christmas", status: "lobby", locked: true },
    });
    expect(
      await db.sql("select 1 from public.participants where room_id = $1 and user_id = $2", [
        roomId,
        user,
      ]),
    ).toEqual([]);
    expect(await misses(user)).toBe(0);
  });

  it("unknown, ended and idle codes: room null, and each counts as a miss", async () => {
    const user = newUser();
    const ended = await makeRoom(db);
    await db.rpc(ended.tv, "end_room", { p_room_id: ended.roomId });
    const idle = await makeRoom(db);
    await ageRoom(db, idle.roomId, 13);
    for (const code of ["QQQQ", ended.code, idle.code, "nonsense"]) {
      expect(await peek(user, code)).toEqual({ ok: true, room: null });
    }
    expect(await misses(user)).toBe(4);
  });

  it("shares the limiter: over it, too_many_attempts even for a real code", async () => {
    const { code } = await makeRoom(db);
    const user = newUser();
    for (let i = 0; i < 10; i++) await peek(user, "QQQQ");
    expect(await peek(user, code)).toEqual({ ok: false, error: "too_many_attempts" });
    expect(await joinRoom(db, user, { p_code: code, p_display_name: "A", ...PROFILE })).toEqual({
      ok: false,
      error: "too_many_attempts",
    });
  });

  it("does not keep an idle room alive", async () => {
    const { code, roomId } = await makeRoom(db);
    await ageRoom(db, roomId, 11);
    await peek(newUser(), code);
    const [r] = await db.sql<{ old: boolean }>(
      "select last_activity_at < now() - interval '10 hours' as old from public.rooms where id = $1",
      [roomId],
    );
    expect(r.old).toBe(true);
  });

  it("needs a session; anon cannot execute it", async () => {
    expect(await peek(null, "AAAA")).toEqual({ ok: false, error: "not_allowed" });
    await expectError(
      db.rpc(null, "peek_room", { p_code: "AAAA" }, "anon"),
      /permission denied for function peek_room/,
    );
  });
});

describe("claim_tv", () => {
  it("moves the tv role to the caller; the old tv becomes a guest", async () => {
    const { code, hostKey, tv, roomId } = await makeRoom(db, { open: true });
    const newTv = newUser();
    const res = await claimTv(db, newTv, { p_code: code, p_host_key: hostKey });
    expect(res).toMatchObject({
      ok: true,
      participant: { role: "tv", userId: newTv, displayName: "TV" },
    });
    const roles = await db.sql<{ user_id: string; role: string }>(
      "select user_id, role from public.participants where room_id = $1 order by role",
      [roomId],
    );
    expect(roles).toEqual([
      { user_id: tv, role: "guest" },
      { user_id: newTv, role: "tv" },
    ]);
    // The new tv can drive playback; the old one cannot.
    expect(await db.rpcValue(newTv, "get_host_key", { p_room_id: roomId })).toBe(hostKey);
    await expectError(db.rpc(tv, "get_host_key", { p_room_id: roomId }), "not_allowed");
  });

  it("upgrades an existing participant and keeps their profile; repeating is a no-op", async () => {
    const { code, hostKey } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    const res = await claimTv(db, ann.user, { p_code: code, p_host_key: hostKey });
    expect(res.participant).toMatchObject({
      id: ann.participantId,
      role: "tv",
      displayName: "Ann",
    });
    expect((await claimTv(db, ann.user, { p_code: code, p_host_key: hostKey })).ok).toBe(true);
  });

  it("refuses a bad key or code and counts them as misses", async () => {
    const { code, roomId, tv } = await makeRoom(db);
    const user = newUser();
    expect(await claimTv(db, user, { p_code: code, p_host_key: "nope" })).toEqual({
      ok: false,
      error: "bad_host_key",
    });
    expect(await claimTv(db, user, { p_code: "QQQQ", p_host_key: "nope" })).toEqual({
      ok: false,
      error: "room_not_found",
    });
    expect(await misses(user)).toBe(2);
    const [r] = await db.sql<{ role: string }>(
      "select role from public.participants where room_id = $1 and user_id = $2",
      [roomId, tv],
    );
    expect(r.role).toBe("tv");
  });

  it("is rate-limited with the same counter as join_room", async () => {
    const { code, hostKey } = await makeRoom(db);
    const user = newUser();
    for (let i = 0; i < 10; i++) {
      await joinRoom(db, user, { p_code: "QQQQ", p_display_name: "A", ...PROFILE });
    }
    expect(await claimTv(db, user, { p_code: code, p_host_key: hostKey })).toEqual({
      ok: false,
      error: "too_many_attempts",
    });
  });

  it("is not executable by anon", async () => {
    await expectError(
      db.rpc(null, "claim_tv", { p_code: "AAAA", p_host_key: "x" }, "anon"),
      /permission denied for function claim_tv/,
    );
  });
});

describe("room_full", () => {
  it("lets 50 people in, refuses the 51st new device, still lets members rejoin", async () => {
    const { code, hostKey } = await makeRoom(db); // the tv is the first
    const people: string[] = [];
    for (let i = 0; i < 49; i++) people.push((await joinAs(db, code, `P${i}`)).user);
    const late = { p_code: code, p_display_name: "Late", ...PROFILE };
    expect(await joinRoom(db, newUser(), late)).toEqual({ ok: false, error: "room_full" });
    expect(await claimHost(db, newUser(), { ...late, p_host_key: hostKey })).toEqual({
      ok: false,
      error: "room_full",
    });
    expect(await claimTv(db, newUser(), { p_code: code, p_host_key: hostKey })).toEqual({
      ok: false,
      error: "room_full",
    });
    // Members are not new: rejoining and claiming host still work.
    expect((await joinRoom(db, people[0], { ...late, p_display_name: "P0 again" })).ok).toBe(true);
    expect((await claimHost(db, people[1], { ...late, p_host_key: hostKey })).ok).toBe(true);
  });
});

describe("idle rooms", () => {
  it("a room idle for 12 hours counts as ended for code lookups and writes", async () => {
    const { code, roomId, tv } = await makeRoom(db, { open: true });
    const ann = await joinAs(db, code, "Ann");
    await ageRoom(db, roomId, 13);
    expect(
      await joinRoom(db, newUser(), { p_code: code, p_display_name: "B", ...PROFILE }),
    ).toEqual({
      ok: false,
      error: "room_ended",
    });
    await expectError(db.rpc(tv, "open_room", { p_room_id: roomId }), "room_ended");
    await expectError(
      db.rpc(ann.user, "set_locked", { p_room_id: roomId, p_locked: true }),
      "room_ended",
    );
    // The snapshot reports it as ended.
    const snap = (await db.rpcValue<{ room: { status: string; playback: string } }>(
      ann.user,
      "room_snapshot",
      { p_room_id: roomId },
    ))!;
    expect(snap.room).toMatchObject({ status: "ended", playback: "idle" });
    // It can still be ended explicitly.
    await db.rpc(tv, "end_room", { p_room_id: roomId });
    const [r] = await db.sql<{ status: string }>("select status from public.rooms where id = $1", [
      roomId,
    ]);
    expect(r.status).toBe("ended");
  });

  it("11 hours idle is still live, and any write keeps it alive", async () => {
    const { code, roomId, tv } = await makeRoom(db, { open: true });
    await ageRoom(db, roomId, 11);
    await db.rpc(tv, "set_locked", { p_room_id: roomId, p_locked: true });
    const [r] = await db.sql<{ fresh: boolean }>(
      "select last_activity_at > now() - interval '1 minute' as fresh from public.rooms where id = $1",
      [roomId],
    );
    expect(r.fresh).toBe(true);
    expect(
      (await joinRoom(db, newUser(), { p_code: code, p_display_name: "B", ...PROFILE })).ok,
    ).toBe(true);
  });

  it("joins bump activity too", async () => {
    const { code, roomId } = await makeRoom(db);
    await ageRoom(db, roomId, 5);
    await joinAs(db, code, "Ann");
    const [r] = await db.sql<{ fresh: boolean }>(
      "select last_activity_at > now() - interval '1 minute' as fresh from public.rooms where id = $1",
      [roomId],
    );
    expect(r.fresh).toBe(true);
  });

  it("create_room marks idle rooms ended, freeing their codes", async () => {
    const a = await createSeeded(newUser(), 0.55);
    await ageRoom(db, a.room_id, 13);
    // Same seed: the first candidate is the idle room's code, now free again.
    const b = await createSeeded(newUser(), 0.55);
    expect(b.code).toBe(a.code);
    const [r] = await db.sql<{ status: string; ended_at: Date | null }>(
      "select status, ended_at from public.rooms where id = $1",
      [a.room_id],
    );
    expect(r.status).toBe("ended");
    expect(r.ended_at).not.toBeNull();
  });

  it("get_membership treats an idle room as ended (the recap still opens)", async () => {
    const { code, roomId } = await makeRoom(db);
    const ann = await joinAs(db, code, "Ann");
    await ageRoom(db, roomId, 13);
    const rows = await db.rpc<{ room_id: string }>(ann.user, "get_membership", { p_code: code });
    expect(rows.map((r) => r.room_id)).toEqual([roomId]);
  });
});

describe("seeded channels", () => {
  it("has the five channels, each with a pending sync_state row", async () => {
    const rows = await db.sql<Record<string, unknown>>(
      `select c.channel_id, c.title, c.handle, c.language, c.starred, s.status
         from public.channels c join public.sync_state s using (channel_id)
        where c.channel_id in ('UCwTRjvjVge51X-ILJ4i22ew','UCYi9TC1HC_U2kaRAK6I4FSQ',
          'UCbqcG1rdt9LMwOJN4PyGTKg','UCHmKRqvKPYVx23RJ8uF6AtA','UCAIl_wGwpNAe0YIgZvf66jg')
        order by c.title`,
    );
    expect(rows).toEqual([
      {
        channel_id: "UCHmKRqvKPYVx23RJ8uF6AtA",
        title: "GMM Karaoke",
        handle: "@gmmkaraoke",
        language: "th",
        starred: true,
        status: "pending",
      },
      {
        channel_id: "UCbqcG1rdt9LMwOJN4PyGTKg",
        title: "KaraFun Karaoke",
        handle: "@karafun",
        language: "en",
        starred: true,
        status: "pending",
      },
      {
        channel_id: "UCwTRjvjVge51X-ILJ4i22ew",
        title: "Sing King",
        handle: "@singkingkaraoke",
        language: "en",
        starred: true,
        status: "pending",
      },
      {
        channel_id: "UCAIl_wGwpNAe0YIgZvf66jg",
        title: "Sonar Karaoke Thailand",
        handle: "@sonarkaraokethailand",
        language: "th",
        starred: false,
        status: "pending",
      },
      {
        channel_id: "UCYi9TC1HC_U2kaRAK6I4FSQ",
        title: "Stingray Karaoke",
        handle: "@stingraykaraoke",
        language: "en",
        starred: true,
        status: "pending",
      },
    ]);
  });
});
