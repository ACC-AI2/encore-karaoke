// @vitest-environment node
// Catalogue export and import (src/lib/youtube/catalogue-transfer.ts) end to end on the
// real migrations: one database exports, a fresh one (seeded channels and all) imports.
// The store below does what SupabaseCatalogueTransferStore asks PostgREST for, as the
// service role; the upsert is PostgREST's (insert ... on conflict do nothing / do update
// set <sent columns>), so the generated search columns, the starred trigger and the
// curation guard run as they do for a real import.
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import {
  CatalogueFormatError,
  exportCatalogue,
  importCatalogue,
  readCatalogueLines,
  type CatalogueExportSource,
  type CatalogueImportTarget,
  type ExportChannel,
  type LocalSyncState,
  type LocalVideo,
} from "../../src/lib/youtube/catalogue-transfer";
import type { ChannelUpsert, SyncStateRow, VideoRow } from "../../src/lib/youtube/sync";
import { freshDb, insertChannel, joinAs, makeRoom, type TestDb } from "./harness";

type Row = Record<string, unknown>;
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : ((v as string | null) ?? null));

const VIDEO_COLS = [
  "video_id",
  "channel_id",
  "raw_title",
  "artist",
  "song",
  "version_tags",
  "duration_seconds",
  "language",
  "embeddable",
  "thumbnail_url",
  "source",
  "published_at",
  "last_checked",
];

function videoFromDb(r: Row): VideoRow {
  return {
    videoId: String(r.video_id),
    channelId: (r.channel_id as string | null) ?? null,
    rawTitle: String(r.raw_title),
    artist: (r.artist as string | null) ?? null,
    song: String(r.song),
    versionTags: (r.version_tags as string[]) ?? [],
    durationSeconds: (r.duration_seconds as number | null) ?? null,
    language: (r.language as VideoRow["language"]) ?? null,
    embeddable: r.embeddable === true,
    thumbnailUrl: (r.thumbnail_url as string | null) ?? null,
    source: r.source as VideoRow["source"],
    publishedAt: iso(r.published_at),
    lastChecked: iso(r.last_checked),
  };
}

/** SupabaseCatalogueTransferStore's queries, in SQL, as the service role. */
class PgTransferStore implements CatalogueExportSource, CatalogueImportTarget {
  writes = 0;
  constructor(private readonly db: TestDb) {}

  private q<R = Row>(sql: string, params: unknown[] = []): Promise<R[]> {
    return this.db.as(null, async (tx) => (await tx.query<R>(sql, params)).rows, "service_role");
  }

  async listExportChannels(): Promise<ExportChannel[]> {
    const rows = await this.q(
      `select c.channel_id, c.title, c.handle, c.thumbnail_url, c.language, c.starred, c.kids_safe,
              s.channel_id as s_id, s.status, s.uploads_playlist_id, s.last_full_sync, s.last_refresh
         from public.channels c left join public.sync_state s using (channel_id)
        where c.channel_id <> 'encore-library' order by c.channel_id`,
    );
    return rows.map((r) => ({
      channelId: String(r.channel_id),
      title: (r.title as string | null) ?? null,
      handle: (r.handle as string | null) ?? null,
      thumbnailUrl: (r.thumbnail_url as string | null) ?? null,
      language: (r.language as ExportChannel["language"]) ?? null,
      starred: r.starred === true,
      kidsSafe: r.kids_safe === true,
      sync: r.s_id
        ? {
            status: r.status as SyncStateRow["status"],
            uploadsPlaylistId: (r.uploads_playlist_id as string | null) ?? null,
            lastFullSync: iso(r.last_full_sync),
            lastRefresh: iso(r.last_refresh),
          }
        : null,
    }));
  }

  async pageExportVideos(after: string | null, limit: number) {
    const rows = await this.q(
      `select ${VIDEO_COLS.join(", ")} from public.catalogue_videos
        where source in ('sync', 'manual', 'search') and embeddable and not hidden
          and recheck_missing_since is null and ($1::text is null or video_id > $1)
        order by video_id limit $2`,
      [after, limit],
    );
    return rows.map(videoFromDb);
  }

  async existingChannels(ids: string[]) {
    const rows = await this.q(
      "select channel_id from public.channels where channel_id = any($1::text[])",
      [ids],
    );
    return new Set(rows.map((r) => String(r.channel_id)));
  }

  async syncStates(ids: string[]) {
    const rows = await this.q(
      `select channel_id, status, next_page_token, videos_seen, last_full_sync
         from public.sync_state where channel_id = any($1::text[])`,
      [ids],
    );
    return new Map<string, LocalSyncState>(
      rows.map((r) => [
        String(r.channel_id),
        {
          channelId: String(r.channel_id),
          status: r.status as SyncStateRow["status"],
          nextPageToken: (r.next_page_token as string | null) ?? null,
          videosSeen: Number(r.videos_seen),
          lastFullSync: iso(r.last_full_sync),
        },
      ]),
    );
  }

  async insertChannel(c: ChannelUpsert) {
    this.writes++;
    await this.q(
      `insert into public.channels (channel_id, title, handle, thumbnail_url, language, starred, kids_safe)
       values ($1, $2, $3, $4, $5, $6, $7) on conflict (channel_id) do nothing`,
      [c.channelId, c.title, c.handle, c.thumbnailUrl, c.language, c.starred, c.kidsSafe],
    );
  }

  async insertSyncState(s: Omit<SyncStateRow, "lastError" | "nextPageToken">) {
    this.writes++;
    await this.q(
      `insert into public.sync_state
         (channel_id, uploads_playlist_id, status, videos_seen, last_full_sync, last_refresh)
       values ($1, $2, $3, $4, $5, $6) on conflict (channel_id) do nothing`,
      [s.channelId, s.uploadsPlaylistId, s.status, s.videosSeen, s.lastFullSync, s.lastRefresh],
    );
  }

  async markSyncedIfUntouched(
    channelId: string,
    p: Pick<SyncStateRow, "uploadsPlaylistId" | "lastFullSync" | "lastRefresh" | "videosSeen">,
  ) {
    this.writes++;
    const rows = await this.q(
      `update public.sync_state
          set status = 'synced', uploads_playlist_id = coalesce($2, uploads_playlist_id),
              last_full_sync = $3, last_refresh = $4, videos_seen = $5, last_error = null
        where channel_id = $1 and status = 'pending' and next_page_token is null
          and last_full_sync is null and videos_seen = 0
        returning channel_id`,
      [channelId, p.uploadsPlaylistId, p.lastFullSync, p.lastRefresh, p.videosSeen],
    );
    return rows.length === 1;
  }

  async localVideos(ids: string[]) {
    const rows = await this.q(
      `select ${VIDEO_COLS.join(", ")}, locked, hidden from public.catalogue_videos
        where video_id = any($1::text[])`,
      [ids],
    );
    return new Map<string, LocalVideo>(
      rows.map((r) => [
        String(r.video_id),
        { ...videoFromDb(r), locked: r.locked === true, hidden: r.hidden === true },
      ]),
    );
  }

  async upsertVideos(rows: VideoRow[], mode: "replace" | "insert-missing") {
    this.writes++;
    const json = rows.map((v) => ({
      video_id: v.videoId,
      channel_id: v.channelId,
      raw_title: v.rawTitle,
      artist: v.artist,
      song: v.song,
      version_tags: v.versionTags,
      duration_seconds: v.durationSeconds,
      language: v.language,
      embeddable: v.embeddable,
      thumbnail_url: v.thumbnailUrl,
      source: v.source,
      published_at: v.publishedAt,
      last_checked: v.lastChecked,
    }));
    const set = VIDEO_COLS.filter((c) => c !== "video_id")
      .map((c) => `${c} = excluded.${c}`)
      .join(", ");
    await this.q(
      `insert into public.catalogue_videos (${VIDEO_COLS.join(", ")})
       select ${VIDEO_COLS.map((c) => `t.${c}`).join(", ")}
         from jsonb_populate_recordset(null::public.catalogue_videos, $1::jsonb) t
       on conflict (video_id) do ${mode === "insert-missing" ? "nothing" : `update set ${set}`}`,
      [JSON.stringify(json)],
    );
  }
}

// ---------------------------------------------------------------------------
// The exporting household

const SING_KING = "UCwTRjvjVge51X-ILJ4i22ew"; // seeded by migration 8 (pending)
const GMM = "UCHmKRqvKPYVx23RJ8uF6AtA"; // seeded
const NEWCH = "UCnewnewnewnewnewnewnew1"; // not seeded: the import adds it
const HALF = "UChalfhalfhalfhalfhalfh1"; // the exporter's sync is unfinished
const PASTED_ONLY = "UCpastedpastedpastedpas1"; // stored for a guest's paste: left out
const LIB = "file:abcdefghijklmnop";

const SYNCED_AT = "2026-11-28T07:58:35.042Z";
const REFRESHED_AT = "2026-11-29T21:00:37.701Z";
const CHECKED = "2026-11-29T21:00:00.000Z";
// What the export writes for those: the UTC date at midnight (no time of day).
const SYNCED_DAY = "2026-11-28T00:00:00.000Z";
const REFRESHED_DAY = "2026-11-29T00:00:00.000Z";
const thumb = (id: string) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

async function adminEdit(db: TestDb, id: string, changes: unknown) {
  await db.as(
    null,
    (tx) =>
      tx.query("select public.admin_update_video($1, $2::jsonb)", [id, JSON.stringify(changes)]),
    "service_role",
  );
}

async function insertRows(db: TestDb, rows: Row[]) {
  await db.sql(
    `insert into public.catalogue_videos
       (video_id, channel_id, raw_title, artist, song, version_tags, duration_seconds, language,
        embeddable, thumbnail_url, source, published_at, last_checked)
     select video_id, channel_id, raw_title, artist, song, version_tags, duration_seconds, language,
            embeddable, thumbnail_url, source, published_at, last_checked
       from jsonb_populate_recordset(null::public.catalogue_videos, $1::jsonb)`,
    [JSON.stringify(rows)],
  );
}

function row(id: string, channel: string | null, over: Row = {}): Row {
  return {
    video_id: id,
    channel_id: channel,
    raw_title: `Artist ${id} - Song ${id} (Karaoke Version)`,
    artist: `Artist ${id}`,
    song: `Song ${id}`,
    version_tags: ["karaoke"],
    duration_seconds: 210,
    language: "en",
    embeddable: true,
    thumbnail_url: thumb(id),
    source: "sync",
    published_at: "2026-01-02T03:04:05Z",
    last_checked: CHECKED,
    ...over,
  };
}

async function exporter(): Promise<TestDb> {
  const db = await freshDb();
  await insertChannel(db, NEWCH, "New Karaoke", true);
  await insertChannel(db, HALF, "Half Karaoke", false);
  await insertChannel(db, PASTED_ONLY, "Some Vlog", false);
  await db.sql(
    `update public.channels set thumbnail_url = 'https://yt3.ggpht.com/abc=s800-c-k' where channel_id = $1`,
    [NEWCH],
  );
  await db.sql(
    `update public.sync_state set status = 'synced', uploads_playlist_id = 'UU' || substr(channel_id, 3),
            last_full_sync = $1, last_refresh = $2, videos_seen = 3`,
    [SYNCED_AT, REFRESHED_AT],
  );
  await db.sql(
    `insert into public.sync_state (channel_id, status, uploads_playlist_id, last_full_sync, last_refresh)
     values ($1, 'synced', 'UUnewnewnewnewnewnewnew1', $2, $3), ($4, 'syncing', null, null, null)`,
    [NEWCH, SYNCED_AT, REFRESHED_AT, HALF],
  );
  await insertRows(db, [
    row("aaaaaaaaaa1", SING_KING),
    row("aaaaaaaaaa2", SING_KING, { language: null, version_tags: [] }),
    row("bbbbbbbbbb1", GMM, {
      language: "th",
      raw_title: "คาราโอเกะ ทางของฝุ่น - อะตอม ชนกันต์",
      artist: "อะตอม ชนกันต์",
      song: "ทางของฝุ่น",
    }),
    row("cccccccccc1", NEWCH, { duration_seconds: null, published_at: null }),
    row("cccccccccc2", NEWCH, { source: "search" }),
    row("dddddddddd1", HALF),
    // Left out:
    row("xxxxxxxxxx1", SING_KING, { embeddable: false }), // dead
    row("xxxxxxxxxx2", SING_KING), // hidden below
    row("xxxxxxxxxx3", PASTED_ONLY, { source: "link" }), // a guest's paste
    row("xxxxxxxxxx4", SING_KING), // missing once below
    row(LIB, "encore-library", { source: "library", thumbnail_url: null }),
  ]);
  // Curation: a hand edit (locked) with a note: the edit travels, the note and lock don't.
  await adminEdit(db, "aaaaaaaaaa1", {
    artist: "Fixed Artist",
    song: "Fixed Song",
    note: "private note: ask Mum about this one",
  });
  await adminEdit(db, "xxxxxxxxxx2", { hidden: true });
  await db.sql(
    `update public.catalogue_videos set recheck_missing_since = now() where video_id = 'xxxxxxxxxx4'`,
  );
  return db;
}

async function tmp(name: string) {
  return join(await mkdtemp(join(tmpdir(), "encore-transfer-")), name);
}

function fileLines(file: string): Row[] {
  return gunzipSync(readFileSync(file))
    .toString("utf8")
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as Row);
}

const FIXED_NOW = () => new Date("2026-11-30T12:00:00.000Z");

let source: TestDb;
let file: string;

beforeAll(async () => {
  source = await exporter();
  file = await tmp("catalogue.ndjson.gz");
  await exportCatalogue(new PgTransferStore(source), file, { now: FIXED_NOW, pageSize: 2 });
}, 30_000);

describe("export", () => {
  it("writes the header, then channels by id, then videos by id", () => {
    const lines = fileLines(file);
    expect(lines[0]).toEqual({
      type: "header",
      format: "encore-catalogue",
      version: 1,
      exportedAt: "2026-11-30T00:00:00.000Z",
      counts: {
        channels: 7,
        videos: 6,
        videosByLanguage: { en: 4, th: 1, id: 0, other: 0, none: 1 },
      },
    });
    const types = lines.map((l) => l.type);
    expect(types).toEqual(["header", ...Array(7).fill("channel"), ...Array(6).fill("video")]);
    const channelIds = lines.filter((l) => l.type === "channel").map((l) => l.channelId);
    expect(channelIds).toEqual([...channelIds].sort());
    expect(lines.filter((l) => l.type === "video").map((l) => l.videoId)).toEqual([
      "aaaaaaaaaa1",
      "aaaaaaaaaa2",
      "bbbbbbbbbb1",
      "cccccccccc1",
      "cccccccccc2",
      "dddddddddd1",
    ]);
  });

  it("leaves out dead, hidden, pasted, missing-once and library songs, the library channel and a paste-only channel", () => {
    const text = gunzipSync(readFileSync(file)).toString("utf8");
    expect(text).not.toMatch(/xxxxxxxxxx|file:|encore-library|Some Vlog/);
  });

  it("carries hand edits but never the note, the lock or the household", () => {
    const text = gunzipSync(readFileSync(file)).toString("utf8");
    const v = fileLines(file).find((l) => l.videoId === "aaaaaaaaaa1")!;
    expect(v).toMatchObject({ artist: "Fixed Artist", song: "Fixed Song" });
    expect(Object.keys(v)).not.toContain("locked");
    expect(Object.keys(v)).not.toContain("note");
    expect(text).not.toMatch(/private note|household|00000000-0000-4000-8000/);
  });

  it("gives each channel its video count and its sync as of the export", () => {
    const ch = Object.fromEntries(
      fileLines(file)
        .filter((l) => l.type === "channel")
        .map((l) => [l.channelId, l]),
    );
    expect(ch[SING_KING]).toMatchObject({
      title: "Sing King",
      handle: "@singkingkaraoke",
      language: "en",
      starred: true,
      kidsSafe: false,
      videos: 2,
      sync: {
        status: "synced",
        uploadsPlaylistId: "UUwTRjvjVge51X-ILJ4i22ew",
        lastFullSync: SYNCED_DAY,
        lastRefresh: REFRESHED_DAY,
      },
    });
    expect(ch[NEWCH]).toMatchObject({
      thumbnailUrl: "https://yt3.ggpht.com/abc=s800-c-k",
      videos: 2,
      sync: { status: "synced" },
    });
    expect(ch[HALF]).toMatchObject({ videos: 1, sync: { status: "pending" } });
    // Seeded and synced but with no exported video: still listed (it is synced).
    expect(ch["UCYi9TC1HC_U2kaRAK6I4FSQ"]).toMatchObject({ videos: 0 });
  });

  it("writes dates, not times: only publishedAt keeps its time of day", () => {
    const stamps: unknown[] = [];
    for (const l of fileLines(file)) {
      if (l.type === "header") stamps.push(l.exportedAt);
      const sync = l.sync as { lastFullSync: unknown; lastRefresh: unknown } | null | undefined;
      if (l.type === "channel" && sync) stamps.push(sync.lastFullSync, sync.lastRefresh);
      if (l.type === "video") stamps.push(l.lastChecked);
    }
    const present = stamps.filter((x): x is string => typeof x === "string");
    expect(present.length).toBeGreaterThan(8);
    for (const t of present) expect(t).toMatch(/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    const published = fileLines(file).find((l) => l.videoId === "aaaaaaaaaa1")!.publishedAt;
    expect(published).not.toMatch(/T00:00:00\.000Z$/);
  });

  it("is byte-identical for the same data on the same day", async () => {
    const again = await tmp("again.ndjson.gz");
    await exportCatalogue(new PgTransferStore(source), again, {
      now: () => new Date("2026-11-30T23:59:59.999Z"),
      pageSize: 1000,
    });
    expect(readFileSync(again).equals(readFileSync(file))).toBe(true);
    const later = await tmp("later.ndjson.gz");
    await exportCatalogue(new PgTransferStore(source), later, {
      now: () => new Date("2027-01-01T00:00:00Z"),
    });
    const a = gunzipSync(readFileSync(file)).toString("utf8").split("\n");
    const b = gunzipSync(readFileSync(later)).toString("utf8").split("\n");
    expect(b.slice(1)).toEqual(a.slice(1));
    expect(b[0].replace("2027-01-01T00:00:00.000Z", "2026-11-30T00:00:00.000Z")).toBe(a[0]);
  });
});

describe("import into a fresh install", () => {
  let target: TestDb;
  let store: PgTransferStore;

  beforeAll(async () => {
    target = await freshDb();
    store = new PgTransferStore(target);
  });

  it("a dry run reports the work and writes nothing", async () => {
    const r = await importCatalogue(readCatalogueLines(file), store, { dryRun: true });
    expect(r.counts.videos.added).toBe(6);
    expect(r.counts.channels).toEqual({ added: 2, kept: 5 });
    expect(store.writes).toBe(0);
    expect(await target.sql("select count(*)::int as n from public.catalogue_videos")).toEqual([
      { n: 0 },
    ]);
  });

  it("adds the channels and videos, in small batches", async () => {
    const r = await importCatalogue(readCatalogueLines(file), store, { batchSize: 2 });
    expect(r.counts).toEqual({
      channels: { added: 2, kept: 5 },
      // The five seeded channels were pending and never started: synced as of the export.
      // NEWCH and HALF are new: synced, and pending (the exporter never finished it).
      syncStates: { added: 2, markedSynced: 5, kept: 0 },
      videos: { added: 6, updated: 0, unchanged: 0, keptCurated: 0, keptNewer: 0 },
    });
    expect(r.badLines).toBe(0);
    expect(r.warnings).toEqual([]);
  });

  it("lands the channels synced as of the export, so a key later means a refresh, not a full sync", async () => {
    const states = await target.sql<Row>(
      `select channel_id, status, uploads_playlist_id, videos_seen, last_full_sync, last_refresh, next_page_token
         from public.sync_state order by channel_id`,
    );
    const by = Object.fromEntries(states.map((s) => [s.channel_id, s]));
    expect(by[SING_KING]).toMatchObject({
      status: "synced",
      uploads_playlist_id: "UUwTRjvjVge51X-ILJ4i22ew",
      videos_seen: 2,
      next_page_token: null,
    });
    // Synced as of the export's dates: the first nightly refresh after an import with a
    // key brings it up to date (a refresh, about 2 units), never a full sync.
    expect(iso(by[SING_KING].last_full_sync)).toBe(SYNCED_DAY);
    expect(iso(by[SING_KING].last_refresh)).toBe(REFRESHED_DAY);
    expect(by[NEWCH]).toMatchObject({ status: "synced", videos_seen: 2 });
    expect(by[HALF]).toMatchObject({ status: "pending", videos_seen: 0, last_full_sync: null });
    const [ch] = await target.sql<Row>(
      "select title, starred, thumbnail_url, household_id from public.channels where channel_id = $1",
      [NEWCH],
    );
    expect(ch).toMatchObject({
      title: "New Karaoke",
      starred: true,
      thumbnail_url: "https://yt3.ggpht.com/abc=s800-c-k",
      household_id: "00000000-0000-4000-8000-000000000001",
    });
  });

  it("imported songs are searchable, starred where their channel is, and unlocked", async () => {
    const [v] = await target.sql<Row>(
      `select artist, song, locked, hidden, note, channel_starred, search_text, source
         from public.catalogue_videos where video_id = 'aaaaaaaaaa1'`,
    );
    expect(v).toMatchObject({
      artist: "Fixed Artist",
      song: "Fixed Song",
      locked: false,
      hidden: false,
      note: null,
      channel_starred: true,
      source: "sync",
    });
    expect(String(v.search_text)).toMatch(/Fixed Artist Fixed Song/);
    const room = await makeRoom(target, { open: true });
    const guest = await joinAs(target, room.code);
    const found = await target.rpc<Row>(guest.user, "search_catalogue", {
      p_query: "Fixed Song",
    });
    // Best match first (the others match "Song" loosely).
    expect(found[0].video_id).toBe("aaaaaaaaaa1");
    const [half] = await target.sql<Row>(
      "select channel_starred from public.catalogue_videos where video_id = 'dddddddddd1'",
    );
    expect(half.channel_starred).toBe(false);
  });

  it("a second import changes nothing, and its dry run says so", async () => {
    const before = store.writes;
    const dry = await importCatalogue(readCatalogueLines(file), store, { dryRun: true });
    const r = await importCatalogue(readCatalogueLines(file), store);
    for (const x of [dry, r]) {
      expect(x.counts).toEqual({
        channels: { added: 0, kept: 7 },
        syncStates: { added: 0, markedSynced: 0, kept: 7 },
        videos: { added: 0, updated: 0, unchanged: 6, keptCurated: 0, keptNewer: 0 },
      });
    }
    expect(store.writes).toBe(before);
  });

  it("the exporting database itself needs no change (dry run against the source)", async () => {
    const r = await importCatalogue(readCatalogueLines(file), new PgTransferStore(source), {
      dryRun: true,
    });
    // HALF was syncing at the exporter, so it is "kept": nothing to change anywhere.
    expect(r.counts.channels.added + r.counts.videos.added + r.counts.videos.updated).toBe(0);
    expect(r.counts.syncStates).toEqual({ added: 0, markedSynced: 0, kept: 7 });
    // Its own rows were checked at a time on the file's day: the same day or later, so
    // they win ("keptNewer"); the hand-edited one is curated. Nothing is "unchanged" any
    // more because the file carries the day, not the time.
    expect(r.counts.videos).toEqual({
      added: 0,
      updated: 0,
      unchanged: 0,
      keptCurated: 1,
      keptNewer: 5,
    });
  });
});

describe("import respects the owner's rows", () => {
  let target: TestDb;
  let store: PgTransferStore;
  const LATER = "2026-12-05T00:00:00.000Z";
  const EARLIER = "2026-10-01T00:00:00.000Z";

  beforeAll(async () => {
    target = await freshDb();
    store = new PgTransferStore(target);
    await insertRows(target, [
      // Hand-edited here (locked), older check: kept as is.
      row("aaaaaaaaaa1", SING_KING, { last_checked: EARLIER }),
      // Hidden here: kept.
      row("aaaaaaaaaa2", SING_KING, { last_checked: EARLIER, song: "Old" }),
      // Dead here, checked after the export: kept dead.
      row("bbbbbbbbbb1", GMM, { embeddable: false, last_checked: LATER, language: "th" }),
      // Plain sync row, older check, different parse: updated from the file.
      row("cccccccccc1", NEWCH, { last_checked: EARLIER, song: "Stale parse" }),
      // Added by hand here: kept.
      row("cccccccccc2", NEWCH, { source: "manual", last_checked: EARLIER }),
      // A guest's paste here (link): the file's sync row is newer, so it becomes sync.
      row("dddddddddd1", HALF, { source: "link", last_checked: EARLIER }),
    ]);
    await adminEdit(target, "aaaaaaaaaa1", { artist: "Local Fix" });
    await adminEdit(target, "aaaaaaaaaa2", { hidden: true });
    // HALF exists here, unsynced by choice: no sync_state is added for it.
    await insertChannel(target, HALF, "Local Half", false);
    // A seeded channel whose sync already started here: left as it is.
    await target.sql(
      `update public.sync_state set status = 'syncing', next_page_token = 'tok' where channel_id = $1`,
      [GMM],
    );
  });

  it("keeps locked, hidden, hand-added and fresher rows; updates stale plain rows", async () => {
    const r = await importCatalogue(readCatalogueLines(file), store);
    expect(r.counts.videos).toEqual({
      added: 0,
      updated: 2,
      unchanged: 0,
      keptCurated: 3,
      keptNewer: 1,
    });
    const rows = Object.fromEntries(
      (
        await target.sql<Row>(
          "select video_id, artist, song, locked, hidden, embeddable, source from public.catalogue_videos",
        )
      ).map((x) => [x.video_id, x]),
    );
    expect(rows.aaaaaaaaaa1).toMatchObject({ artist: "Local Fix", locked: true });
    expect(rows.aaaaaaaaaa2).toMatchObject({ song: "Old", hidden: true });
    expect(rows.bbbbbbbbbb1).toMatchObject({ embeddable: false });
    expect(rows.cccccccccc1).toMatchObject({ song: "Song cccccccccc1" });
    expect(rows.cccccccccc2).toMatchObject({ source: "manual" });
    expect(rows.dddddddddd1).toMatchObject({ source: "sync" });
  });

  it("leaves a started sync and an unsynced local channel alone", async () => {
    const states = await target.sql<Row>(
      "select channel_id, status, next_page_token from public.sync_state where channel_id = any($1)",
      [[GMM, HALF]],
    );
    expect(states).toEqual([{ channel_id: GMM, status: "syncing", next_page_token: "tok" }]);
    const [half] = await target.sql<Row>(
      "select title from public.channels where channel_id = $1",
      [HALF],
    );
    expect(half.title).toBe("Local Half");
  });
});

describe("bad input", () => {
  const header = (over: Row = {}) =>
    JSON.stringify({
      type: "header",
      format: "encore-catalogue",
      version: 1,
      exportedAt: "2026-11-30T12:00:00.000Z",
      counts: { channels: 0, videos: 2, videosByLanguage: {} },
      ...over,
    });
  const video = (id: string, over: Row = {}) =>
    JSON.stringify({
      type: "video",
      videoId: id,
      channelId: null,
      rawTitle: `Title ${id}`,
      artist: null,
      song: `Song ${id}`,
      versionTags: [],
      durationSeconds: 200,
      language: "en",
      embeddable: true,
      thumbnailUrl: null,
      publishedAt: null,
      lastChecked: CHECKED,
      source: "sync",
      ...over,
    });

  it("reports bad lines with their numbers and imports the rest", async () => {
    const target = await freshDb();
    const r = await importCatalogue(
      [
        header(),
        video("good0000001"),
        "{not json",
        video("bad id"),
        video("good0000002"),
        video("good0000002"),
        video("thumb000001", { thumbnailUrl: "https://evil.example/x.jpg" }),
        video("ctrl0000001", { song: "bad\u0007song" }),
        video("libr0000001", { channelId: "encore-library" }),
        video("srcl0000001", { source: "link" }),
        video("xtra0000001", { extra: 1 }),
        JSON.stringify({ type: "playlist" }),
        header(),
        "",
      ],
      new PgTransferStore(target),
    );
    expect(r.counts.videos.added).toBe(2);
    expect(r.badLines).toBe(10);
    expect(r.bad.map((b) => b.line)).toEqual([3, 4, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(r.bad[0].problem).toBe("not valid JSON");
    expect(r.bad[2].problem).toMatch(/appears twice/);
    expect(r.bad[3].problem).toMatch(/thumbnailUrl is not a YouTube thumbnail URL/);
    expect(r.bad[4].problem).toMatch(/song has control characters/);
    expect(r.bad[5].problem).toMatch(/built-in library channel/);
    expect(r.bad[9].problem).toMatch(/a second header/);
    expect(r.warnings).toEqual([]);
  });

  it("refuses another format, an unknown version or an empty file, before writing anything", async () => {
    const target = await freshDb();
    const store = new PgTransferStore(target);
    await expect(importCatalogue([`{"hello":1}`, video("good0000001")], store)).rejects.toThrow(
      CatalogueFormatError,
    );
    await expect(importCatalogue([header({ version: 2 })], store)).rejects.toThrow(
      /version 2; this Encore reads version 1/,
    );
    await expect(importCatalogue(["", " "], store)).rejects.toThrow(/empty/);
    await expect(importCatalogue(["PK\u0003\u0004"], store)).rejects.toThrow(/isn't JSON/);
    expect(store.writes).toBe(0);
  });

  it("warns when the header's counts don't match what was read", async () => {
    const r = await importCatalogue([header(), video("good0000001")], {
      existingChannels: async () => new Set(),
      syncStates: async () => new Map(),
      insertChannel: async () => {},
      insertSyncState: async () => {},
      markSyncedIfUntouched: async () => false,
      localVideos: async () => new Map(),
      upsertVideos: async () => {},
    });
    expect(r.warnings).toEqual(["the header says 2 videos; read 1 good"]);
  });

  it("reads plain and gzip files, refuses URLs, and fails on a cut-short gzip", async () => {
    const plain = await tmp("plain.ndjson");
    const body = `${header()}\n${video("good0000001")}\n`;
    writeFileSync(plain, body);
    const gz = await tmp("x.ndjson.gz");
    writeFileSync(gz, gzipSync(body));
    const cut = await tmp("cut.ndjson.gz");
    writeFileSync(cut, gzipSync(body).subarray(0, 30));
    const all = async (f: string) => {
      const out: string[] = [];
      for await (const l of readCatalogueLines(f)) out.push(l);
      return out;
    };
    expect(await all(plain)).toEqual(body.trimEnd().split("\n"));
    expect(await all(gz)).toEqual(body.trimEnd().split("\n"));
    await expect(all("https://example.com/c.ndjson.gz")).rejects.toThrow(/local file path/);
    await expect(all(cut)).rejects.toMatchObject({ code: expect.stringMatching(/^Z_/) });
  });
});

// Opt-in rehearsal with a real export, into a throwaway in-memory database built from the
// migrations (never a real one): ENCORE_CATALOGUE_FILE=<file> pnpm exec vitest run
// supabase/tests/catalogue-transfer.test.ts
const REAL_FILE = process.env.ENCORE_CATALOGUE_FILE;
describe.skipIf(!REAL_FILE)("rehearsal with a real export file", () => {
  it("imports every line into a fresh install, then a second run changes nothing", async () => {
    const target = await freshDb();
    const store = new PgTransferStore(target);
    const r = await importCatalogue(readCatalogueLines(REAL_FILE!), store, { batchSize: 1000 });
    expect(r.badLines).toBe(0);
    expect(r.warnings).toEqual([]);
    expect(r.counts.videos.added).toBe(r.header.counts.videos);
    const [{ n }] = await target.sql<{ n: number }>(
      "select count(*)::int as n from public.sync_state where status <> 'synced'",
    );
    expect(n).toBe(0);
    const again = await importCatalogue(readCatalogueLines(REAL_FILE!), store, {
      dryRun: true,
      batchSize: 1000,
    });
    expect(again.counts.videos.unchanged).toBe(r.header.counts.videos);
    expect(again.counts.channels.added + again.counts.syncStates.added).toBe(0);
  }, 600_000);
});
