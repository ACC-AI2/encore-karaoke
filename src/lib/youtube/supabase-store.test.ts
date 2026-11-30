// @vitest-environment node
// The Supabase store against a recording stub of the query builder: pins the exact
// table, column and RPC names to the migrations. It does not prove PostgREST accepts
// them; that needs the real project (see the report's "cannot verify yet" list).
import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { SupabaseCatalogueStore, WORKER_LOCK_KEY } from "./supabase-store";
import type { VideoRow } from "./sync";

type Call = { table?: string; rpc?: string; ops: [string, ...unknown[]][] };

function stub(
  answer: (c: Call) => { data: unknown; error: null | { message: string; code?: string } },
) {
  const calls: Call[] = [];
  const builder = (call: Call) => {
    const b: Record<string, unknown> = {};
    for (const op of [
      "select",
      "insert",
      "upsert",
      "update",
      "delete",
      "eq",
      "neq",
      "not",
      "in",
      "gt",
      "contains",
      "is",
      "order",
      "limit",
      "maybeSingle",
    ])
      b[op] = (...args: unknown[]) => (call.ops.push([op, ...args]), b);
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve(answer(call)).then(res, rej);
    return b;
  };
  const client = {
    from(table: string) {
      const c: Call = { table, ops: [] };
      calls.push(c);
      return builder(c);
    },
    rpc(name: string, args: unknown) {
      const c: Call = { rpc: name, ops: [["args", args]] };
      calls.push(c);
      return builder(c);
    },
  } as unknown as SupabaseClient;
  return { client, calls };
}

const row: VideoRow = {
  videoId: "Ge9v4GQqu2k",
  channelId: "UCHmKRqvKPYVx23RJ8uF6AtA",
  rawTitle: "คาราโอเกะ Cosplay (Cos-Play) - The Mousses [ Original Karaoke ]",
  artist: "The Mousses",
  song: "Cosplay",
  versionTags: [],
  durationSeconds: 245,
  language: "th",
  embeddable: true,
  thumbnailUrl: "https://i.ytimg.com/vi/Ge9v4GQqu2k/hqdefault.jpg",
  source: "sync",
  publishedAt: "2026-11-28T04:00:09Z",
  lastChecked: "2026-11-28T10:00:00.000Z",
};

describe("SupabaseCatalogueStore", () => {
  it("records usage through record_api_usage(p_kind, p_count)", async () => {
    const { client, calls } = stub(() => ({ data: 42, error: null }));
    expect(await new SupabaseCatalogueStore(client).recordUsage("units", 2)).toBe(42);
    expect(calls[0]).toEqual({
      rpc: "record_api_usage",
      ops: [["args", { p_kind: "units", p_count: 2 }]],
    });
  });

  it("upserts catalogue_videos with the migration's column names", async () => {
    const { client, calls } = stub(() => ({ data: null, error: null }));
    await new SupabaseCatalogueStore(client).upsertVideos([row, row], "insert-missing");
    expect(calls[0].table).toBe("catalogue_videos");
    const [op, rows, opts] = calls[0].ops[0] as [string, Record<string, unknown>[], unknown];
    expect(op).toBe("upsert");
    expect(rows).toHaveLength(1); // deduped
    expect(Object.keys(rows[0]).sort()).toEqual(
      [
        "artist",
        "channel_id",
        "duration_seconds",
        "embeddable",
        "language",
        "last_checked",
        "published_at",
        "raw_title",
        "song",
        "source",
        "thumbnail_url",
        "version_tags",
        "video_id",
      ].sort(),
    );
    expect(opts).toEqual({ onConflict: "video_id", ignoreDuplicates: true });
  });

  it("maps sync_state patches to snake_case and skips undefined fields", async () => {
    const { client, calls } = stub(() => ({ data: null, error: null }));
    await new SupabaseCatalogueStore(client).updateSyncState("UCx", {
      nextPageToken: "EAAa",
      videosSeen: 50,
      lastError: null,
      status: undefined,
    });
    expect(calls[0]).toEqual({
      table: "sync_state",
      ops: [
        ["update", { next_page_token: "EAAa", videos_seen: 50, last_error: null }],
        ["eq", "channel_id", "UCx"],
      ],
    });
  });

  it("asks the database's one membership rule, is_live_participant (removed guests: false)", async () => {
    const answers = [true, false];
    const { client, calls } = stub(() => ({ data: answers.shift(), error: null }));
    const store = new SupabaseCatalogueStore(client);
    expect(await store.isLiveParticipant("u1")).toBe(true);
    expect(await store.isLiveParticipant("u2")).toBe(false);
    expect(calls).toEqual([
      { rpc: "is_live_participant", ops: [["args", { p_user: "u1" }]] },
      { rpc: "is_live_participant", ops: [["args", { p_user: "u2" }]] },
    ]);
  });

  it("fails closed when is_live_participant errors for any other reason", async () => {
    const { client } = stub(() => ({ data: null, error: { message: "boom", code: "57014" } }));
    await expect(new SupabaseCatalogueStore(client).isLiveParticipant("u1")).rejects.toThrow(
      /isLiveParticipant: boom/,
    );
  });

  it("a missing is_live_participant is an error (0011 is applied everywhere): fails closed", async () => {
    const { client, calls } = stub(() => ({
      data: null,
      error: { message: "Could not find the function", code: "PGRST202" },
    }));
    await expect(new SupabaseCatalogueStore(client).isLiveParticipant("u1")).rejects.toThrow(
      /isLiveParticipant/,
    );
    expect(calls.every((c) => c.rpc === "is_live_participant")).toBe(true);
  });

  it("reads unchecked failure reports oldest first and stamps them", async () => {
    const { client, calls } = stub((c) => ({
      data: c.ops[0][0] === "select" ? [{ id: "a", video_id: "Ge9v4GQqu2k" }] : null,
      error: null,
    }));
    const s = new SupabaseCatalogueStore(client);
    expect(await s.listUncheckedReports(10)).toEqual([{ id: "a", videoId: "Ge9v4GQqu2k" }]);
    await s.markReportsChecked(["a"], "2026-11-28T10:00:00.000Z");
    expect(calls[0].ops).toEqual([
      ["select", "id, video_id"],
      ["is", "checked_at", null],
      ["not", "video_id", "like", "file:%"],
      ["order", "reported_at"],
      ["limit", 10],
    ]);
    expect(calls[1]).toEqual({
      table: "video_failure_reports",
      ops: [
        ["update", { checked_at: "2026-11-28T10:00:00.000Z" }],
        ["in", "id", ["a"]],
      ],
    });
  });

  it("returns the caller's playable rows from catalogue_videos (not the songs view), in order", async () => {
    const { client, calls } = stub((c) =>
      c.table === "channels"
        ? { data: [{ channel_id: "UC", title: "Ch", starred: true }], error: null }
        : {
            data: [
              {
                video_id: "b",
                song: "B",
                artist: null,
                version_tags: ["Duet"],
                raw_title: "B",
                channel_id: null,
                duration_seconds: 1,
                language: "en",
                thumbnail_url: null,
                source: "link",
              },
              {
                video_id: "a",
                song: "A",
                artist: "X",
                version_tags: [],
                raw_title: "A",
                channel_id: "UC",
                duration_seconds: 2,
                language: "th",
                thumbnail_url: null,
                source: "sync",
              },
            ],
            error: null,
          },
    );
    const songs = await new SupabaseCatalogueStore(client).getSongs(["a", "missing", "b"]);
    expect(songs.map((s) => s.videoId)).toEqual(["a", "b"]);
    expect(songs[0]).toMatchObject({ starredChannel: true, channelTitle: "Ch", versionTags: [] });
    expect(songs[1]).toMatchObject({ source: "link", channelTitle: null, starredChannel: false });
    expect(calls[0].table).toBe("catalogue_videos");
    expect(calls[0].ops.slice(2)).toEqual([
      ["eq", "embeddable", true],
      ["eq", "hidden", false],
    ]);
    expect(calls[1]).toEqual({
      table: "channels",
      ops: [
        ["select", "channel_id, title, starred"],
        ["in", "channel_id", ["UC"]],
      ],
    });
  });

  it("reads hidden and last_checked with stored videos", async () => {
    const { client, calls } = stub(() => ({
      data: [
        {
          video_id: "v",
          source: "sync",
          embeddable: true,
          hidden: true,
          last_checked: "2026-11-28T01:00:00+00:00",
        },
      ],
      error: null,
    }));
    const m = await new SupabaseCatalogueStore(client).getStoredVideos(["v"]);
    expect(m.get("v")).toEqual({
      source: "sync",
      embeddable: true,
      hidden: true,
      lastChecked: "2026-11-28T01:00:00+00:00",
    });
    expect(calls[0].ops[0]).toEqual([
      "select",
      "video_id, source, embeddable, hidden, last_checked",
    ]);
  });

  describe("worker lock (reserved search_fallbacks row, compare-and-swap)", () => {
    const now = () => new Date("2026-11-28T10:00:00Z");
    const conflict = { data: null, error: { message: "duplicate key", code: "23505" } };

    it("takes a free lock with one insert", async () => {
      const { client, calls } = stub(() => ({ data: null, error: null }));
      expect(
        await new SupabaseCatalogueStore(client, { now }).acquireWorkerLock("pm2", 60_000),
      ).toBe(true);
      expect(calls[0]).toEqual({
        table: "search_fallbacks",
        ops: [
          [
            "insert",
            {
              query_norm: WORKER_LOCK_KEY,
              language: "any",
              video_ids: ["pm2"],
              fetched_at: "2026-11-28T10:01:00.000Z",
            },
          ],
        ],
      });
    });

    it("refuses a lock someone else holds and hasn't let expire", async () => {
      const { client, calls } = stub((c) =>
        c.ops[0][0] === "insert"
          ? conflict
          : {
              data: { video_ids: ["other"], fetched_at: "2026-11-28T10:05:00+00:00" },
              error: null,
            },
      );
      expect(
        await new SupabaseCatalogueStore(client, { now }).acquireWorkerLock("pm2", 60_000),
      ).toBe(false);
      expect(calls).toHaveLength(2); // no swap attempted
    });

    it("takes an expired lock only if the swap still sees the expiry it read", async () => {
      for (const [swapped, expected] of [
        [[{ query_norm: WORKER_LOCK_KEY }], true],
        [[], false],
      ] as const) {
        const { client, calls } = stub((c) =>
          c.ops[0][0] === "insert"
            ? conflict
            : c.ops[0][0] === "select"
              ? {
                  data: { video_ids: ["dead"], fetched_at: "2026-11-28T09:00:00+00:00" },
                  error: null,
                }
              : { data: swapped, error: null },
        );
        expect(
          await new SupabaseCatalogueStore(client, { now }).acquireWorkerLock("pm2", 60_000),
        ).toBe(expected);
        expect(calls[2].ops).toContainEqual(["eq", "fetched_at", "2026-11-28T09:00:00+00:00"]);
      }
    });

    it("releases only its own lock", async () => {
      const { client, calls } = stub(() => ({ data: null, error: null }));
      await new SupabaseCatalogueStore(client).releaseWorkerLock("pm2");
      expect(calls[0].ops).toEqual([
        ["delete"],
        ["eq", "query_norm", WORKER_LOCK_KEY],
        ["eq", "language", "any"],
        ["contains", "video_ids", ["pm2"]],
      ]);
    });
  });

  it("re-parse never reads or writes locked rows", async () => {
    const { client, calls } = stub(() => ({ data: [], error: null }));
    const s = new SupabaseCatalogueStore(client);
    await s.listForReparse("abc", 1000);
    await s.updateParsed([
      { videoId: "v", artist: "A", song: "S", versionTags: [], language: "th" },
    ]);
    expect(calls[0].ops).toContainEqual(["eq", "locked", false]);
    expect(calls[0].ops).toContainEqual(["gt", "video_id", "abc"]);
    expect(calls[1].ops).toEqual([
      ["update", { artist: "A", song: "S", version_tags: [], language: "th" }],
      ["eq", "video_id", "v"],
      ["eq", "locked", false],
    ]);
  });

  it("surfaces Supabase errors with the operation name", async () => {
    const { client } = stub(() => ({
      data: null,
      error: { message: "permission denied for table sync_state" },
    }));
    await expect(new SupabaseCatalogueStore(client).listSyncStates()).rejects.toThrow(
      "supabase listSyncStates: permission denied for table sync_state",
    );
  });

  it("leaves library songs out of failure re-checks and re-parsing", async () => {
    const { client, calls } = stub(() => ({ data: [], error: null }));
    const store = new SupabaseCatalogueStore(client);
    await store.listUncheckedReports(10);
    await store.listForReparse(null, 10);
    expect(calls[0].table).toBe("video_failure_reports");
    expect(calls[0].ops).toContainEqual(["not", "video_id", "like", "file:%"]);
    expect(calls[1].table).toBe("catalogue_videos");
    expect(calls[1].ops).toContainEqual(["neq", "source", "library"]);
    expect(calls[1].ops).toContainEqual(["eq", "locked", false]);
  });
});
