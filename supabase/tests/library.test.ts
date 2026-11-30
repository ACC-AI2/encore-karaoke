// @vitest-environment node
/**
 * Migration 0014: library (MP3+CDG) songs.
 *   - catalogue_videos takes file: ids exactly for source 'library', in the
 *     built-in channel only; nothing can re-type a row;
 *   - the built-in channel: starred, never synced, never deleted or renamed;
 *   - library_files and library_scans: service-only, their own checks;
 *   - media_item_for_tv: every refusal, and service_role only;
 *   - the existing client and admin functions with library rows;
 *   - the down file refuses while library songs are in use, then undoes it all.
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
  makeRoom as baseMakeRoom,
  migrationFiles,
  MIGRATIONS_DIR,
  newUser,
  ROLLBACKS_DIR,
  TestDb,
  videoId,
  type Args,
} from "./harness";

const LIBRARY = "encore-library";

/** Mark `user` a trusted screen (what the admin's "Allow this screen" does). */
async function trust(t: TestDb, user: string, label = "Living room TV") {
  await t.sql(
    `insert into public.trusted_tv_devices (user_id, label) values ($1, $2)
     on conflict (user_id) do update set revoked_at = null, label = excluded.label`,
    [user, label],
  );
}

/** A room whose tv is a trusted screen unless `trusted: false`. */
async function makeRoom(
  t: TestDb,
  opts: { open?: boolean; theme?: string; trusted?: boolean } = {},
) {
  const room = await baseMakeRoom(t, opts);
  if (opts.trusted !== false) await trust(t, room.tv);
  return room;
}
const MIGRATION = "20261129100000_library_files";

let counter = 0;
/** A unique `file:` id (16 base32 characters). */
function fileId(): string {
  counter += 1;
  const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
  let n = counter;
  let tail = "";
  for (let i = 0; i < 6; i++) {
    tail = alphabet[n % 32] + tail;
    n = Math.floor(n / 32);
  }
  return `file:libtest${"a".repeat(3)}${tail}`; // 7 + 3 + 6 = 16
}

const sha = (seed: number) => seed.toString(16).padStart(64, "0");

let db: TestDb;
const svc = <R = Record<string, unknown>>(fn: string, args: Args = {}) =>
  db.rpc<R>(null, fn, args, "service_role");

async function librarySong(
  t: TestDb,
  opts: {
    song?: string;
    artist?: string;
    embeddable?: boolean;
    duration?: number;
    file?: boolean;
  } = {},
) {
  const id = fileId();
  await insertVideos(t, [
    {
      video_id: id,
      channel_id: LIBRARY,
      raw_title: `${opts.artist ?? "The Fixture Trio"} - ${opts.song ?? "Countdown Polka"}`,
      artist: opts.artist ?? "The Fixture Trio",
      song: opts.song ?? "Countdown Polka",
      source: "library",
      embeddable: opts.embeddable ?? true,
      duration_seconds: opts.duration ?? 200,
      published_at: null,
    },
  ]);
  if (opts.file !== false) await addFile(t, id);
  return id;
}

let fileSeed = 0;
async function addFile(t: TestDb, id: string, over: Record<string, unknown> = {}): Promise<void> {
  fileSeed += 1;
  const row = {
    container: "pair",
    path: `Artist/Song ${fileSeed}.cdg`,
    audio_path: `Artist/Song ${fileSeed}.mp3`,
    cdg_path: `Artist/Song ${fileSeed}.cdg`,
    size_bytes: 5_000_000,
    mtime: "2026-11-01T00:00:00Z",
    cdg_sha256: sha(fileSeed),
    video_id: id,
    status: "ok",
    ...over,
  };
  const cols = Object.keys(row);
  await t.sql(
    `insert into public.library_files (${cols.join(", ")}) values (${cols.map((_, i) => `$${i + 1}`).join(", ")})`,
    Object.values(row),
  );
}

beforeAll(async () => {
  db = await freshDb();
}, 30_000);
afterAll(async () => {
  await db.close();
});

describe("catalogue_videos takes library songs", () => {
  it("a file: id with source library in the built-in channel, which makes it starred", async () => {
    const id = await librarySong(db);
    const [row] = await db.sql<{ channel_starred: boolean; source: string }>(
      "select channel_starred, source from public.catalogue_videos where video_id = $1",
      [id],
    );
    expect(row).toEqual({ channel_starred: true, source: "library" });
  });

  it.each([
    ["a file: id that is not source library", "file:abcdefghijklmnop", "sync", LIBRARY],
    ["a YouTube id with source library", "abcdefghijk", "library", LIBRARY],
    ["a library song outside the built-in channel", "file:abcdefghijklmnoq", "library", "UCother"],
    ["a library song with no channel", "file:abcdefghijklmnor", "library", null],
    ["a YouTube video in the built-in channel", "abcdefghijl", "sync", LIBRARY],
    ["uppercase base32", "file:ABCDEFGHIJKLMNOP", "library", LIBRARY],
    ["a digit outside base32 (1)", "file:abcdefghijklmno1", "library", LIBRARY],
    ["15 characters", "file:abcdefghijklmno", "library", LIBRARY],
    ["17 characters", "file:abcdefghijklmnopq", "library", LIBRARY],
  ])("refuses %s", async (_label, id, source, channel) => {
    await expectError(
      db.sql(
        `insert into public.catalogue_videos (video_id, channel_id, raw_title, song, source)
         values ($1, $2, 'x', 'x', $3)`,
        [id, channel, source],
      ),
      /violates check constraint/,
    );
  });

  it("no update re-types a row either way", async () => {
    const lib = await librarySong(db);
    const yt = videoId();
    await insertVideos(db, [{ video_id: yt, raw_title: "A - B", song: "B" }]);
    await expectError(
      db.sql("update public.catalogue_videos set source = 'sync' where video_id = $1", [lib]),
      /violates check constraint/,
    );
    await expectError(
      db.sql("update public.catalogue_videos set source = 'manual' where video_id = $1", [lib]),
      /violates check constraint/,
    );
    await expectError(
      db.sql(
        "update public.catalogue_videos set source = 'library', channel_id = $2 where video_id = $1",
        [yt, LIBRARY],
      ),
      /violates check constraint/,
    );
    await expectError(
      db.sql("update public.catalogue_videos set channel_id = 'UCother' where video_id = $1", [
        lib,
      ]),
      /violates check constraint/,
    );
  });
});

describe("the built-in library channel", () => {
  it("exists, starred, titled for people", async () => {
    expect(
      await db.sql("select title, starred from public.channels where channel_id = $1", [LIBRARY]),
    ).toEqual([{ title: "My karaoke files", starred: true }]);
  });

  it("is never synced: sync_state refuses it", async () => {
    await expectError(
      db.sql(
        "insert into public.sync_state (channel_id, uploads_playlist_id) values ($1, 'UUencore-library')",
        [LIBRARY],
      ),
      /sync_state_not_library/,
    );
    expect(
      await svc<{ channel_id: string; synced: boolean }>("admin_channel_stats").then((r) =>
        r.filter((c) => c.channel_id === LIBRARY).map((c) => c.synced),
      ),
    ).toEqual([false]);
  });

  it("cannot be deleted or renamed; starring works", async () => {
    await expectError(
      db.sql("delete from public.channels where channel_id = $1", [LIBRARY]),
      "invalid_edit",
    );
    await expectError(
      db.sql("update public.channels set channel_id = 'renamed' where channel_id = $1", [LIBRARY]),
      "invalid_edit",
    );
    const id = await librarySong(db);
    await db.sql("update public.channels set starred = false where channel_id = $1", [LIBRARY]);
    const starred = () =>
      db
        .sql<{ s: boolean }>(
          "select channel_starred as s from public.catalogue_videos where video_id = $1",
          [id],
        )
        .then((r) => r[0].s);
    expect(await starred()).toBe(false);
    await db.sql("update public.channels set starred = true where channel_id = $1", [LIBRARY]);
    expect(await starred()).toBe(true);
  });

  it("other channels can still be deleted", async () => {
    await db.sql("insert into public.channels (channel_id, title) values ('UCdeleteme', 'x')");
    await db.sql("delete from public.channels where channel_id = 'UCdeleteme'");
  });
});

describe("library_files and library_scans", () => {
  it.each(["library_files", "library_scans"])(
    "%s: RLS on, no policies, nothing for clients, everything for the service role",
    async (table) => {
      const [t] = await db.sql<{ rls: boolean }>(
        "select relrowsecurity as rls from pg_class where oid = $1::regclass",
        [`public.${table}`],
      );
      expect(t.rls).toBe(true);
      expect(await db.sql("select 1 from pg_policies where tablename = $1", [table])).toEqual([]);
      for (const role of ["anon", "authenticated"]) {
        const [p] = await db.sql<Record<string, boolean>>(
          `select has_table_privilege($1, $2, 'select') as s, has_table_privilege($1, $2, 'insert') as i,
                  has_table_privilege($1, $2, 'update') as u, has_table_privilege($1, $2, 'delete') as d,
                  has_table_privilege($1, $2, 'truncate') as t`,
          [role, `public.${table}`],
        );
        expect(p, role).toEqual({ s: false, i: false, u: false, d: false, t: false });
      }
      await expectError(db.select(newUser(), `select * from public.${table}`), /permission denied/);
      await expectError(
        db.select(null, `select * from public.${table}`, [], "anon"),
        /permission denied/,
      );
      const [s] = await db.sql<Record<string, boolean>>(
        `select has_table_privilege('service_role', $1, 'select,insert,update,delete') as all`,
        [`public.${table}`],
      );
      expect(s.all).toBe(true);
    },
  );

  it("a song's files: pair and zip, paths relative, the right extensions", async () => {
    const id = await librarySong(db, { file: false });
    await addFile(db, id);
    await addFile(db, id, {
      container: "zip",
      path: "Zips/Song.ZIP",
      audio_path: `${id.slice(5)}/audio.mp3`,
      cdg_path: `${id.slice(5)}/lyrics.cdg`,
    });
    expect(
      await db.sql("select container from public.library_files where video_id = $1 order by 1", [
        id,
      ]),
    ).toEqual([{ container: "pair" }, { container: "zip" }]);
  });

  it.each([
    ["an absolute path", { path: "/etc/passwd.cdg", cdg_path: "/etc/passwd.cdg" }],
    ["a .. segment", { cdg_path: "a/../../b.cdg" }],
    ["a leading ..", { audio_path: "../x.mp3" }],
    ["a backslash", { audio_path: "a\\..\\x.mp3" }],
    ["audio that is not .mp3", { audio_path: "a/b.wav" }],
    ["lyrics that are not .cdg", { cdg_path: "a/b.txt" }],
    ["a zip whose path is not .zip", { container: "zip", path: "a/b.cdg" }],
    ["a pair whose path is a .zip", { path: "a/b.zip" }],
    ["missing without missing_since", { status: "missing" }],
    ["missing_since on an ok file", { missing_since: "2026-11-01T00:00:00Z" }],
    ["error without a message", { status: "error" }],
    ["a message on an ok file", { error: "boom" }],
    ["a bad sha256", { cdg_sha256: "ABC" }],
    ["an unknown container", { container: "rar" }],
    ["an unknown status", { status: "gone" }],
  ])("library_files refuses %s", async (_label, over) => {
    const id = await librarySong(db, { file: false });
    await expect(addFile(db, id, over)).rejects.toThrow(/violates|invalid input/);
  });

  it("library_files: the song must exist; deleting it takes the files", async () => {
    await expect(addFile(db, "file:zzzzzzzzzzzzzzzz")).rejects.toThrow(/foreign key/);
    const id = await librarySong(db);
    await db.sql("delete from public.catalogue_videos where video_id = $1", [id]);
    expect(await db.sql("select 1 from public.library_files where video_id = $1", [id])).toEqual(
      [],
    );
  });

  it("a moved file is the same song: two paths can share a song and a hash", async () => {
    const id = await librarySong(db, { file: false });
    await addFile(db, id, { cdg_sha256: sha(999_001) });
    await addFile(db, id, { cdg_sha256: sha(999_001) });
    expect(
      await db.sql("select 1 from public.library_files where video_id = $1", [id]),
    ).toHaveLength(2);
    // ...but one path is one row.
    await expect(addFile(db, id, { path: "Artist/Song 1.cdg" })).rejects.toThrow(/duplicate key/);
  });

  it("library_scans: one requested and one running at a time; at most 200 problems", async () => {
    await db.sql("insert into public.library_scans (requested_by) values ('admin')");
    await expectError(
      db.sql("insert into public.library_scans (requested_by) values ('admin')"),
      /duplicate key/,
    );
    // "Scan now" twice is one request.
    await db.sql(
      "insert into public.library_scans (requested_by) values ('admin') on conflict do nothing",
    );
    expect(
      await db.sql("select 1 from public.library_scans where status = 'requested'"),
    ).toHaveLength(1);
    await db.sql(
      "update public.library_scans set status = 'running', started_at = now() where status = 'requested'",
    );
    await db.sql("insert into public.library_scans (requested_by) values ('worker')");
    await expectError(
      db.sql(
        "update public.library_scans set status = 'running', started_at = now() where status = 'requested'",
      ),
      /duplicate key/,
    );
    await db.sql(
      `update public.library_scans set status = 'done', finished_at = now(),
              summary = jsonb_build_object('files', 3, 'problems',
                (select jsonb_agg(i) from generate_series(1, 200) i))
        where status = 'running'`,
    );
    await expectError(
      db.sql(
        `update public.library_scans set summary = jsonb_build_object('problems',
                (select jsonb_agg(i) from generate_series(1, 201) i)) where status = 'done'`,
      ),
      /library_scans_summary/,
    );
    await expectError(
      db.sql("update public.library_scans set finished_at = null where status = 'done'"),
      /library_scans_times/,
    );
    await expectError(
      db.sql("insert into public.library_scans (requested_by, status) values ('x', 'running')"),
      /library_scans_times/,
    );
    await expectError(
      db.sql("insert into public.library_scans (requested_by, summary) values ('x', '[]')"),
      /library_scans_summary/,
    );
  });
});

/** An open room whose current item is `song` (queued by a guest), plus its people. */
async function playing(t: TestDb, song: string) {
  const room = await makeRoom(t, { open: true });
  const host = await hostAs(t, room.code, room.hostKey);
  const guest = await joinAs(t, room.code, "Nok");
  const [item] = await t.rpc<{ id: string }>(guest.user, "add_to_queue", {
    p_room_id: room.roomId,
    p_video_id: song,
  });
  await t.rpc(room.tv, "advance_queue", {
    p_room_id: room.roomId,
    p_expected_item_id: null,
    p_outcome: "done",
  });
  return { ...room, host, guest, itemId: item.id };
}

const media = (t: TestDb, user: string | null, item: string) =>
  t.rpcValue<string>(null, "media_item_for_tv", { p_user: user, p_item_id: item }, "service_role");

describe("media_item_for_tv", () => {
  it("the tv, the song playing now: its video id", async () => {
    const id = await librarySong(db);
    const p = await playing(db, id);
    expect(await media(db, p.tv, p.itemId)).toBe(id);
    // Paused still counts as playing now.
    await db.rpc(p.tv, "set_playback", { p_room_id: p.roomId, p_state: "paused" });
    expect(await media(db, p.tv, p.itemId)).toBe(id);
  });

  it("service_role only", async () => {
    const id = await librarySong(db);
    const p = await playing(db, id);
    await expectError(
      db.rpc(p.tv, "media_item_for_tv", { p_user: p.tv, p_item_id: p.itemId }),
      /permission denied/,
    );
    await expectError(
      db.rpc(null, "media_item_for_tv", { p_user: p.tv, p_item_id: p.itemId }, "anon"),
      /permission denied/,
    );
  });

  it("not_joined: no user, an unknown item, a stranger", async () => {
    const p = await playing(db, await librarySong(db));
    await expectError(media(db, null, p.itemId), "not_joined");
    await expectError(media(db, p.tv, crypto.randomUUID()), "not_joined");
    await expectError(media(db, newUser(), p.itemId), "not_joined");
    // The tv of another room is a stranger here.
    const other = await makeRoom(db, { open: true });
    await expectError(media(db, other.tv, p.itemId), "not_joined");
  });

  it("not_allowed: the host and guests are not the tv", async () => {
    const p = await playing(db, await librarySong(db));
    await expectError(media(db, p.host, p.itemId), "not_allowed");
    await expectError(media(db, p.guest.user, p.itemId), "not_allowed");
  });

  it("removed, room_ended", async () => {
    const id = await librarySong(db);
    const p = await playing(db, id);
    await db.rpc(p.tv, "remove_participant", {
      p_room_id: p.roomId,
      p_participant_id: p.guest.participantId,
    });
    await expectError(media(db, p.guest.user, p.itemId), "removed");

    const q = await playing(db, id);
    await ageRoom(db, q.roomId, 13);
    await expectError(media(db, q.tv, q.itemId), "room_ended");
    const r = await playing(db, id);
    await db.rpc(r.tv, "end_room", { p_room_id: r.roomId });
    await expectError(media(db, r.tv, r.itemId), "room_ended");
  });

  it("song_not_found: a waiting item, a finished one, a YouTube song", async () => {
    const id = await librarySong(db);
    const p = await playing(db, id);
    const [waiting] = await db.rpc<{ id: string }>(p.host, "add_to_queue", {
      p_room_id: p.roomId,
      p_video_id: await librarySong(db, { song: "Test Card Shuffle" }),
    });
    await expectError(media(db, p.tv, waiting.id), "song_not_found");
    await db.rpc(p.tv, "advance_queue", {
      p_room_id: p.roomId,
      p_expected_item_id: p.itemId,
      p_outcome: "done",
    });
    await expectError(media(db, p.tv, p.itemId), "song_not_found");
    expect(await media(db, p.tv, waiting.id)).toBeTruthy();

    const yt = videoId();
    await insertVideos(db, [{ video_id: yt, raw_title: "A - B", song: "B" }]);
    const y = await playing(db, yt);
    await expectError(media(db, y.tv, y.itemId), "song_not_found");
  });

  it("media_unavailable: not embeddable any more, or no ok file", async () => {
    const id = await librarySong(db);
    const p = await playing(db, id);
    await db.sql("update public.catalogue_videos set embeddable = false where video_id = $1", [id]);
    await expectError(media(db, p.tv, p.itemId), "media_unavailable");
    await db.sql("update public.catalogue_videos set embeddable = true where video_id = $1", [id]);
    await db.sql(
      "update public.library_files set status = 'missing', missing_since = now() where video_id = $1",
      [id],
    );
    await expectError(media(db, p.tv, p.itemId), "media_unavailable");
    await addFile(db, id); // a copy elsewhere is fine
    expect(await media(db, p.tv, p.itemId)).toBe(id);
  });

  it("a hidden song already playing still plays", async () => {
    const id = await librarySong(db);
    const p = await playing(db, id);
    await svc("admin_update_video", { p_video_id: id, p_changes: { hidden: true } });
    expect(await media(db, p.tv, p.itemId)).toBe(id);
  });
});

describe("existing functions with library songs", () => {
  let t: TestDb;
  let lib: string;
  let yt: string;
  beforeAll(async () => {
    t = await freshDb();
    // A fresh catalogue: one starred YouTube channel, one unstarred, one library song.
    await t.sql(
      "insert into public.channels (channel_id, title, starred) values ('UCstar', 'Star', true), ('UCplain', 'Plain', false)",
    );
    yt = videoId();
    await insertVideos(t, [
      {
        video_id: yt,
        channel_id: "UCplain",
        raw_title: "Zed - Lantern Song",
        song: "Lantern Song",
        artist: "Zed",
        duration_seconds: 200,
      },
      {
        video_id: videoId(),
        channel_id: "UCstar",
        raw_title: "Ann - Other",
        song: "Other",
        artist: "Ann",
        duration_seconds: 200,
      },
    ]);
    lib = await librarySong(t, { song: "Lantern Parade", artist: "Basement Tape Club" });
  });
  afterAll(async () => {
    await t.close();
  });

  it("search finds it, ranked with the starred channels, and the default list has it", async () => {
    const room = await makeRoom(t, { open: true });
    const found = await t.rpc<{
      video_id: string;
      source: string;
      channel_title: string;
      thumbnail_url: string | null;
      starred_channel: boolean;
    }>(room.tv, "search_catalogue", { p_query: "lantern" });
    expect(found.map((s) => s.video_id)).toEqual([lib, yt]);
    expect(found[0]).toMatchObject({
      source: "library",
      channel_title: "My karaoke files",
      thumbnail_url: null,
      starred_channel: true,
    });
    const all = await t.rpc<{ video_id: string }>(room.tv, "search_catalogue", { p_query: "" });
    expect(all.map((s) => s.video_id)).toContain(lib);
  });

  it("get_songs and the songs view return it; hiding it takes it out of both, and search", async () => {
    const room = await makeRoom(t, { open: true });
    expect((await t.rpc(room.tv, "get_songs", { p_video_ids: [lib] })).length).toBe(1);
    expect(await t.sql("select source from public.songs where video_id = $1", [lib])).toEqual([
      { source: "library" },
    ]);
    const other = await librarySong(t, { song: "Hide Me Polka" });
    await t.rpc(
      null,
      "admin_update_video",
      { p_video_id: other, p_changes: { hidden: true } },
      "service_role",
    );
    expect(await t.rpc(room.tv, "get_songs", { p_video_ids: [other] })).toEqual([]);
    expect(await t.rpc(room.tv, "search_catalogue", { p_query: "hide me polka" })).toEqual([]);
    await expectError(
      t.rpc(room.tv, "add_to_queue", { p_room_id: room.roomId, p_video_id: other }),
      "song_not_found",
    );
  });

  it("queue, snapshot, rate, report: like any song", async () => {
    const p = await playing(t, lib);
    const snap = await t.rpcValue<{
      queue: { song: Record<string, unknown> }[];
    }>(p.tv, "room_snapshot", { p_room_id: p.roomId });
    expect(snap!.queue[0].song).toMatchObject({
      videoId: lib,
      source: "library",
      channelTitle: "My karaoke files",
      thumbnailUrl: null,
      starredChannel: true,
    });
    await t.rpc(p.host, "rate_song", { p_item_id: p.itemId, p_score: 5 });
    await t.rpc(p.guest.user, "report_song", {
      p_room_id: p.roomId,
      p_video_id: lib,
      p_reason: "wrong_song",
    });
    const reports = await t.rpc<{ video_id: string }>(
      null,
      "admin_list_song_reports",
      {},
      "service_role",
    );
    expect(reports.map((r) => r.video_id)).toContain(lib);
  });

  it("a failed library song: the item fails, a failure report is filed, that room refuses it", async () => {
    const song = await librarySong(t, { song: "Fail Polka" });
    const p = await playing(t, song);
    await t.rpc(p.tv, "advance_queue", {
      p_room_id: p.roomId,
      p_expected_item_id: p.itemId,
      p_outcome: "failed",
    });
    expect(
      await t.sql(
        "select video_id, checked_at from public.video_failure_reports where video_id = $1",
        [song],
      ),
    ).toEqual([{ video_id: song, checked_at: null }]);
    await expectError(
      t.rpc(p.host, "add_to_queue", { p_room_id: p.roomId, p_video_id: song }),
      "not_embeddable",
    );
    // The catalogue is untouched: other rooms still play it.
    expect(
      await t.sql("select embeddable from public.catalogue_videos where video_id = $1", [song]),
    ).toEqual([{ embeddable: true }]);
  });

  it("a library song that lost its files (not embeddable) is refused, and skipped if already queued", async () => {
    const song = await librarySong(t, { song: "Gone Polka" });
    const room = await makeRoom(t, { open: true });
    const host = await hostAs(t, room.code, room.hostKey);
    await t.rpc(host, "add_to_queue", { p_room_id: room.roomId, p_video_id: song });
    await t.sql("update public.catalogue_videos set embeddable = false where video_id = $1", [
      song,
    ]);
    await expectError(
      t.rpc(host, "add_to_queue", { p_room_id: room.roomId, p_video_id: song }),
      "not_embeddable",
    );
    const next = await t.rpcValue(room.tv, "advance_queue", {
      p_room_id: room.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    expect(next).toBeNull();
    expect(
      await t.sql("select status from public.queue_items where room_id = $1", [room.roomId]),
    ).toEqual([{ status: "failed" }]);
  });

  it("song lists take library songs", async () => {
    const list = await t.rpcValue<string>(
      null,
      "admin_upsert_song_list",
      {
        p_id: null,
        p_title: "Our files",
        p_description: null,
        p_theme_id: null,
        p_published: true,
      },
      "service_role",
    );
    expect(
      await t.rpcValue(
        null,
        "admin_add_to_song_list",
        { p_id: list, p_video_ids: [lib] },
        "service_role",
      ),
    ).toBe(1);
    const room = await makeRoom(t, { open: true });
    const songs = await t.rpc<{ video_id: string }>(room.tv, "get_song_list", { p_list_id: list });
    expect(songs.map((s) => s.video_id)).toEqual([lib]);
  });

  it("curators edit, lock and hide library songs, but can never change their source", async () => {
    const song = await librarySong(t, { song: "Edit Polka" });
    const [row] = await t.rpc<{ artist: string; locked: boolean; source: string }>(
      null,
      "admin_update_video",
      { p_video_id: song, p_changes: { artist: "Fixed Artist" } },
      "service_role",
    );
    expect(row).toMatchObject({ artist: "Fixed Artist", locked: true, source: "library" });
    await expectError(
      t.rpc(
        null,
        "admin_update_video",
        { p_video_id: song, p_changes: { source: "manual" } },
        "service_role",
      ),
      "invalid_edit",
    );
    // In a bulk edit with a pasted song, the whole call changes nothing.
    const pasted = videoId();
    await insertVideos(t, [{ video_id: pasted, raw_title: "x", song: "x", source: "link" }]);
    await expectError(
      t.rpc(
        null,
        "admin_update_videos",
        { p_video_ids: [pasted, song], p_changes: { source: "manual" } },
        "service_role",
      ),
      "invalid_edit",
    );
    expect(
      await t.sql(
        "select source from public.catalogue_videos where video_id = any($1) order by source",
        [[pasted, song]],
      ),
    ).toEqual([{ source: "library" }, { source: "link" }]);
    // The guard keeps curation against a scanner-style upsert.
    await t.sql(
      `insert into public.catalogue_videos (video_id, channel_id, raw_title, artist, song, source)
       values ($1, $2, 'raw', 'Scanner Artist', 'Edit Polka', 'library')
       on conflict (video_id) do update set artist = excluded.artist, raw_title = excluded.raw_title`,
      [song, LIBRARY],
    );
    expect(
      await t.sql("select artist, raw_title from public.catalogue_videos where video_id = $1", [
        song,
      ]),
    ).toEqual([{ artist: "Fixed Artist", raw_title: "raw" }]);
    // Hide works through the report path too.
    expect(
      await t.rpcValue(
        null,
        "admin_resolve_song_reports",
        { p_video_ids: [song], p_action: "hide" },
        "service_role",
      ),
    ).toBe(1);
  });

  it("admin search filters by the library channel", async () => {
    const rows = await t.rpc<{ video_id: string }>(
      null,
      "admin_search_catalogue",
      {
        p_query: "",
        p_channel_id: LIBRARY,
        p_language: "any",
        p_state: "all",
        p_limit: 200,
        p_offset: 0,
      },
      "service_role",
    );
    expect(rows.length).toBeGreaterThan(0);
    const ids = rows.map((r) => r.video_id);
    expect(ids.every((id) => id.startsWith("file:"))).toBe(true);
    expect(ids).toContain(lib);
  });
});

describe("down file", () => {
  it("refuses while library songs are in use, then undoes 0014; 0014 applies again", async () => {
    const scratch = new TestDb(await buildDb());
    const down = path.join(ROLLBACKS_DIR, `${MIGRATION}.down.sql`);
    try {
      const id = await librarySong(scratch);
      await librarySong(scratch, { song: "Unused" });
      const p = await playing(scratch, id);
      await expect(applyFile(scratch.pg, down)).rejects.toThrow(
        /library songs are still in use: 1 queue items, 0 song list items, 0 song reports, 0 failure reports/,
      );
      // Nothing changed.
      expect(
        await scratch.sql(
          "select count(*)::int as n from public.catalogue_videos where source = 'library'",
        ),
      ).toEqual([{ n: 2 }]);
      expect(
        await scratch.sql("select to_regclass('public.library_files') is not null as t"),
      ).toEqual([{ t: true }]);

      // A report, a list item and a failure report each block it too.
      await scratch.sql("delete from public.rooms where id = $1", [p.roomId]);
      await scratch.sql(
        "insert into public.song_reports (video_id, user_id, reason) values ($1, gen_random_uuid(), 'other')",
        [id],
      );
      await expect(applyFile(scratch.pg, down)).rejects.toThrow(/1 song reports/);
      await scratch.sql("delete from public.song_reports");

      await applyFile(scratch.pg, down);
      expect(
        await scratch.sql(
          `select to_regclass('public.library_files') as files, to_regclass('public.library_scans') as scans,
                  to_regprocedure('public.media_item_for_tv(uuid, uuid)') as fn,
                  (select count(*)::int from public.catalogue_videos where video_id like 'file:%') as songs,
                  (select count(*)::int from public.channels where channel_id = 'encore-library') as channel`,
        ),
      ).toEqual([{ files: null, scans: null, fn: null, songs: 0, channel: 0 }]);
      // 0013's checks are back.
      await expectError(
        scratch.sql(
          "insert into public.catalogue_videos (video_id, raw_title, song, source) values ('file:abcdefghijklmnop', 'x', 'x', 'library')",
        ),
        /violates check constraint/,
      );
      await scratch.sql(
        "insert into public.sync_state (channel_id) select channel_id from public.channels where channel_id not in (select channel_id from public.sync_state) limit 1",
      );

      await applyFile(scratch.pg, path.join(MIGRATIONS_DIR, `${MIGRATION}.sql`));
      expect(await librarySong(scratch)).toMatch(/^file:/);
    } finally {
      await scratch.close();
    }
  }, 60_000);
});

describe("trusted screens", () => {
  /** An open room whose current item is `song`; its tv trusted or not. */
  async function party(t: TestDb, song: string, trusted: boolean) {
    const room = await makeRoom(t, { open: true, trusted });
    const host = await hostAs(t, room.code, room.hostKey);
    const guest = await joinAs(t, room.code, "Nok");
    return { ...room, host, guest };
  }

  it("trusted_tv_devices: service-only", async () => {
    const [p] = await db.sql<Record<string, boolean>>(
      `select relrowsecurity as rls,
              has_table_privilege('authenticated', 'public.trusted_tv_devices', 'select') as auth,
              has_table_privilege('anon', 'public.trusted_tv_devices', 'select') as anon,
              has_table_privilege('service_role', 'public.trusted_tv_devices', 'select,insert,update,delete') as svc
         from pg_class where oid = 'public.trusted_tv_devices'::regclass`,
    );
    expect(p).toEqual({ rls: true, auth: false, anon: false, svc: true });
    expect(
      await db.sql("select 1 from pg_policies where tablename = 'trusted_tv_devices'"),
    ).toEqual([]);
    await expectError(
      db.sql(
        "insert into public.trusted_tv_devices (user_id, label) values (gen_random_uuid(), '  ')",
      ),
      /violates check/,
    );
  });

  it("media_item_for_tv: the room's tv on an untrusted or revoked screen gets tv_not_trusted", async () => {
    const id = await librarySong(db);
    const room = await makeRoom(db, { open: true, trusted: false });
    // Queued while trusted, then the screen is not: a stranger's room can't mint tickets.
    await trust(db, room.tv);
    const [item] = await db.rpc<{ id: string }>(room.tv, "add_to_queue", {
      p_room_id: room.roomId,
      p_video_id: id,
    });
    await db.rpc(room.tv, "advance_queue", {
      p_room_id: room.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    expect(await media(db, room.tv, item.id)).toBe(id);
    await db.sql("update public.trusted_tv_devices set revoked_at = now() where user_id = $1", [
      room.tv,
    ]);
    await expectError(media(db, room.tv, item.id), "tv_not_trusted");
    // A stranger's own room, own tv, own session: still not trusted.
    const stranger = await makeRoom(db, { open: true, trusted: false });
    await expectError(
      db.rpc(stranger.tv, "add_to_queue", { p_room_id: stranger.roomId, p_video_id: id }),
      "tv_not_trusted",
    );
    await trust(db, room.tv); // allowed again
    expect(await media(db, room.tv, item.id)).toBe(id);
  });

  it("add_to_queue: library songs only in a room whose tv is trusted; YouTube songs anywhere", async () => {
    const id = await librarySong(db);
    const yt = videoId();
    await insertVideos(db, [{ video_id: yt, raw_title: "A - B", song: "B" }]);
    const p = await party(db, id, false);
    for (const [user, args] of [
      [p.guest.user, {}],
      [p.host, { p_singer_name: "Grandma" }],
      [p.tv, {}],
    ] as const)
      await expectError(
        db.rpc(user, "add_to_queue", { p_room_id: p.roomId, p_video_id: id, ...args }),
        "tv_not_trusted",
      );
    await db.rpc(p.guest.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: yt });
    const ok = await party(db, id, true);
    await db.rpc(ok.guest.user, "add_to_queue", { p_room_id: ok.roomId, p_video_id: id });
  });

  it("start_next skips a waiting library song once the tv is no longer trusted", async () => {
    const id = await librarySong(db);
    const yt = videoId();
    await insertVideos(db, [{ video_id: yt, raw_title: "A - B", song: "B" }]);
    const p = await party(db, id, true);
    await db.rpc(p.guest.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: id });
    await db.rpc(p.guest.user, "add_to_queue", { p_room_id: p.roomId, p_video_id: yt });
    await db.sql("update public.trusted_tv_devices set revoked_at = now() where user_id = $1", [
      p.tv,
    ]);
    const next = await db.rpcValue<string>(p.tv, "advance_queue", {
      p_room_id: p.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    expect(
      await db.sql(
        "select video_id, status from public.queue_items where room_id = $1 order by position",
        [p.roomId],
      ),
    ).toEqual([
      { video_id: id, status: "failed" },
      { video_id: yt, status: "playing" },
    ]);
    expect(next).toBeTruthy();
  });

  it("strangers never see library titles: search, get_songs, lists", async () => {
    const t = await freshDb();
    try {
      const id = await librarySong(t, { song: "Lantern Polka", duration: 200 });
      const yt = videoId();
      await insertVideos(t, [
        {
          video_id: yt,
          raw_title: "Zed - Lantern Song",
          song: "Lantern Song",
          duration_seconds: 200,
        },
      ]);
      const list = await t.rpcValue<string>(
        null,
        "admin_upsert_song_list",
        {
          p_id: null,
          p_title: "Mixed",
          p_description: null,
          p_theme_id: null,
          p_published: true,
        },
        "service_role",
      );
      await t.rpc(
        null,
        "admin_add_to_song_list",
        { p_id: list, p_video_ids: [id, yt] },
        "service_role",
      );

      const untrusted = await makeRoom(t, { open: true, trusted: false });
      const guest = await joinAs(t, untrusted.code, "Stranger");
      const ids = async (user: string, fn: string, args: Record<string, unknown>) =>
        (await t.rpc<{ video_id: string }>(user, fn, args)).map((r) => r.video_id);
      expect(await ids(guest.user, "search_catalogue", { p_query: "lantern" })).toEqual([yt]);
      expect(await ids(guest.user, "search_catalogue", { p_query: "" })).not.toContain(id);
      expect(await ids(guest.user, "get_songs", { p_video_ids: [id, yt] })).toEqual([yt]);
      expect(await ids(guest.user, "get_song_list", { p_list_id: list })).toEqual([yt]);
      expect(
        (
          await t.rpc<{ id: string; song_count: number }>(guest.user, "get_song_lists", {
            p_room_id: untrusted.roomId,
          })
        ).find((l) => l.id === list)?.song_count,
      ).toBe(1);

      const home = await makeRoom(t, { open: true });
      const member = await joinAs(t, home.code, "Family");
      expect(await ids(member.user, "search_catalogue", { p_query: "lantern" })).toEqual([id, yt]);
      expect(await ids(member.user, "get_songs", { p_video_ids: [id, yt] })).toEqual([id, yt]);
      expect(await ids(member.user, "get_song_list", { p_list_id: list })).toEqual([id, yt]);
      expect(
        (
          await t.rpc<{ id: string; song_count: number }>(member.user, "get_song_lists", {
            p_room_id: home.roomId,
          })
        ).find((l) => l.id === list)?.song_count,
      ).toBe(2);
      // Leaving the trusted room's party (it ended): back to strangers' view.
      await t.rpc(home.tv, "end_room", { p_room_id: home.roomId });
      await expectError(
        t.rpc(member.user, "search_catalogue", { p_query: "lantern" }),
        "not_joined",
      );
    } finally {
      await t.close();
    }
  }, 60_000);

  it("the scanner's text[] lookups: any character in a path, service_role only", async () => {
    const id = await librarySong(db, { file: false });
    const odd = 'Weird "Al" Yankovic/Eat It, (Live).cdg';
    await addFile(db, id, {
      path: odd,
      cdg_path: odd,
      audio_path: 'Weird "Al" Yankovic/Eat It, (Live).mp3',
    });
    const rows = await db.rpc<{ path: string }>(
      null,
      "library_files_by_paths",
      { p_paths: [odd, "nope.cdg"] },
      "service_role",
    );
    expect(rows.map((r) => r.path)).toEqual([odd]);
    await db.sql("update public.catalogue_videos set artist = $2 where video_id = $1", [
      id,
      'Weird "Al" Yankovic',
    ]);
    expect(
      await db.rpc(
        null,
        "library_known_artists",
        { p_names: ['Weird "Al" Yankovic', "Nobody"] },
        "service_role",
      ),
    ).toEqual([{ artist: 'Weird "Al" Yankovic' }]);
    await expectError(
      db.rpc(newUser(), "library_files_by_paths", { p_paths: [odd] }),
      /permission denied/,
    );
  });
});

describe("0014 on a database already at 0013, with a live party", () => {
  it("applies over it: the party goes on, YouTube songs queue, nothing is lost", async () => {
    const files = migrationFiles();
    const at = files.findIndex((f) => f.startsWith("20261129100000_"));
    expect(at).toBeGreaterThan(0);
    let pg = (await buildDb({ migrate: false })) as PGlite;
    for (const f of files.slice(0, at)) {
      const next = (await pg.clone()) as PGlite;
      await pg.close();
      pg = next;
      await applyFile(pg, path.join(MIGRATIONS_DIR, f));
    }
    const fresh = (await pg.clone()) as PGlite; // a fresh session, as harness.ts does
    await pg.close();
    let old = new TestDb(fresh);
    const v = [videoId("u"), videoId("u"), videoId("u")];
    await insertVideos(
      old,
      v.map((x) => ({ video_id: x, raw_title: x, song: x })),
    );
    const room = await baseMakeRoom(old, { open: true });
    const guest = await joinAs(old, room.code, "G");
    await old.rpc(guest.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: v[0] });
    await old.rpc(guest.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: v[1] });
    await old.rpc(room.tv, "advance_queue", {
      p_room_id: room.roomId,
      p_expected_item_id: null,
      p_outcome: "done",
    });
    const before = await old.sql(
      "select video_id, status, position from public.queue_items order by position",
    );

    const next = (await old.pg.clone()) as PGlite;
    await old.close();
    await applyFile(next, path.join(MIGRATIONS_DIR, files[at]));
    old = new TestDb((await next.clone()) as PGlite);
    await next.close();
    try {
      expect(
        await old.sql(
          "select video_id, status, position from public.queue_items order by position",
        ),
      ).toEqual(before);
      await old.rpc(guest.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: v[2] });
      const snap = await old.rpcValue<{ queue: { song: { videoId: string } }[] }>(
        guest.user,
        "room_snapshot",
        { p_room_id: room.roomId },
      );
      expect(snap!.queue.map((q) => q.song.videoId)).toEqual([v[0], v[1], v[2]]);
      expect(await old.rpc(guest.user, "search_catalogue", { p_query: "" })).not.toEqual([]);
      // The pre-existing tv isn't trusted: library songs wait for "Allow this screen".
      const lib = await librarySong(old);
      await expectError(
        old.rpc(guest.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: lib }),
        "tv_not_trusted",
      );
      await trust(old, room.tv);
      await old.rpc(guest.user, "add_to_queue", { p_room_id: room.roomId, p_video_id: lib });
    } finally {
      await old.close();
    }
  }, 60_000);
});

describe("library_reconcile_availability", () => {
  it("sets embeddable from 'has an ok file', both ways, library songs only; service_role only", async () => {
    const t = await freshDb();
    try {
      const on = await librarySong(t, { embeddable: false }); // ok file, but left off
      const off = await librarySong(t, { song: "No File" }); // on, but its file is missing
      await t.sql(
        "update public.library_files set status = 'missing', missing_since = now() where video_id = $1",
        [off],
      );
      const fine = await librarySong(t, { song: "Fine" });
      const yt = videoId();
      await insertVideos(t, [{ video_id: yt, raw_title: "A - B", song: "B", embeddable: false }]);
      expect(await t.rpc(null, "library_reconcile_availability", {}, "service_role")).toEqual([
        { turned_on: 1, turned_off: 1 },
      ]);
      const rows = await t.sql<{ video_id: string; embeddable: boolean }>(
        "select video_id, embeddable from public.catalogue_videos where video_id = any($1)",
        [[on, off, fine, yt]],
      );
      expect(Object.fromEntries(rows.map((r) => [r.video_id, r.embeddable]))).toEqual({
        [on]: true,
        [off]: false,
        [fine]: true,
        [yt]: false, // YouTube songs untouched
      });
      expect(await t.rpc(null, "library_reconcile_availability", {}, "service_role")).toEqual([
        { turned_on: 0, turned_off: 0 },
      ]);
      await expectError(
        t.rpc(newUser(), "library_reconcile_availability", {}),
        /permission denied/,
      );
    } finally {
      await t.close();
    }
  }, 60_000);
});
