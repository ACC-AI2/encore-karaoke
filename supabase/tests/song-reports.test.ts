// @vitest-environment node
/**
 * Migration 0013: report_song (who may report, validation, one row per
 * device per video, the daily cap, no client read) and the admin review
 * functions (list, resolve, counts), including 'hide' through the curator
 * path so the curation guard keeps it.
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
  type Args,
  type TestDb,
  videoId,
} from "./harness";

let db: TestDb;
const vids: string[] = [];

const svc = <R = Record<string, unknown>>(fn: string, args: Args = {}) =>
  db.rpc<R>(null, fn, args, "service_role");
const svcValue = async <T>(fn: string, args: Args = {}) =>
  (await db.rpcValue<T>(null, fn, args, "service_role")) as T;

const report = (
  user: string | null,
  roomId: string,
  video: string,
  reason: string | null,
  note?: string | null,
  role?: "anon" | "service_role",
) =>
  db.rpc(
    user,
    "report_song",
    note === undefined
      ? { p_room_id: roomId, p_video_id: video, p_reason: reason }
      : { p_room_id: roomId, p_video_id: video, p_reason: reason, p_note: note },
    role,
  );

type Row = {
  video_id: string;
  user_id: string;
  room_id: string | null;
  reason: string;
  note: string | null;
  state: string;
  created_at: string;
  reported_at: string;
};
const rows = (video: string) =>
  db.sql<Row>(
    "select video_id, user_id, room_id, reason, note, state, created_at::text, reported_at::text from public.song_reports where video_id = $1 order by created_at, user_id",
    [video],
  );

beforeAll(async () => {
  db = await freshDb();
  for (let i = 0; i < 40; i++) vids.push(videoId("q"));
  await insertVideos(
    db,
    vids.map((v, i) => ({
      video_id: v,
      raw_title: `Quokka Anthem ${i} (Karaoke)`,
      song: `Quokka Anthem ${i}`,
      artist: "The Reporters",
    })),
  );
}, 30_000);
afterAll(async () => {
  await db?.close();
});

let next = 0;
const fresh = () => vids[next++];

async function party(opts: { open?: boolean } = {}) {
  const room = await makeRoom(db, { open: opts.open ?? true });
  const host = await hostAs(db, room.code, room.hostKey);
  const ann = await joinAs(db, room.code, "Ann");
  const bob = await joinAs(db, room.code, "Bob");
  return { ...room, host, ann, bob };
}

// ---------------------------------------------------------------------------
describe("report_song: who may report", () => {
  it("anon cannot execute; service_role and outsiders are not_joined; removed guests and ended rooms refused", async () => {
    const p = await party();
    const v = fresh();
    await expectError(
      report(null, p.roomId, v, "advert", null, "anon"),
      /permission denied for function report_song/,
    );
    await expectError(report(null, p.roomId, v, "advert", null, "service_role"), "not_joined");
    await expectError(report(newUser(), p.roomId, v, "advert"), "not_joined");
    await expectError(report(p.ann.user, crypto.randomUUID(), v, "advert"), "room_not_found");
    await db.rpc(p.host, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.bob.participantId,
    });
    await expectError(report(p.bob.user, p.roomId, v, "advert"), "removed");
    await db.rpc(p.host, "end_room", { p_room_id: p.roomId });
    await expectError(report(p.ann.user, p.roomId, v, "advert"), "room_ended");
    expect(await rows(v)).toEqual([]);
  });

  it("guest, host and tv may report, in the lobby too", async () => {
    const p = await party({ open: false });
    const v = fresh();
    await report(p.ann.user, p.roomId, v, "advert");
    await report(p.host, p.roomId, v, "wrong_song");
    await report(p.tv, p.roomId, v, "wont_play");
    const r = await rows(v);
    expect(r.map((x) => [x.user_id, x.reason, x.state, x.room_id])).toEqual(
      expect.arrayContaining([
        [p.ann.user, "advert", "open", p.roomId],
        [p.host, "wrong_song", "open", p.roomId],
        [p.tv, "wont_play", "open", p.roomId],
      ]),
    );
    expect(r).toHaveLength(3);
  });

  it("touches no published row, and files no video_failure_reports row", async () => {
    const p = await party();
    const v = fresh();
    const tuple = () =>
      db.sql<{ r: string; p: string }>(
        `select (select ctid::text from public.rooms where id = $1) as r,
                (select string_agg(ctid::text, ',' order by id) from public.participants where room_id = $1) as p`,
        [p.roomId],
      );
    const before = await tuple();
    await report(p.ann.user, p.roomId, v, "wont_play", "Stopped halfway");
    expect(await tuple()).toEqual(before);
    expect(
      await db.sql("select 1 from public.video_failure_reports where video_id = $1", [v]),
    ).toEqual([]);
    const pub = await db.sql<{ tablename: string }>(
      "select tablename from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'song_reports'",
    );
    expect(pub).toEqual([]);
  });

  it("clients cannot read or write song_reports directly, not even their own", async () => {
    const p = await party();
    const v = fresh();
    await report(p.ann.user, p.roomId, v, "advert");
    await expectError(
      db.select(p.ann.user, "select * from public.song_reports"),
      /permission denied for table song_reports/,
    );
    await expectError(
      db.select(null, "select * from public.song_reports", [], "anon"),
      /permission denied for table song_reports/,
    );
    await expectError(
      db.as(p.ann.user, (tx) => tx.query("update public.song_reports set state = 'dismissed'")),
      /permission denied for table song_reports/,
    );
  });
});

describe("report_song: input", () => {
  it("reason: one of the six", async () => {
    const p = await party();
    const v = fresh();
    for (const bad of ["boring", "", "ADVERT", null])
      await expectError(report(p.ann.user, p.roomId, v, bad), "unknown");
    for (const ok of ["wrong_song", "advert", "wont_play", "bad_quality", "not_karaoke", "other"])
      await report(p.ann.user, p.roomId, v, ok);
    expect((await rows(v))[0].reason).toBe("other");
  });

  it("note: trimmed, blank is none, at most 200 characters, no control characters but tab and line breaks", async () => {
    const p = await party();
    const v = fresh();
    const note = async (n: string | null) => {
      await report(p.ann.user, p.roomId, v, "other", n);
      return (await rows(v))[0].note;
    };
    expect(await note("  \n An advert first \t ")).toBe("An advert first");
    expect(await note("   ")).toBeNull();
    expect(await note(null)).toBeNull();
    expect(await note("x".repeat(200))).toHaveLength(200);
    expect(await note("🎤".repeat(200))).toBe("🎤".repeat(200)); // characters, not bytes
    expect(await note("line one\nline two\ttab")).toBe("line one\nline two\ttab");
    await expectError(report(p.ann.user, p.roomId, v, "other", "x".repeat(201)), "unknown");
    await expectError(report(p.ann.user, p.roomId, v, "other", "bell\u0007"), "unknown");
    await expectError(report(p.ann.user, p.roomId, v, "other", "esc\u001b[31m"), "unknown");
    await expectError(report(p.ann.user, p.roomId, v, "other", "x".repeat(100_000)), "unknown");
  });

  it("note: C1 controls, soft hyphen, zero-width and bidi controls and BOM are refused, by the function and the table", async () => {
    const p = await party();
    const v = fresh();
    // C1 (U+0080-009F), soft hyphen, zero-width and direction marks (U+200B-200F),
    // bidi embeddings and overrides (U+202A-202E), word joiner and isolates (U+2060-2069), BOM.
    const invisible = [
      "\u0080",
      "\u0085",
      "\u009f",
      "\u00ad",
      "\u200b",
      "\u200d",
      "\u200e",
      "\u200f",
      "\u202a",
      "\u202e",
      "\u2060",
      "\u2066",
      "\u2069",
      "\ufeff",
    ];
    for (const ch of invisible) {
      await expectError(report(p.ann.user, p.roomId, v, "other", `ok${ch}ok`), "unknown");
      await expect(
        db.sql(
          "insert into public.song_reports (video_id, user_id, reason, note) values ($1, $2, 'other', $3)",
          [v, newUser(), `ok${ch}ok`],
        ),
      ).rejects.toThrow(/song_reports_note_check/);
    }
    // Neighbours that are fine: accented and Thai text, an em dash, the euro sign.
    for (const fine of ["Café ok", "เพลงผิด", "intro — 30 s", "€5 advert"]) {
      await report(p.ann.user, p.roomId, v, "other", fine);
      expect((await rows(v))[0].note).toBe(fine);
    }
  });

  it("the video must be in the catalogue; hidden and unplayable ones may still be reported", async () => {
    const p = await party();
    await expectError(report(p.ann.user, p.roomId, "nosuchvideo", "advert"), "song_not_found");
    await expectError(report(p.ann.user, p.roomId, "", "advert"), "song_not_found");
    const [hidden, dead] = [fresh(), fresh()];
    await svc("admin_update_videos", {
      p_video_ids: [hidden],
      p_changes: JSON.stringify({ hidden: true }),
    });
    await db.sql("update public.catalogue_videos set embeddable = false where video_id = $1", [
      dead,
    ]);
    await report(p.ann.user, p.roomId, hidden, "advert");
    await report(p.ann.user, p.roomId, dead, "wont_play");
  });
});

describe("report_song: one per device per video, and the cap", () => {
  it("again replaces reason and note (any room); created_at stays, reported_at moves", async () => {
    const p = await party();
    const other = await party();
    await joinAs(db, other.code, "Ann again", p.ann.user);
    const v = fresh();
    await report(p.ann.user, p.roomId, v, "advert", "ad first");
    await db.sql(
      "update public.song_reports set reported_at = reported_at - interval '1 hour', created_at = created_at - interval '1 hour'",
    );
    const [first] = await rows(v);
    await report(p.ann.user, other.roomId, v, "bad_quality");
    const after = await rows(v);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({
      reason: "bad_quality",
      note: null,
      room_id: other.roomId,
      created_at: first.created_at,
    });
    expect(after[0].reported_at > first.reported_at).toBe(true);
  });

  it("re-reporting a dismissed or actioned video reopens only that device's row", async () => {
    const p = await party();
    const v = fresh();
    await report(p.ann.user, p.roomId, v, "advert");
    await report(p.bob.user, p.roomId, v, "advert");
    expect(
      await svcValue<number>("admin_resolve_song_reports", {
        p_video_ids: [v],
        p_action: "dismiss",
      }),
    ).toBe(1);
    await report(p.bob.user, p.roomId, v, "wrong_song");
    const r = await rows(v);
    expect(Object.fromEntries(r.map((x) => [x.user_id, x.state]))).toEqual({
      [p.ann.user]: "dismissed",
      [p.bob.user]: "open",
    });
  });

  it("re-reporting with the same reason leaves a dismissed or actioned report as it is; the note updates", async () => {
    const p = await party();
    const [v, w] = [fresh(), fresh()];
    await report(p.ann.user, p.roomId, v, "advert", "first");
    await report(p.ann.user, p.roomId, w, "advert");
    await svc("admin_resolve_song_reports", { p_video_ids: [v], p_action: "dismiss" });
    await svc("admin_resolve_song_reports", { p_video_ids: [w], p_action: "hide" });
    await report(p.ann.user, p.roomId, v, "advert", "second");
    await report(p.ann.user, p.roomId, w, "advert", "still an ad");
    expect((await rows(v))[0]).toMatchObject({
      state: "dismissed",
      reason: "advert",
      note: "second",
    });
    expect((await rows(w))[0]).toMatchObject({
      state: "actioned",
      reason: "advert",
      note: "still an ad",
    });
    const open = await svc<{ video_id: string }>("admin_list_song_reports", { p_limit: 500 });
    expect(open.filter((r) => r.video_id === v || r.video_id === w)).toEqual([]);
    await report(p.ann.user, p.roomId, w, "wrong_song");
    expect((await rows(w))[0]).toMatchObject({ state: "open", reason: "wrong_song" });
  });

  it("20 new videos per device in 24 hours; replacements do not count; other devices are unaffected", async () => {
    const p = await party();
    const mine = Array.from({ length: 21 }, () => fresh());
    for (const v of mine.slice(0, 20)) await report(p.ann.user, p.roomId, v, "other");
    await expectError(report(p.ann.user, p.roomId, mine[20], "other"), "too_many_reports");
    await report(p.ann.user, p.roomId, mine[0], "advert"); // a replacement still works
    await report(p.bob.user, p.roomId, mine[20], "other");
    // The window: a report 23h59m old still counts; one 24h old does not.
    await db.sql(
      "update public.song_reports set created_at = now() - interval '23 hours 59 minutes' where user_id = $1",
      [p.ann.user],
    );
    await expectError(report(p.ann.user, p.roomId, mine[20], "other"), "too_many_reports");
    await db.sql(
      "update public.song_reports set created_at = now() - interval '24 hours 1 second' where user_id = $1 and video_id = $2",
      [p.ann.user, mine[1]],
    );
    await report(p.ann.user, p.roomId, mine[20], "other");
    expect(
      (
        await db.sql<{ n: number }>(
          "select count(*)::int as n from public.song_reports where user_id = $1",
          [p.ann.user],
        )
      )[0].n,
    ).toBe(21);
  });
});

// ---------------------------------------------------------------------------
describe("admin song report functions", () => {
  it("are service_role only (authenticated and anon refused)", async () => {
    const calls: [string, Args][] = [
      ["admin_list_song_reports", {}],
      ["admin_resolve_song_reports", { p_video_ids: [vids[0]], p_action: "dismiss" }],
      ["admin_song_report_counts", {}],
    ];
    for (const [fn, args] of calls) {
      await expectError(
        db.rpc(newUser(), fn, args),
        new RegExp(`permission denied for function ${fn}`),
      );
      await expectError(
        db.rpc(null, fn, args, "anon"),
        new RegExp(`permission denied for function ${fn}`),
      );
    }
  });

  it("list: one row per video, counted by state, most reported first, with reasons, recent notes and paging", async () => {
    await db.sql("delete from public.song_reports");
    const p = await party();
    const extra = await Promise.all(
      Array.from({ length: 5 }, (_, i) => joinAs(db, p.code, `X${i}`)),
    );
    const [a, b, c] = [fresh(), fresh(), fresh()];
    // a: 7 reports, 6 with notes; b: 2; c: 1 (dismissed).
    const people = [p.ann.user, p.bob.user, p.host, p.tv, ...extra.map((x) => x.user)];
    for (let i = 0; i < 7; i++) {
      await report(
        people[i],
        p.roomId,
        a,
        i < 4 ? "advert" : "wrong_song",
        i === 0 ? null : `note ${i}`,
      );
      await db.sql(
        "update public.song_reports set reported_at = now() - make_interval(mins => 10 - $2::int) where video_id = $1 and user_id = $3",
        [a, i, people[i]],
      );
    }
    await report(p.ann.user, p.roomId, b, "not_karaoke");
    await report(p.bob.user, p.roomId, b, "not_karaoke", "original vocals");
    await report(p.ann.user, p.roomId, c, "bad_quality");
    await svc("admin_resolve_song_reports", { p_video_ids: [c], p_action: "dismiss" });

    type L = {
      video_id: string;
      song: string;
      artist: string;
      hidden: boolean;
      embeddable: boolean;
      report_count: number;
      reasons: Record<string, number>;
      notes: { reason: string; note: string; at: string }[];
      first_reported_at: string;
      last_reported_at: string;
      total_count: number;
    };
    const open = await svc<L>("admin_list_song_reports", {});
    expect(open.map((r) => [r.video_id, r.report_count, Number(r.total_count)])).toEqual([
      [a, 7, 2],
      [b, 2, 2],
    ]);
    expect(open[0]).toMatchObject({
      artist: "The Reporters",
      hidden: false,
      embeddable: true,
      reasons: { advert: 4, wrong_song: 3 },
    });
    expect(open[0].notes.map((n) => n.note)).toEqual([
      "note 6",
      "note 5",
      "note 4",
      "note 3",
      "note 2",
    ]);
    expect(open[0].notes[0].reason).toBe("wrong_song");
    expect(open[1].notes).toEqual([
      expect.objectContaining({ reason: "not_karaoke", note: "original vocals" }),
    ]);
    expect(Object.keys(open[0])).toEqual([
      "video_id",
      "song",
      "artist",
      "raw_title",
      "channel_id",
      "channel_title",
      "thumbnail_url",
      "duration_seconds",
      "hidden",
      "embeddable",
      "report_count",
      "reasons",
      "notes",
      "first_reported_at",
      "last_reported_at",
      "total_count",
    ]);

    expect(
      (await svc<L>("admin_list_song_reports", { p_state: "dismissed" })).map((r) => r.video_id),
    ).toEqual([c]);
    expect(
      (await svc<L>("admin_list_song_reports", { p_state: "all" })).map((r) => r.video_id),
    ).toEqual([a, b, c]);
    const page = await svc<L>("admin_list_song_reports", {
      p_state: "all",
      p_limit: 1,
      p_offset: 1,
    });
    expect(page.map((r) => [r.video_id, Number(r.total_count)])).toEqual([[b, 3]]);
    expect(await svc("admin_list_song_reports", { p_state: "all", p_offset: 10 })).toEqual([]);
    // Ties on count: most recently reported first.
    await report(p.host, p.roomId, c, "bad_quality");
    expect(
      (await svc<L>("admin_list_song_reports", { p_state: "all" })).map((r) => r.video_id),
    ).toEqual([a, c, b]);
    await expectError(svc("admin_list_song_reports", { p_state: "closed" }), "unknown");

    expect(await svcValue("admin_song_report_counts")).toEqual({
      open: 3,
      dismissed: 1,
      actioned: 0,
    });
  });

  it("dismiss and reopen change report states only; they count videos", async () => {
    const p = await party();
    const [a, b] = [fresh(), fresh()];
    await report(p.ann.user, p.roomId, a, "advert");
    await report(p.bob.user, p.roomId, a, "advert");
    await report(p.ann.user, p.roomId, b, "advert");
    expect(
      await svcValue("admin_resolve_song_reports", {
        p_video_ids: [a, b, a, "nosuchvideo"],
        p_action: "dismiss",
      }),
    ).toBe(2);
    expect(
      await svcValue("admin_resolve_song_reports", { p_video_ids: [a, b], p_action: "dismiss" }),
    ).toBe(0);
    expect((await rows(a)).map((r) => r.state)).toEqual(["dismissed", "dismissed"]);
    expect(
      await svcValue("admin_resolve_song_reports", { p_video_ids: [a], p_action: "reopen" }),
    ).toBe(1);
    expect((await rows(a)).map((r) => r.state)).toEqual(["open", "open"]);
    const [v] = await db.sql<{ hidden: boolean }>(
      "select hidden from public.catalogue_videos where video_id = $1",
      [a],
    );
    expect(v.hidden).toBe(false);
    await expectError(
      svc("admin_resolve_song_reports", { p_video_ids: [a], p_action: "delete" }),
      "invalid_edit",
    );
    await expectError(
      svc("admin_resolve_song_reports", { p_video_ids: [a], p_action: null }),
      "invalid_edit",
    );
    await expectError(
      svc("admin_resolve_song_reports", {
        p_video_ids: Array.from({ length: 201 }, (_, i) => `x${i}`),
        p_action: "dismiss",
      }),
      "invalid_edit",
    );
    expect(
      await svcValue("admin_resolve_song_reports", { p_video_ids: [], p_action: "dismiss" }),
    ).toBe(0);
  });

  it("hide really hides (search, get_songs, add_to_queue), marks open reports actioned, and survives the curation guard", async () => {
    const p = await party();
    const v = fresh();
    const search = async () =>
      (
        await db.rpc<{ video_id: string }>(p.ann.user, "search_catalogue", {
          p_query: "Quokka Anthem",
          p_limit: 100,
        })
      ).map((r) => r.video_id);
    expect(await search()).toContain(v);
    await report(p.ann.user, p.roomId, v, "advert", "a long advert");
    await report(p.bob.user, p.roomId, v, "advert");
    await svc("admin_resolve_song_reports", { p_video_ids: [v], p_action: "dismiss" });
    await report(p.bob.user, p.roomId, v, "wrong_song"); // Bob's is open again; Ann's stays dismissed

    // What the guard does to a direct write: hidden silently stays false.
    await db.as(
      null,
      (tx) => tx.query("update public.catalogue_videos set hidden = true where video_id = $1", [v]),
      "service_role",
    );
    expect(
      (
        await db.sql<{ hidden: boolean }>(
          "select hidden from public.catalogue_videos where video_id = $1",
          [v],
        )
      )[0].hidden,
    ).toBe(false);

    expect(
      await svcValue("admin_resolve_song_reports", { p_video_ids: [v], p_action: "hide" }),
    ).toBe(1);
    expect(
      (
        await db.sql<{ hidden: boolean }>(
          "select hidden from public.catalogue_videos where video_id = $1",
          [v],
        )
      )[0].hidden,
    ).toBe(true);
    expect(Object.fromEntries((await rows(v)).map((r) => [r.user_id, r.state]))).toEqual({
      [p.ann.user]: "dismissed",
      [p.bob.user]: "actioned",
    });
    expect(await search()).not.toContain(v);
    expect(await db.rpc(p.ann.user, "get_songs", { p_video_ids: [v] })).toEqual([]);
    await expectError(
      db.rpc(p.ann.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: v }),
      "song_not_found",
    );

    // A later sync upsert of the same video cannot bring it back.
    await db.as(
      null,
      (tx) =>
        tx.query(
          `insert into public.catalogue_videos (video_id, raw_title, song) values ($1, 'Quokka Anthem (re-synced)', 'Quokka Anthem')
           on conflict (video_id) do update set raw_title = excluded.raw_title, hidden = false`,
          [v],
        ),
      "service_role",
    );
    expect(
      (
        await db.sql<{ hidden: boolean }>(
          "select hidden from public.catalogue_videos where video_id = $1",
          [v],
        )
      )[0].hidden,
    ).toBe(true);
    expect(
      (
        await svc<{ video_id: string; hidden: boolean }>("admin_list_song_reports", {
          p_state: "actioned",
        })
      ).find((r) => r.video_id === v)!.hidden,
    ).toBe(true);

    // reopen does not unhide.
    await svc("admin_resolve_song_reports", { p_video_ids: [v], p_action: "reopen" });
    expect(
      (
        await db.sql<{ hidden: boolean }>(
          "select hidden from public.catalogue_videos where video_id = $1",
          [v],
        )
      )[0].hidden,
    ).toBe(true);
    expect((await rows(v)).map((r) => r.state)).toEqual(["open", "open"]);
  });

  it("deleting a catalogue video takes its reports with it", async () => {
    const p = await party();
    const v = videoId("z");
    await insertVideos(db, [{ video_id: v, raw_title: "Doomed", song: "Doomed" }]);
    await report(p.ann.user, p.roomId, v, "advert");
    await db.sql("delete from public.catalogue_videos where video_id = $1", [v]);
    expect(await rows(v)).toEqual([]);
  });
});
