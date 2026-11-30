// @vitest-environment node
// SupabaseCatalogueTransferStore against a recording stub of the query builder: pins the
// tables, columns and filters to the migrations (the SQL behaviour itself is tested on
// the real migrations in supabase/tests/catalogue-transfer.test.ts). Also the pure rules.
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import {
  dayOrNull,
  decideVideo,
  isoOrNull,
  toMs,
  untouchedSeed,
  type LocalVideo,
} from "./catalogue-transfer";
import { SupabaseCatalogueTransferStore } from "./catalogue-transfer-store";
import type { VideoRow } from "./sync";

type Call = { table: string; ops: [string, ...unknown[]][] };

function stub(answer: (c: Call) => unknown) {
  const calls: Call[] = [];
  const builder = (call: Call) => {
    const b: Record<string, unknown> = {};
    for (const op of [
      "select",
      "upsert",
      "update",
      "eq",
      "neq",
      "in",
      "is",
      "gt",
      "order",
      "limit",
    ])
      b[op] = (...args: unknown[]) => (call.ops.push([op, ...args]), b);
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve({ data: answer(call), error: null }).then(res, rej);
    return b;
  };
  const client = {
    from(table: string) {
      const c: Call = { table, ops: [] };
      calls.push(c);
      return builder(c);
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const dbRow = {
  video_id: "Ge9v4GQqu2k",
  channel_id: "UCHmKRqvKPYVx23RJ8uF6AtA",
  raw_title: "Cosplay - The Mousses (Karaoke)",
  artist: "The Mousses",
  song: "Cosplay",
  version_tags: [],
  duration_seconds: 245,
  language: "th",
  embeddable: true,
  thumbnail_url: "https://i.ytimg.com/vi/Ge9v4GQqu2k/hqdefault.jpg",
  source: "sync",
  published_at: "2026-11-28T04:00:09+00:00",
  last_checked: "2026-11-29T21:00:33.418123+00:00",
};

describe("SupabaseCatalogueTransferStore", () => {
  it("pages exportable videos: YouTube sources, playable, not hidden, not missing once, by id", async () => {
    const { client, calls } = stub(() => [dbRow]);
    const rows = await new SupabaseCatalogueTransferStore(client).pageExportVideos("Ab", 1000);
    expect(calls[0].table).toBe("catalogue_videos");
    expect(calls[0].ops).toEqual([
      [
        "select",
        "video_id, channel_id, raw_title, artist, song, version_tags, duration_seconds, language, embeddable, thumbnail_url, source, published_at, last_checked",
      ],
      ["in", "source", ["sync", "manual", "search"]],
      ["eq", "embeddable", true],
      ["eq", "hidden", false],
      ["is", "recheck_missing_since", null],
      ["order", "video_id"],
      ["limit", 1000],
      ["gt", "video_id", "Ab"],
    ]);
    expect(rows[0]).toMatchObject({ videoId: "Ge9v4GQqu2k", language: "th", versionTags: [] });
  });

  it("lists channels without the library one, joined to their sync state", async () => {
    const { client, calls } = stub((c) =>
      c.table === "channels"
        ? [{ channel_id: "UCa", title: "A", starred: true, kids_safe: false, language: "en" }]
        : [{ channel_id: "UCa", status: "synced", uploads_playlist_id: "UUa" }],
    );
    const out = await new SupabaseCatalogueTransferStore(client).listExportChannels();
    expect(calls[0].ops).toContainEqual(["neq", "channel_id", "encore-library"]);
    expect(out[0]).toMatchObject({
      channelId: "UCa",
      starred: true,
      sync: { status: "synced", uploadsPlaylistId: "UUa" },
    });
  });

  it("marks a seed synced only while it is untouched", async () => {
    const { client, calls } = stub(() => [{ channel_id: "UCa" }]);
    const changed = await new SupabaseCatalogueTransferStore(client).markSyncedIfUntouched("UCa", {
      uploadsPlaylistId: null,
      lastFullSync: "2026-11-28T00:00:00.000Z",
      lastRefresh: "2026-11-29T00:00:00.000Z",
      videosSeen: 12,
    });
    expect(changed).toBe(true);
    expect(calls[0].table).toBe("sync_state");
    expect(calls[0].ops).toEqual([
      [
        "update",
        {
          status: "synced",
          last_full_sync: "2026-11-28T00:00:00.000Z",
          last_refresh: "2026-11-29T00:00:00.000Z",
          videos_seen: 12,
          last_error: null,
        },
      ],
      ["eq", "channel_id", "UCa"],
      ["eq", "status", "pending"],
      ["is", "next_page_token", null],
      ["is", "last_full_sync", null],
      ["eq", "videos_seen", 0],
      ["select", "channel_id"],
    ]);
  });

  it("inserts a sync state only if absent", async () => {
    const { client, calls } = stub(() => null);
    await new SupabaseCatalogueTransferStore(client).insertSyncState({
      channelId: "UCa",
      uploadsPlaylistId: "UUa",
      status: "synced",
      videosSeen: 3,
      lastFullSync: null,
      lastRefresh: null,
    });
    expect(calls[0].ops[0]).toEqual([
      "upsert",
      {
        channel_id: "UCa",
        uploads_playlist_id: "UUa",
        status: "synced",
        videos_seen: 3,
        last_full_sync: null,
        last_refresh: null,
      },
      { onConflict: "channel_id", ignoreDuplicates: true },
    ]);
  });

  it("reads local videos with locked and hidden, in slices of 200 ids", async () => {
    const { client, calls } = stub(() => [{ ...dbRow, locked: true, hidden: false }]);
    const ids = Array.from({ length: 450 }, (_, i) => `id${String(i).padStart(9, "0")}`);
    const out = await new SupabaseCatalogueTransferStore(client).localVideos(ids);
    expect(calls.map((c) => (c.ops[1][2] as string[]).length)).toEqual([200, 200, 50]);
    expect(calls[0].ops[0][1]).toMatch(/, locked, hidden$/);
    expect(out.get("Ge9v4GQqu2k")).toMatchObject({ locked: true, hidden: false });
  });

  it("writes videos with the sync's upsert (insert-missing: ignoreDuplicates)", async () => {
    const { client, calls } = stub(() => null);
    const v: VideoRow = {
      videoId: "Ge9v4GQqu2k",
      channelId: null,
      rawTitle: "x",
      artist: null,
      song: "x",
      versionTags: [],
      durationSeconds: null,
      language: null,
      embeddable: true,
      thumbnailUrl: null,
      source: "sync",
      publishedAt: null,
      lastChecked: null,
    };
    await new SupabaseCatalogueTransferStore(client).upsertVideos([v], "insert-missing");
    expect(calls[0].table).toBe("catalogue_videos");
    expect(calls[0].ops[0][2]).toEqual({ onConflict: "video_id", ignoreDuplicates: true });
  });
});

describe("rules", () => {
  const file: VideoRow = {
    videoId: "Ge9v4GQqu2k",
    channelId: "UCa",
    rawTitle: "t",
    artist: "a",
    song: "s",
    versionTags: ["k"],
    durationSeconds: 200,
    language: "en",
    embeddable: true,
    thumbnailUrl: null,
    source: "sync",
    publishedAt: "2026-01-01T00:00:00.000Z",
    lastChecked: "2026-11-29T21:00:33.418Z",
  };
  const local = (over: Partial<LocalVideo> = {}): LocalVideo => ({
    ...file,
    locked: false,
    hidden: false,
    ...over,
  });

  it("compares timestamps to the millisecond, whatever the notation", () => {
    expect(toMs("2026-11-29T21:00:33.418123+00:00")).toBe(toMs("2026-11-29T21:00:33.418Z"));
    expect(isoOrNull("2026-11-29T21:00:33.4+00:00")).toBe("2026-11-29T21:00:33.400Z");
    expect(isoOrNull(null)).toBeNull();
    expect(dayOrNull("2026-11-29T21:00:33.4+00:00")).toBe("2026-11-29T00:00:00.000Z");
    expect(dayOrNull("2026-11-29T20:30:00-05:00")).toBe("2026-11-30T00:00:00.000Z"); // the UTC date
    expect(dayOrNull(null)).toBeNull();
    expect(decideVideo(local({ lastChecked: "2026-11-29T21:00:33.418999+00:00" }), file)).toBe(
      "unchanged",
    );
  });

  it("adds, leaves identical rows, keeps curated and fresher rows, updates stale ones", () => {
    expect(decideVideo(undefined, file)).toBe("add");
    expect(decideVideo(local(), file)).toBe("unchanged");
    const older = { lastChecked: "2026-10-01T00:00:00Z", song: "old" };
    expect(decideVideo(local({ ...older, locked: true }), file)).toBe("keptCurated");
    expect(decideVideo(local({ ...older, hidden: true }), file)).toBe("keptCurated");
    expect(decideVideo(local({ ...older, source: "manual" }), file)).toBe("keptCurated");
    expect(decideVideo(local({ song: "old" }), file)).toBe("keptNewer"); // same check time
    expect(decideVideo(local({ song: "old", lastChecked: "2026-12-01T00:00:00Z" }), file)).toBe(
      "keptNewer",
    );
    expect(decideVideo(local(older), file)).toBe("update");
    // A file from an export carries the day at midnight: this database's own check on that
    // day or later wins; one from an earlier day loses.
    const day = { ...file, lastChecked: "2026-11-29T00:00:00.000Z" };
    expect(decideVideo(local({ song: "old", lastChecked: "2026-11-29T03:10:00Z" }), day)).toBe(
      "keptNewer",
    );
    expect(decideVideo(local({ song: "old", lastChecked: "2026-11-28T23:59:59Z" }), day)).toBe(
      "update",
    );
    expect(decideVideo(local({ ...older, lastChecked: null }), file)).toBe("update");
    expect(decideVideo(local({ song: "old" }), { ...file, lastChecked: null })).toBe("keptNewer");
    // A guest's paste here, checked after the export: promoted while it plays.
    const pasted = { source: "link" as const, lastChecked: "2026-12-01T00:00:00Z" };
    expect(decideVideo(local(pasted), file)).toBe("update");
    expect(decideVideo(local({ ...pasted, embeddable: false }), file)).toBe("keptNewer");
  });

  it("only a pending, never-started sync is the untouched seed", () => {
    const seed = {
      channelId: "UCa",
      status: "pending" as const,
      nextPageToken: null,
      videosSeen: 0,
      lastFullSync: null,
    };
    expect(untouchedSeed(seed)).toBe(true);
    expect(untouchedSeed({ ...seed, nextPageToken: "t" })).toBe(false);
    expect(untouchedSeed({ ...seed, videosSeen: 5 })).toBe(false);
    expect(untouchedSeed({ ...seed, status: "error" })).toBe(false);
    expect(untouchedSeed({ ...seed, status: "synced" })).toBe(false);
  });
});
