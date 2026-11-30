// @vitest-environment node
import type { SupabaseClient } from "@supabase/supabase-js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artistKey } from "./parse-file-name";
import { libraryConfig, libraryRoots } from "./roots";
import { describeScan, libraryTick, SCAN_INTERVAL_MS, STALE_SCAN_MS } from "./runner";
import { MemoryLibraryStore } from "./store";
import { SupabaseLibraryStore } from "./supabase-store";
import { putPair } from "./testing";

let base: string;
let lib: string;
let store: MemoryLibraryStore;
let t: number;
const now = () => new Date(t);

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "encore-runner-"));
  lib = path.join(base, "library");
  await mkdir(lib);
  store = new MemoryLibraryStore(artistKey);
  t = Date.parse("2026-11-29T12:00:00Z");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const tick = (over: Partial<Parameters<typeof libraryTick>[0]> = {}) =>
  libraryTick({ store, libraryDir: lib, cacheDir: path.join(base, "cache"), now, ...over });

describe("libraryTick", () => {
  it("scans when none ran for 15 minutes, then waits; 'scan now' runs at once", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    const first = await tick();
    expect(first.status).toBe("done");
    expect(store.scans[0]).toMatchObject({ requestedBy: "worker", status: "done" });
    expect(store.scans[0].summary).toMatchObject({ complete: true, added: 1 });
    t += 60_000;
    expect((await tick()).status).toBe("idle");
    await store.requestScan("admin");
    const asked = await tick();
    expect(asked).toMatchObject({ status: "done", scan: { requestedBy: "admin" } });
    t += SCAN_INTERVAL_MS;
    expect((await tick()).scan?.requestedBy).toBe("worker");
    expect(describeScan(first.summary!)).toMatch(/1 song file\(s\); 1 new/);
  });

  it("a shutdown mid-scan leaves it running for the next worker, which resumes it at once", async () => {
    for (const d of ["A", "B", "C"]) await putPair(lib, `${d}/Artist - ${d}`, 2, d.charCodeAt(0));
    const stop = new AbortController();
    const beat = store.heartbeat.bind(store);
    store.heartbeat = async (id, at, cursor, holder) => {
      const held = await beat(id, at, cursor, holder);
      if (cursor === "A") stop.abort();
      return held;
    };
    const first = await tick({ signal: stop.signal, batchSize: 1 });
    expect(first.status).toBe("interrupted");
    expect(store.scans[0]).toMatchObject({
      status: "running",
      cursor: "A",
      heartbeatAt: new Date(0).toISOString(),
    });
    store.heartbeat = beat;
    t += 1000; // well inside the stale window: the epoch heartbeat makes it stale anyway
    const second = await tick();
    expect(second).toMatchObject({ status: "done", summary: { resumedFrom: "A", complete: true } });
    expect(store.scans).toHaveLength(1);
    expect(store.files.size).toBe(3);
  });

  it("a running scan with a live heartbeat is left alone; a dead one is taken over", async () => {
    await store.requestScan("admin");
    await store.claimScan(now().toISOString(), now().toISOString(), "another-worker");
    t += 60_000;
    expect((await tick()).status).toBe("idle");
    t += STALE_SCAN_MS;
    expect((await tick()).status).toBe("done");
  });

  it("a missing library folder: the scan is recorded as failed, nothing marked missing", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await tick();
    await rm(lib, { recursive: true });
    t += SCAN_INTERVAL_MS;
    const r = await tick();
    expect(r.status).toBe("failed");
    expect(store.scans.at(-1)!.summary).toMatchObject({ available: false });
    expect([...store.files.values()][0].status).toBe("ok");
  });

  it("an error is a failed scan with the reason, and the next interval starts afresh", async () => {
    const r = await tick({ cacheDir: path.join(lib, "cache") });
    expect(r.status).toBe("failed");
    expect(store.scans[0]).toMatchObject({
      status: "failed",
      summary: { error: expect.stringMatching(/must not be inside/) },
    });
  });
});

describe("roots", () => {
  it("defaults and ~ expansion; enabled when set or when the default folder exists", () => {
    const home = process.env.HOME!;
    expect(libraryRoots({})).toEqual({
      libraryDir: path.join(home, "encore-library"),
      cacheDir: path.join(home, ".cache/encore/library"),
    });
    expect(
      libraryConfig({ ENCORE_LIBRARY_DIR: "~/x", ENCORE_LIBRARY_ORDER: "song-first" }),
    ).toMatchObject({
      libraryDir: path.join(home, "x"),
      order: "song-first",
      enabled: true,
    });
  });
});

// ---------------------------------------------------------------------------

type Call = { table?: string; rpc?: string; ops: [string, ...unknown[]][] };

function stub(
  answer: (c: Call) => {
    data?: unknown;
    error?: { message: string; code?: string } | null;
    count?: number;
  },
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
      "in",
      "is",
      "lt",
      "gt",
      "like",
      "order",
      "limit",
      "abortSignal",
    ])
      b[op] = (...args: unknown[]) =>
        op === "abortSignal" ? b : (call.ops.push([op, ...args]), b);
    b.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
      Promise.resolve({ data: null, error: null, ...answer(call) }).then(res, rej);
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

describe("SupabaseLibraryStore", () => {
  it("looks paths up through library_files_by_paths, 500 a call, any character", async () => {
    const { client, calls } = stub(() => ({ data: [] }));
    const paths = [
      ...Array.from({ length: 1200 }, (_, i) => `A/${i}.cdg`),
      'B/"quoted", (odd).cdg',
    ];
    await new SupabaseLibraryStore(client).filesByPath(paths);
    expect(calls.map((c) => c.rpc)).toEqual([
      "library_files_by_paths",
      "library_files_by_paths",
      "library_files_by_paths",
    ]);
    const sent = calls.map((c) => (c.ops[0][1] as { p_paths: string[] }).p_paths);
    expect(sent.map((p) => p.length)).toEqual([500, 500, 201]);
    expect(sent[2]).toContain('B/"quoted", (odd).cdg');
    await new SupabaseLibraryStore(client).knownArtists(['Weird "Al" Yankovic']);
    expect(calls.at(-1)).toMatchObject({ rpc: "library_known_artists" });
  });

  it("new songs are inserted as library songs; existing ones keep published_at and embeddable", async () => {
    const { client, calls } = stub((c) =>
      c.ops[0][0] === "select"
        ? { data: [{ video_id: "file:bbbbbbbbbbbbbbbb", embeddable: false }] }
        : {},
    );
    const song = (id: string) => ({
      videoId: id,
      rawTitle: "Queen - One",
      artist: "Queen",
      song: "One",
      versionTags: [],
      language: "en" as const,
      durationSeconds: 200,
      publishedAt: "2026-01-01T00:00:00.000Z",
    });
    const r = await new SupabaseLibraryStore(client).saveSongs(
      [song("file:aaaaaaaaaaaaaaaa"), song("file:bbbbbbbbbbbbbbbb")],
      "2026-11-29T12:00:00.000Z",
    );
    expect(r).toEqual({ inserted: 1, updated: 1 });
    const insert = calls.find((c) => c.ops[0][0] === "upsert")!;
    expect(insert.table).toBe("catalogue_videos");
    expect((insert.ops[0][1] as Record<string, unknown>[])[0]).toMatchObject({
      video_id: "file:aaaaaaaaaaaaaaaa",
      channel_id: "encore-library",
      source: "library",
      embeddable: false, // turned on once its ok file row is saved
      thumbnail_url: null,
      published_at: "2026-01-01T00:00:00.000Z",
    });
    expect(insert.ops[0][2]).toEqual({ onConflict: "video_id", ignoreDuplicates: true });
    const update = calls.find((c) => c.ops[0][0] === "update")!;
    expect(Object.keys(update.ops[0][1] as object).sort()).toEqual(
      ["artist", "duration_seconds", "language", "raw_title", "song", "version_tags"].sort(),
    );
    expect(update.ops).toContainEqual(["eq", "source", "library"]);
  });

  it("library failure reports only; marking missing and restoring", async () => {
    const { client, calls } = stub(() => ({ data: [] }));
    const s = new SupabaseLibraryStore(client);
    await s.uncheckedLibraryReports(10);
    expect(calls[0]).toMatchObject({ table: "video_failure_reports" });
    expect(calls[0].ops).toContainEqual(["like", "video_id", "file:%"]);
    expect(calls[0].ops).toContainEqual(["is", "checked_at", null]);
    await s.markSeen(["00000000-0000-4000-8000-000000000001"], "2026-11-29T12:00:00.000Z");
    expect(calls[1].ops[0]).toEqual(["update", { last_seen_at: "2026-11-29T12:00:00.000Z" }]);
    expect(calls[1].ops).toContainEqual(["in", "id", ["00000000-0000-4000-8000-000000000001"]]);
    expect(calls[2].ops).toContainEqual(["eq", "status", "missing"]);
    await s.listKnownPaths(null, 1000);
    expect(calls[3].ops).toEqual(
      expect.arrayContaining([
        ["neq", "status", "missing"],
        ["order", "id"],
        ["limit", 1000],
      ]),
    );
  });

  it("scan rows: a second request is no request; a live running scan isn't claimed", async () => {
    const dup = stub(() => ({ error: { message: "duplicate", code: "23505" } }));
    expect(await new SupabaseLibraryStore(dup.client).requestScan("admin")).toBeNull();
    const live = stub(() => ({
      data: [
        {
          id: "s1",
          requested_by: "w",
          requested_at: "x",
          status: "running",
          heartbeat_at: "2026-11-29T12:00:00.000Z",
        },
      ],
    }));
    expect(
      await new SupabaseLibraryStore(live.client).claimScan(
        "2026-11-29T12:01:00.000Z",
        "2026-11-29T11:56:00.000Z",
        "me",
      ),
    ).toBeNull();
    expect(live.calls).toHaveLength(1);
    const dead = stub((c) =>
      c.ops[0][0] === "select"
        ? {
            data: [
              {
                id: "s1",
                requested_by: "w",
                requested_at: "x",
                status: "running",
                heartbeat_at: "2026-11-29T11:00:00.000Z",
                cursor: "A",
              },
            ],
          }
        : {
            data: [
              {
                id: "s1",
                requested_by: "w",
                requested_at: "x",
                status: "running",
                heartbeat_at: "2026-11-29T12:01:00.000Z",
                cursor: "A",
              },
            ],
          },
    );
    const taken = await new SupabaseLibraryStore(dead.client).claimScan(
      "2026-11-29T12:01:00.000Z",
      "2026-11-29T11:56:00.000Z",
      "me",
    );
    expect(taken).toMatchObject({ id: "s1", cursor: "A" });
    expect(dead.calls[1].ops).toContainEqual(["eq", "heartbeat_at", "2026-11-29T11:00:00.000Z"]);
  });

  it("heartbeats and the finish are written only for the holder of a running scan", async () => {
    const lost = stub(() => ({ data: [] })); // no row matched: taken over, or no longer running
    const s = new SupabaseLibraryStore(lost.client);
    expect(await s.heartbeat("s1", "2026-11-29T12:02:00.000Z", "B", "me")).toBe(false);
    expect(lost.calls[0].ops).toEqual(
      expect.arrayContaining([
        ["eq", "id", "s1"],
        ["eq", "status", "running"],
        ["eq", "claimed_by", "me"],
      ]),
    );
    expect(await s.finishScan("s1", "done", {}, "2026-11-29T12:03:00.000Z", "me")).toBe(false);
    expect(lost.calls[1].ops).toEqual(
      expect.arrayContaining([
        ["eq", "status", "running"],
        ["eq", "claimed_by", "me"],
      ]),
    );
    const held = stub(() => ({ data: [{ id: "s1" }] }));
    expect(
      await new SupabaseLibraryStore(held.client).heartbeat(
        "s1",
        "2026-11-29T12:02:00.000Z",
        "B",
        "me",
      ),
    ).toBe(true);
    const r = stub(() => ({ data: [{ turned_on: 2, turned_off: 1 }] }));
    expect(await new SupabaseLibraryStore(r.client).reconcileAvailability()).toEqual({
      on: 2,
      off: 1,
    });
    expect(r.calls[0]).toMatchObject({ rpc: "library_reconcile_availability" });
  });
});
