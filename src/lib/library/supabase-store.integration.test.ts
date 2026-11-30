// @vitest-environment node
/**
 * SupabaseLibraryStore against the REAL Encore project (PostgREST, the 0014 tables and
 * RPCs, the curation guard). Run with `pnpm test:integration` (loads .env.local), like
 * the room client's integration test. Skipped when SUPABASE_SECRET_KEY is absent, and
 * when migration 0014 isn't applied yet (no library_files table).
 *
 * Side effects, all cleaned up in afterAll even when a test fails: a few library songs
 * with random `file:` ids (catalogue_videos, source 'library') and their library_files
 * rows under the path prefix `encore-it-<run>/`. It never claims, heartbeats or
 * finishes a scan (a real worker's scan could be waiting) and never runs the
 * library-wide availability reconcile (it would touch the household's songs).
 */
import { randomBytes } from "node:crypto";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FileWrite, LibrarySong } from "./store";
import { SupabaseLibraryStore } from "./supabase-store";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const SECRET = process.env.SUPABASE_SECRET_KEY ?? "";
const ENABLED = Boolean(SUPABASE_URL && SECRET);

const RUN = `${Date.now().toString(36)}${randomBytes(2).toString("hex")}`;
const PREFIX = `encore-it-${RUN}/`;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const fileId = () => `file:${Array.from(randomBytes(16), (b) => B32[b % 32]).join("")}`;

const db: SupabaseClient | null = ENABLED
  ? createClient(SUPABASE_URL, SECRET, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : null;
let migrated = false;
const songIds: string[] = [];

beforeAll(async () => {
  if (!db) return;
  const probe = await db.from("library_files").select("id").limit(1);
  migrated = !probe.error;
});

afterAll(async () => {
  if (!db || !migrated) return;
  await db.from("library_files").delete().like("path", `${PREFIX}%`);
  if (songIds.length) await db.from("catalogue_videos").delete().in("video_id", songIds);
});

const NOW = new Date().toISOString();
const song = (videoId: string, name: string): LibrarySong => ({
  videoId,
  rawTitle: `Encore IT - ${name}`,
  artist: "Encore IT",
  song: name,
  versionTags: [],
  language: "en",
  durationSeconds: 200,
  publishedAt: null,
});
const file = (videoId: string, rel: string): FileWrite => ({
  container: "pair",
  path: `${PREFIX}${rel}`,
  audioPath: `${PREFIX}${rel}.mp3`,
  cdgPath: `${PREFIX}${rel}.cdg`,
  sizeBytes: 1234,
  mtime: NOW,
  audioBytes: 1000,
  cdgBytes: 234,
  cdgSha256: randomBytes(32).toString("hex"),
  videoId,
  durationSeconds: 200,
  status: "ok",
  error: null,
  missingSince: null,
  lastSeenAt: NOW,
});

describe.skipIf(!ENABLED)("SupabaseLibraryStore on the real project", () => {
  it("songs, files, lookups by awkward paths, seen/missing, availability", async (ctx) => {
    if (!migrated) ctx.skip(); // 0014 not applied yet
    const store = new SupabaseLibraryStore(db!);
    const a = fileId();
    const b = fileId();
    songIds.push(a, b);

    // New songs start off; a second save updates and keeps embeddable.
    expect(await store.saveSongs([song(a, "One"), song(b, "Two")], NOW)).toEqual({
      inserted: 2,
      updated: 0,
    });
    expect(await store.saveSongs([song(a, "One (again)")], NOW)).toEqual({
      inserted: 0,
      updated: 1,
    });
    expect([...(await store.songsById([a, b])).values()]).toEqual([
      { embeddable: false },
      { embeddable: false },
    ]);

    // A path with quotes, commas and brackets goes through the text-array RPC.
    const odd = `Weird "Al", (live) [x]`;
    await store.saveFiles([file(a, "A/One"), file(b, `B/${odd}`)]);
    const found = await store.filesByPath([`${PREFIX}A/One`, `${PREFIX}B/${odd}`, `${PREFIX}nope`]);
    expect([...found.keys()].sort()).toEqual([`${PREFIX}A/One`, `${PREFIX}B/${odd}`].sort());
    expect((await store.filesForSongs([a])).map((f) => f.videoId)).toEqual([a]);

    // Missing, then seen again.
    const bRow = found.get(`${PREFIX}B/${odd}`)!;
    await store.markMissing([bRow.id], NOW);
    expect((await store.filesByPath([bRow.path])).get(bRow.path)!.status).toBe("missing");
    await store.markSeen([bRow.id], NOW);
    expect((await store.filesByPath([bRow.path])).get(bRow.path)).toMatchObject({
      status: "ok",
      missingSince: null,
    });

    // Availability for our songs only.
    await store.setSongAvailability(
      [
        { videoId: a, embeddable: true },
        { videoId: b, embeddable: true },
      ],
      NOW,
    );
    expect([...(await store.songsById([a, b])).values()].every((s) => s.embeddable)).toBe(true);
    expect(await store.knownArtists(["Encore IT", `nobody-${RUN}`])).toEqual(
      new Set(["Encore IT"]),
    );
    // Reading the scan history is harmless; nothing here claims a scan.
    expect(Array.isArray(await store.recentScans(3))).toBe(true);
  });
});
