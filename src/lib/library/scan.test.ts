// @vitest-environment node
import { chmod, mkdir, mkdtemp, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artistKey } from "./parse-file-name";
import { listingProblem, MAX_NOT_LISTED_SHOWN, scanLibrary, type ScanOptions } from "./scan";
import { MemoryLibraryStore } from "./store";
import { makeZip, mp3Bytes, cdgBytes, put, putPair, putZip, withoutListing } from "./testing";

let base: string;
let lib: string;
let cache: string;
let store: MemoryLibraryStore;
let t: number;
const clock = () => new Date(t);

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "encore-scan-"));
  lib = path.join(base, "library");
  cache = path.join(base, "cache");
  await mkdir(lib, { recursive: true });
  store = new MemoryLibraryStore(artistKey);
  // The test clock starts at the real time (whole hour): files the test writes get a
  // real mtime, and a fixed past clock would see them as still being copied.
  t = Math.floor(Date.now() / 3_600_000) * 3_600_000;
});
afterEach(async () => {
  await chmod(path.join(lib, "Locked"), 0o755).catch(() => {});
  await rm(base, { recursive: true, force: true });
});

/** One scan, an hour after the previous one. */
async function scan(over: Partial<ScanOptions> = {}) {
  t += 3_600_000;
  return scanLibrary({ store, libraryDir: lib, cacheDir: cache, now: clock, ...over });
}

const fileAt = (p: string) => store.files.get(p)!;
const songOf = (p: string) => store.songs.get(fileAt(p).videoId)!;

describe("a first scan", () => {
  it("finds pairs (any case) and zips, makes library songs, and reports what it can't use", async () => {
    await putPair(lib, "Queen/Queen - Bohemian Rhapsody", 5, 1);
    await put(path.join(lib, "Toto", "TOTO - AFRICA.MP3"), mp3Bytes(4));
    await put(path.join(lib, "Toto", "Toto - Africa.Cdg"), cdgBytes(4, 2));
    await putZip(lib, "Zips/SC8245-03 - ABBA - Waterloo", 3, 3, "deflate");
    await putZip(lib, "Zips/Wham! - Last Christmas", 3, 4, "store");
    await put(path.join(lib, "Orphans", "Lyrics Only.cdg"), cdgBytes(2, 5));
    await put(path.join(lib, "Orphans", "Music Only.mp3"), mp3Bytes(2));
    await put(path.join(lib, "Broken", "Noise - Song.mp3"), Buffer.alloc(30_000, 0x41));
    await put(path.join(lib, "Broken", "Noise - Song.cdg"), cdgBytes(2, 6));
    await put(path.join(lib, "Broken", "Short - Lyrics.mp3"), mp3Bytes(2));
    await put(path.join(lib, "Broken", "Short - Lyrics.cdg"), Buffer.alloc(100, 1));
    await put(
      path.join(lib, "Bad", "Evil.zip"),
      makeZip([
        { name: "../../x.cdg", data: cdgBytes(1) },
        { name: "a.mp3", data: mp3Bytes(1) },
      ]),
    );

    const s = await scan();
    expect(s).toMatchObject({
      complete: true,
      available: true,
      candidates: 7,
      added: 6,
      songs: { inserted: 6 },
    });
    expect(
      withoutListing(s.problems)
        .map((p) => [p.kind, p.path])
        .sort(),
    ).toEqual(
      [
        ["bad_audio", "Broken/Noise - Song.cdg"],
        ["bad_cdg", "Broken/Short - Lyrics.cdg"],
        ["bad_zip", "Bad/Evil.zip"],
        ["orphan_cdg", "Orphans/Lyrics Only.cdg"],
        ["orphan_mp3", "Orphans/Music Only.mp3"],
      ].sort(),
    );
    // The duplicate-free song count: 7 candidates, one bad zip without a row, 6 songs.
    expect(store.files.size).toBe(6);

    const queen = fileAt("Queen/Queen - Bohemian Rhapsody.cdg");
    expect(queen).toMatchObject({
      container: "pair",
      audioPath: "Queen/Queen - Bohemian Rhapsody.mp3",
      status: "ok",
      cdgBytes: 5 * 7200,
    });
    expect(queen.videoId).toMatch(/^file:[a-z2-7]{16}$/);
    expect(songOf("Queen/Queen - Bohemian Rhapsody.cdg")).toMatchObject({
      artist: "Queen",
      song: "Bohemian Rhapsody",
      rawTitle: "Queen - Bohemian Rhapsody",
      durationSeconds: 5,
      publishedAt: null, // "YouTube first": undated, after dated YouTube songs
      embeddable: true,
    });
    expect(fileAt("Toto/Toto - Africa.Cdg")).toMatchObject({
      audioPath: "Toto/TOTO - AFRICA.MP3",
      status: "ok",
    });

    const abba = fileAt("Zips/SC8245-03 - ABBA - Waterloo.zip");
    expect(abba.audioPath).toMatch(
      new RegExp(`^${abba.videoId.slice(5)}-[a-z2-7]{8}/audio\\.mp3$`),
    );
    expect(abba).toMatchObject({
      container: "zip",
      status: "ok",
    });
    expect(songOf("Zips/SC8245-03 - ABBA - Waterloo.zip")).toMatchObject({
      artist: "ABBA",
      song: "Waterloo",
      rawTitle: "SC8245-03 - ABBA - Waterloo",
    });
    expect((await readdir(cache)).sort()).toEqual(
      [abba, fileAt("Zips/Wham! - Last Christmas.zip")]
        .map((f) => f.audioPath.split("/")[0])
        .sort(),
    );
    expect(s.cacheBytes).toBeGreaterThan(0);

    // Broken files have rows (so the admin sees them) but their songs don't play.
    expect(fileAt("Broken/Noise - Song.cdg")).toMatchObject({
      status: "error",
      error: "no MP3 audio frames found",
    });
    expect(songOf("Broken/Noise - Song.cdg").embeddable).toBe(false);
    expect(songOf("Broken/Short - Lyrics.cdg").embeddable).toBe(false);
    // New songs start unplayable and only the ones with an ok file are turned on.
    expect(s.availability).toEqual({ on: 4, off: 0 });
    expect(s.files).toEqual({ ok: 4, missing: 0, error: 2 });
  });

  it("files that can't be read right now (EACCES): problems, never error rows; read once readable", async () => {
    await putPair(lib, "A/One - Song", 2, 1);
    await putPair(lib, "A/Two - Song", 2, 2);
    await chmod(path.join(lib, "A", "One - Song.mp3"), 0o000);
    await chmod(path.join(lib, "A", "Two - Song.cdg"), 0o000);
    const s = await scan();
    expect(store.files.size).toBe(0);
    expect(s.problems.map((p) => [p.kind, p.path, p.detail?.match(/EACCES/)?.[0]]).sort()).toEqual([
      ["not_readable", "A/One - Song.cdg", "EACCES"],
      ["not_readable", "A/Two - Song.cdg", "EACCES"],
    ]);
    // A known, playable file that becomes unreadable keeps its row and stays playable.
    await chmod(path.join(lib, "A", "One - Song.mp3"), 0o644);
    await chmod(path.join(lib, "A", "Two - Song.cdg"), 0o644);
    await scan();
    expect(fileAt("A/One - Song.cdg").status).toBe("ok");
    await chmod(path.join(lib, "A", "Two - Song.cdg"), 0o000);
    await writeFile(path.join(lib, "A", "Two - Song.mp3"), mp3Bytes(3)); // changed, so re-read
    await scan();
    expect(fileAt("A/Two - Song.cdg")).toMatchObject({ status: "ok", error: null });
    expect(songOf("A/Two - Song.cdg").embeddable).toBe(true);
    await chmod(path.join(lib, "A", "Two - Song.cdg"), 0o644);
  });

  it("an old error row caused by I/O is retried once the file reads; format errors stay", async () => {
    await putPair(lib, "A/One - Song", 2, 1);
    await putPair(lib, "A/Two - Song", 2, 2);
    await scan();
    const one = fileAt("A/One - Song.cdg");
    const two = fileAt("A/Two - Song.cdg");
    Object.assign(one, { status: "error", error: "the audio can't be read: EACCES" });
    Object.assign(two, { status: "error", error: "no MP3 audio frames found" });
    await scan();
    expect(fileAt("A/One - Song.cdg")).toMatchObject({ status: "ok", error: null });
    expect(fileAt("A/Two - Song.cdg")).toMatchObject({ status: "error" });
  });
});

describe("later scans", () => {
  it("an unchanged library is only stat'ed: nothing re-read, nothing rewritten", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await putZip(lib, "A/Queen - Two", 2, 2);
    await scan();
    const before = JSON.stringify([...store.songs.values()]);
    const s = await scan();
    expect(s).toMatchObject({
      unchanged: 2,
      added: 0,
      changed: 0,
      reextracted: 0,
      songs: { inserted: 0, updated: 0 },
    });
    expect(JSON.stringify([...store.songs.values()])).toBe(before);
    // last_seen_at moves at most daily for an unchanged file: not on this scan an hour later.
    const firstSeen = new Date(t - 3_600_000).toISOString();
    expect(fileAt("A/Queen - One.cdg").lastSeenAt).toBe(firstSeen);
    t += 24 * 3_600_000;
    await scan();
    expect(fileAt("A/Queen - One.cdg").lastSeenAt).toBe(new Date(t).toISOString());
  });

  it("a zip whose cached files were removed is extracted again", async () => {
    await putZip(lib, "A/Queen - Two", 2, 2);
    await scan();
    await rm(cache, { recursive: true });
    const s = await scan();
    expect(s.reextracted).toBe(1);
    const f = fileAt("A/Queen - Two.zip");
    expect(await readdir(path.join(cache, f.audioPath.split("/")[0]))).toEqual([
      "audio.mp3",
      "lyrics.cdg",
    ]);
  });

  it("a rename or move keeps the song (the id is the CDG's content)", async () => {
    await putPair(lib, "Old/Queen - One", 2, 1);
    await scan();
    const id = fileAt("Old/Queen - One.cdg").videoId;
    await mkdir(path.join(lib, "New"));
    await rename(
      path.join(lib, "Old", "Queen - One.mp3"),
      path.join(lib, "New", "Queen - The One.mp3"),
    );
    await rename(
      path.join(lib, "Old", "Queen - One.cdg"),
      path.join(lib, "New", "Queen - The One.cdg"),
    );
    const s = await scan();
    expect(fileAt("New/Queen - The One.cdg")).toMatchObject({ videoId: id, status: "ok" });
    expect(fileAt("Old/Queen - One.cdg")).toMatchObject({ videoId: id, status: "missing" });
    expect(store.songs.get(id)).toMatchObject({ embeddable: true, song: "The One" });
    expect(s).toMatchObject({
      added: 1,
      missing: { marked: 1 },
      songs: { inserted: 0, updated: 1 },
    });
  });

  it("the same CDG at two paths (one loose, one zipped) is one song with two files", async () => {
    await putPair(lib, "A/Queen - One", 2, 9);
    await putZip(lib, "B/Queen - One", 2, 9);
    const s = await scan();
    expect(store.songs.size).toBe(1);
    expect(fileAt("A/Queen - One.cdg").videoId).toBe(fileAt("B/Queen - One.zip").videoId);
    expect(s.songs).toEqual({ inserted: 1, updated: 0 });
    // One copy gone: the song still plays from the other.
    await rm(path.join(lib, "A"), { recursive: true });
    await scan();
    expect(fileAt("A/Queen - One.cdg").status).toBe("missing");
    expect(songOf("B/Queen - One.zip").embeddable).toBe(true);
  });

  it("removal turns the song off (never deletes); the file coming back turns it on", async () => {
    for (let i = 0; i < 4; i++) await putPair(lib, `A/Artist - Song ${i}`, 2, i);
    await scan();
    await rm(path.join(lib, "A", "Artist - Song 0.mp3"));
    await rm(path.join(lib, "A", "Artist - Song 0.cdg"));
    let s = await scan();
    expect(s.missing).toEqual({ marked: 1, restored: 0, heldBack: 0 });
    const gone = fileAt("A/Artist - Song 0.cdg");
    expect(gone).toMatchObject({ status: "missing", missingSince: new Date(t).toISOString() });
    expect(store.songs.get(gone.videoId)?.embeddable).toBe(false);
    expect(store.songs.size).toBe(4);
    await putPair(lib, "A/Artist - Song 0", 2, 0);
    s = await scan();
    expect(s.missing.restored).toBe(1);
    expect(fileAt("A/Artist - Song 0.cdg")).toMatchObject({ status: "ok", missingSince: null });
    expect(store.songs.get(gone.videoId)?.embeddable).toBe(true);
    expect(s.availability).toEqual({ on: 1, off: 0 });
  });

  it("safety valve: more than 25% (and 5+) gone at once marks nothing", async () => {
    for (let i = 0; i < 12; i++) await putPair(lib, `A/Artist - Song ${i}`, 2, i);
    await scan();
    for (let i = 0; i < 5; i++) {
      await rm(path.join(lib, "A", `Artist - Song ${i}.mp3`));
      await rm(path.join(lib, "A", `Artist - Song ${i}.cdg`));
    }
    const s = await scan();
    expect(s.missing).toEqual({ marked: 0, restored: 0, heldBack: 5 });
    expect(s.problems.map((p) => p.kind)).toContain("looks_unmounted");
    expect(await store.countFiles()).toEqual({ ok: 12, missing: 0, error: 0 });
    expect([...store.songs.values()].every((x) => x.embeddable)).toBe(true);
    // An emptied folder (an unmounted disk's mount point): the same.
    await rm(lib, { recursive: true });
    await mkdir(lib);
    expect((await scan()).missing.heldBack).toBe(12);
  });

  it("a library folder that isn't there is 'not available', never 'deleted'", async () => {
    for (let i = 0; i < 3; i++) await putPair(lib, `A/Artist - Song ${i}`, 2, i);
    await scan();
    await rm(lib, { recursive: true });
    const s = await scan();
    expect(s).toMatchObject({ available: false, complete: false, missing: { marked: 0 } });
    expect(s.problems[0]).toMatchObject({ kind: "library_unavailable" });
    expect(await store.countFiles()).toEqual({ ok: 3, missing: 0, error: 0 });
  });

  it("an unreadable directory makes the walk incomplete: nothing is marked missing", async () => {
    await putPair(lib, "Locked/Artist - Song", 2, 1);
    await putPair(lib, "Open/Artist - Other", 2, 2);
    await scan();
    await chmod(path.join(lib, "Locked"), 0o000);
    const s = await scan();
    expect(s.complete).toBe(false);
    expect(s.problems.map((p) => p.kind)).toContain("directory_unreadable");
    expect(fileAt("Locked/Artist - Song.cdg").status).toBe("ok");
  });

  it("settle window: a file still being copied is left alone, and isn't marked missing", async () => {
    await putPair(lib, "A/Artist - Song", 2, 1);
    await scan();
    const now = new Date(t + 3_600_000 - 5_000); // 5 s before the next scan
    await writeFile(path.join(lib, "A", "Artist - Song.mp3"), mp3Bytes(3));
    await utimes(path.join(lib, "A", "Artist - Song.mp3"), now, now);
    await put(path.join(lib, "A", "New - Song.mp3"), mp3Bytes(2), now);
    await put(path.join(lib, "A", "New - Song.cdg"), cdgBytes(2, 2), now);
    const s = await scan();
    expect(s).toMatchObject({ settling: 2, added: 0, changed: 0, missing: { marked: 0 } });
    // Still the 2-second recording it was (83 frames: 1.99 s), not the 3-second one being written.
    expect(fileAt("A/Artist - Song.cdg")).toMatchObject({ status: "ok", durationSeconds: 1.99 });
    expect(store.files.has("A/New - Song.cdg")).toBe(false);
    // Settled: picked up.
    const s2 = await scan();
    expect(s2).toMatchObject({ added: 1, changed: 1 });
  });

  it("a curator's edits survive a changed file", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await scan();
    const song = songOf("A/Queen - One.cdg");
    Object.assign(song, { artist: "Freddie", locked: true });
    await writeFile(path.join(lib, "A", "Queen - One.mp3"), mp3Bytes(3));
    await scan();
    expect(songOf("A/Queen - One.cdg")).toMatchObject({ artist: "Freddie", durationSeconds: 3 });
  });

  it("auto order: the side that is a known artist", async () => {
    store.artists.add("toto");
    await putPair(lib, "A/Africa - Toto", 2, 1);
    await scan();
    expect(songOf("A/Africa - Toto.cdg")).toMatchObject({ artist: "Toto", song: "Africa" });
    await putPair(lib, "B/Rosanna - Toto", 2, 2);
    await scan({ order: "artist-first" });
    expect(songOf("B/Rosanna - Toto.cdg")).toMatchObject({ artist: "Rosanna", song: "Toto" });
  });
});

describe("songs search won't list (outside 60-900 s)", () => {
  it("a playable song under 1 minute or over 15 is reported every scan, and stays as it is", async () => {
    await putPair(lib, "A/Short - Jingle", 20, 1);
    await putPair(lib, "A/Fine - Song", 61, 2);
    await putPair(lib, "A/Long - Medley", 901, 3);
    const first = await scan();
    const unlisted = (s: typeof first) =>
      s.problems
        .filter((p) => p.kind === "not_listed_duration")
        .map((p) => [p.path, p.detail])
        .sort();
    expect(unlisted(first)).toEqual([
      ["A/Long - Medley.cdg", "15 min 1 s: longer than 15 minutes"],
      ["A/Short - Jingle.cdg", "20 s: shorter than 1 minute"],
    ]);
    expect(withoutListing(first.problems)).toEqual([]);
    // Still a playable song, with its real length.
    expect(songOf("A/Short - Jingle.cdg")).toMatchObject({ embeddable: true, durationSeconds: 20 });
    expect(fileAt("A/Long - Medley.cdg").status).toBe("ok");

    // Unchanged on the next scan (only stat'ed), and still reported.
    const second = await scan();
    expect(second.unchanged).toBe(3);
    expect(unlisted(second)).toEqual(unlisted(first));
  });

  it("counted apart, the first few listed: they never crowd out other problems", async () => {
    for (let i = 0; i < 8; i++) await putPair(lib, `C/Jingle ${i} - Station`, 20, 10 + i);
    await put(path.join(lib, "C", "Lonely - Lyrics.cdg"), Buffer.alloc(240, 1)); // no .mp3
    for (const s of [await scan(), await scan()]) {
      // ...and the same on the next scan, when they're unchanged.
      expect(s.notListedDuration).toBe(8);
      expect(s.problems.filter((p) => p.kind === "not_listed_duration")).toHaveLength(
        MAX_NOT_LISTED_SHOWN,
      );
      expect(s.problemCount).toBe(1);
      expect(withoutListing(s.problems).map((p) => p.kind)).toEqual(["orphan_cdg"]);
    }
  });

  it("a file that can't play isn't also reported as unlisted", async () => {
    await put(path.join(lib, "B", "Short - Lyrics.mp3"), mp3Bytes(2));
    await put(path.join(lib, "B", "Short - Lyrics.cdg"), Buffer.alloc(100, 1));
    const s = await scan();
    expect(s.problems.map((p) => p.kind)).toEqual(["bad_cdg"]);
  });

  it("the edges match search: whole seconds, 60 and 900 listed, unknown length listed", () => {
    expect(listingProblem("x", null)).toBeNull();
    expect(listingProblem("x", 59.5)).toBeNull(); // the song row keeps 60
    expect(listingProblem("x", 900.4)).toBeNull();
    expect(listingProblem("x", 59.4)).toMatchObject({ kind: "not_listed_duration" });
    expect(listingProblem("x", 900.5)).toMatchObject({ kind: "not_listed_duration" });
  });
});

describe("interruptions", () => {
  it("an interrupted scan keeps its cursor, marks nothing missing, and a resumed one finishes the job", async () => {
    for (const d of ["A", "B", "C", "D"])
      await putPair(lib, `${d}/Artist - Song ${d}`, 2, d.charCodeAt(0));
    await scan();
    // Next time, D/ is gone, and the scan is stopped once B/ is saved (its second heartbeat).
    await rm(path.join(lib, "D"), { recursive: true });
    const scanRow = (await store.requestScan("test"))!;
    const claimed = (await store.claimScan(
      new Date(t + 3_600_000).toISOString(),
      new Date(0).toISOString(),
      "worker-a",
    ))!;
    expect(claimed.id).toBe(scanRow.id);
    const stop = new AbortController();
    let beats = 0;
    const heartbeat = store.heartbeat.bind(store);
    store.heartbeat = async (id, at, cursor, holder) => {
      const held = await heartbeat(id, at, cursor, holder);
      if (++beats === 2) stop.abort();
      return held;
    };
    const first = await scan({
      scan: claimed,
      batchSize: 1,
      signal: stop.signal,
      holder: "worker-a",
    });
    expect(first).toMatchObject({
      interrupted: true,
      complete: false,
      cursor: "B",
      missing: { marked: 0 },
    });
    expect(store.scans[0]).toMatchObject({ status: "running", cursor: "B" });
    expect(fileAt("D/Artist - Song D.cdg").status).toBe("ok");

    // The worker restarted: a stale running scan is taken over, from its cursor.
    store.heartbeat = heartbeat;
    const again = (await store.claimScan(
      new Date(t + 7_200_000).toISOString(),
      new Date(t + 7_000_000).toISOString(),
      "worker-b",
    ))!;
    expect(again).toMatchObject({ id: scanRow.id, cursor: "B" });
    const second = await scan({ scan: again, batchSize: 1, holder: "worker-b" });
    // A resumed scan finishes the walk but marks nothing missing: the paths seen before
    // the restart left with that process. The next full scan does.
    expect(second).toMatchObject({ resumedFrom: "B", complete: true, missing: { marked: 0 } });
    expect(second.dirs).toBe(1); // C only (D is gone)
    expect(fileAt("D/Artist - Song D.cdg").status).toBe("ok");
    const third = await scan();
    expect(third.missing.marked).toBe(1);
    expect(fileAt("A/Artist - Song A.cdg").status).toBe("ok");
    expect(fileAt("D/Artist - Song D.cdg").status).toBe("missing");
  });

  it("a live running scan is not taken over", async () => {
    await store.requestScan("a");
    await store.claimScan(new Date(t).toISOString(), new Date(t - 60_000).toISOString(), "a");
    expect(
      await store.claimScan(
        new Date(t + 1000).toISOString(),
        new Date(t - 60_000).toISOString(),
        "b",
      ),
    ).toBeNull();
    expect(await store.requestScan("b")).not.toBeNull();
    expect(await store.requestScan("c")).toBeNull(); // one waiting at a time
  });
});

describe("the deep check of reported library songs", () => {
  it("a broken file: the song goes off, the report is checked; a fine one stays on", async () => {
    await putPair(lib, "A/Artist - Broken", 2, 1);
    await putPair(lib, "A/Artist - Fine", 2, 2);
    await scan();
    const broken = fileAt("A/Artist - Broken.cdg");
    const fine = fileAt("A/Artist - Fine.cdg");
    store.reports.push({ id: "r1", videoId: broken.videoId, checkedAt: null });
    store.reports.push({ id: "r2", videoId: fine.videoId, checkedAt: null });
    store.reports.push({ id: "r3", videoId: "dQw4w9WgXcQ", checkedAt: null }); // YouTube's: not ours
    // Same size and mtime, so a quick scan sees it unchanged; only the deep check reads it.
    const mp3 = path.join(lib, "A", "Artist - Broken.mp3");
    await writeFile(mp3, Buffer.alloc(mp3Bytes(2).length, 0x41));
    await utimes(mp3, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    const s = await scan();
    expect(s.unchanged).toBe(2);
    expect(s.reports).toEqual({ checked: 2, broken: 1 });
    expect(fileAt("A/Artist - Broken.cdg")).toMatchObject({
      status: "error",
      error: "no MP3 audio frames found",
    });
    expect(store.songs.get(broken.videoId)?.embeddable).toBe(false);
    expect(store.songs.get(fine.videoId)?.embeddable).toBe(true);
    expect(store.reports.map((r) => r.checkedAt !== null)).toEqual([true, true, false]);
  });
});

describe("safety", () => {
  it("a dry run writes nothing: no rows, no cache", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await putZip(lib, "A/Queen - Two", 2, 2);
    const s = await scan({ dryRun: true });
    expect(s).toMatchObject({ dryRun: true, added: 2, songs: { inserted: 2 } });
    expect(store.files.size + store.songs.size).toBe(0);
    await expect(readdir(cache)).rejects.toThrow();
  });

  it("refuses a cache folder inside the library folder", async () => {
    await expect(scan({ cacheDir: path.join(lib, ".cache") })).rejects.toThrow(
      /must not be inside the library/,
    );
  });

  it("never writes inside the library folder", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await putZip(lib, "A/Queen - Two", 2, 2);
    const list = async () => (await readdir(lib, { recursive: true })).sort();
    const before = await list();
    await scan();
    await scan();
    expect(await list()).toEqual(before);
  });
});
