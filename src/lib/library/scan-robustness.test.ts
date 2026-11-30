// @vitest-environment node
// One bad file never stops a scan; I/O trouble is never a permanent error; two scanners;
// names PostgREST can't carry; Mac zips; size limits; same lyrics, different audio.
import { chmod, mkdir, mkdtemp, readdir, rm, truncate, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { artistKey } from "./parse-file-name";
import { checkFileRow, scanLibrary, type ScanOptions } from "./scan";
import { MemoryLibraryStore } from "./store";
import { cdgBytes, makeZip, mp3Bytes, put, putPair, putZip, withoutListing } from "./testing";
import { readKaraokeZip } from "./zip";

let base: string;
let lib: string;
let cache: string;
let store: MemoryLibraryStore;
let t: number;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "encore-robust-"));
  lib = path.join(base, "library");
  cache = path.join(base, "cache");
  await mkdir(lib, { recursive: true });
  store = new MemoryLibraryStore(artistKey);
  // The test clock starts at the real time (whole hour): files the test writes get a
  // real mtime, and a fixed past clock would see them as still being copied.
  t = Math.floor(Date.now() / 3_600_000) * 3_600_000;
});
afterEach(async () => {
  await chmod(cache, 0o755).catch(() => {});
  await rm(base, { recursive: true, force: true });
});

async function scan(over: Partial<ScanOptions> = {}) {
  t += 3_600_000;
  return scanLibrary({ store, libraryDir: lib, cacheDir: cache, now: () => new Date(t), ...over });
}
const fileAt = (p: string) => store.files.get(p)!;
const songOf = (p: string) => store.songs.get(fileAt(p).videoId)!;

/** An MP3 whose Xing header claims 0xFFFFFFFF frames (about 3 years). */
function corruptXingMp3(): Buffer {
  const frame = () => {
    const f = Buffer.alloc(417);
    f.set([0xff, 0xfb, 0x90, 0xc0]);
    return f;
  };
  const first = frame();
  first.write("Xing", 21, "latin1");
  first.writeUInt32BE(1, 25);
  first.writeUInt32BE(0xffffffff, 29);
  return Buffer.concat([first, ...Array.from({ length: 20 }, frame)]);
}

describe("one bad file never stops a scan", () => {
  it("a corrupt Xing frame count: the lyrics' length is used, and the song plays", async () => {
    await put(path.join(lib, "A", "Queen - Corrupt.mp3"), corruptXingMp3());
    await put(path.join(lib, "A", "Queen - Corrupt.cdg"), cdgBytes(30, 1));
    await putPair(lib, "A/Queen - Fine", 2, 2);
    const s = await scan();
    expect(s.complete).toBe(true);
    expect(fileAt("A/Queen - Corrupt.cdg")).toMatchObject({ status: "ok", durationSeconds: 30 });
    expect(songOf("A/Queen - Corrupt.cdg")).toMatchObject({
      durationSeconds: 30,
      embeddable: true,
    });
    expect(s.problems.find((p) => p.path === "A/Queen - Corrupt.cdg")?.detail).toMatch(
      /impossible length/,
    );
    expect(songOf("A/Queen - Fine.cdg").embeddable).toBe(true);
  });

  it('a "\\" in a name, or a path over 1,024 characters: a problem; the others are saved', async () => {
    await putPair(lib, "A/Back\\slash - Song", 2, 1);
    const deep = Array.from({ length: 6 }, (_, i) => `${String(i).repeat(200)}`).join("/"); // 1,205 + name
    await putPair(lib, `${deep}/Long - Song`, 2, 2);
    await putPair(lib, "A/Queen - Fine", 2, 3);
    const s = await scan();
    expect(s.complete).toBe(true);
    expect(store.files.size).toBe(1);
    expect(withoutListing(s.problems).map((p) => p.kind)).toEqual(["bad_name", "bad_name"]);
    const why = Object.fromEntries(
      withoutListing(s.problems).map((p) => [p.path.slice(0, 20), p.detail]),
    );
    expect(why["A/Back\\slash - Song."]).toMatch(/a "\\" in the name/);
    expect(Object.values(why).some((d) => /longer than 1024/.test(d ?? ""))).toBe(true);
    expect(songOf("A/Queen - Fine.cdg").embeddable).toBe(true);
  });

  it("a batch write the database refuses: retried row by row; the bad row is a problem, the rest saved", async () => {
    for (let i = 0; i < 5; i++) await putPair(lib, `A/Artist - Song ${i}`, 2, i);
    store.rejectFile = (row) => row.path.includes("Song 3");
    const s = await scan();
    expect(s.complete).toBe(true);
    expect([...store.files.keys()].sort()).toEqual(
      [0, 1, 2, 4].map((i) => `A/Artist - Song ${i}.cdg`),
    );
    expect(s.problems.find((p) => p.path === "A/Artist - Song 3.cdg")).toMatchObject({
      kind: "save_failed",
      detail: expect.stringMatching(/couldn't be saved/),
    });
    // The saved ones are playable; the song whose file couldn't be saved is not.
    expect([0, 1, 2, 4].every((i) => songOf(`A/Artist - Song ${i}.cdg`).embeddable)).toBe(true);
    const orphanSong = [...store.songs.values()].find((x) => x.song === "Song 3");
    expect(orphanSong?.embeddable).toBe(false);
  });

  it("checkFileRow: impossible durations are dropped, bad paths refused", () => {
    const row = {
      container: "pair" as const,
      path: "A/x.cdg",
      audioPath: "A/x.mp3",
      cdgPath: "A/x.cdg",
      sizeBytes: 10,
      mtime: "2026-01-01T00:00:00.000Z",
      audioBytes: 5,
      cdgBytes: 5,
      cdgSha256: "0".repeat(64),
      videoId: "file:aaaaaaaaaaaaaaaa",
      durationSeconds: 1e9,
      status: "ok" as const,
      error: null,
      missingSince: null,
      lastSeenAt: "2026-01-01T00:00:00.000Z",
    };
    expect(checkFileRow(row).row.durationSeconds).toBeNull();
    expect(checkFileRow({ ...row, durationSeconds: Number.NaN }).row.durationSeconds).toBeNull();
    expect(checkFileRow({ ...row, path: "../x.cdg" }).problem).toMatch(/leaves the library/);
    expect(checkFileRow({ ...row, audioPath: "A/x.wav" }).problem).toMatch(/extensions/);
  });
});

describe("I/O trouble is never a permanent error", () => {
  it("a cache that can't be written: a problem about the cache, not an error row", async () => {
    await putZip(lib, "A/Queen - Zip", 2, 1);
    await mkdir(cache, { recursive: true });
    await chmod(cache, 0o555);
    const s = await scan();
    expect(store.files.size).toBe(0);
    expect(s.problems[0]).toMatchObject({ kind: "cache_failed", path: "A/Queen - Zip.zip" });
    expect(s.problems[0].detail).toMatch(/couldn't extract into the cache/);
    await chmod(cache, 0o755);
    await scan();
    expect(fileAt("A/Queen - Zip.zip").status).toBe("ok");
  });

  it("with the library folder away, the deep check waits (reports stay open)", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await scan();
    store.reports.push({ id: "r1", videoId: fileAt("A/Queen - One.cdg").videoId, checkedAt: null });
    await rm(lib, { recursive: true });
    const s = await scan();
    expect(s.available).toBe(false);
    expect(store.reports[0].checkedAt).toBeNull();
    expect(fileAt("A/Queen - One.cdg").status).toBe("ok");
  });
});

describe("two scanners", () => {
  it("the heartbeat moves on a timer during a long batch, so a live scan is never taken over", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    const real = () => new Date();
    await store.requestScan("worker");
    const claimed = (await store.claimScan(real().toISOString(), new Date(0).toISOString(), "a"))!;
    // A slow database: the batch takes 300 ms; the heartbeat ticks every 20 ms.
    const save = store.saveFiles.bind(store);
    store.saveFiles = async (rows) => {
      await new Promise((r) => setTimeout(r, 300));
      return save(rows);
    };
    const running = scanLibrary({
      store,
      libraryDir: lib,
      cacheDir: cache,
      now: real,
      scan: claimed,
      heartbeatMs: 20,
      holder: "a",
    });
    await new Promise((r) => setTimeout(r, 150));
    // A second worker with a 100 ms stale rule finds a fresh heartbeat: hands off.
    const second = await store.claimScan(
      real().toISOString(),
      new Date(Date.now() - 100).toISOString(),
      "b",
    );
    expect(second).toBeNull();
    await running;
    const beatAge = Date.now() - Date.parse(store.scans[0].heartbeatAt!);
    expect(beatAge).toBeLessThan(1000);
  });

  it("two extractions of the same zip at once: one wins, the other uses it, no error", async () => {
    await putZip(lib, "A/Queen - Zip", 2, 1);
    const file = path.join(lib, "A", "Queen - Zip.zip");
    const [a, b] = await Promise.all([
      readKaraokeZip(file, { cacheRoot: cache }),
      readKaraokeZip(file, { cacheRoot: cache }),
    ]);
    expect(a.audioPath).toBe(b.audioPath);
    expect((await readdir(cache)).filter((n) => !n.startsWith("."))).toEqual([a.cacheKey]);
    expect((await readdir(cache)).filter((n) => n.startsWith(".tmp-"))).toEqual([]);
    expect(await readdir(path.join(cache, a.cacheKey))).toEqual(["audio.mp3", "lyrics.cdg"]);
  });
});

describe('names with "" and other characters', () => {
  it("a zip and a loose pair with quotes and commas; settling and not downloaded too", async () => {
    await putPair(lib, 'Weird "Al" Yankovic/Eat It, (Live)', 2, 1);
    await putZip(lib, 'Weird "Al" Yankovic/White & "Nerdy"', 2, 2);
    await scan();
    expect(fileAt('Weird "Al" Yankovic/Eat It, (Live).cdg').status).toBe("ok");
    expect(songOf('Weird "Al" Yankovic/White & "Nerdy".zip')).toMatchObject({
      artist: 'Weird "Al" Yankovic',
      song: 'White & "Nerdy"',
    });
    // Unchanged on the next scan (found again by its exact path).
    const s = await scan();
    expect(s).toMatchObject({ unchanged: 2, added: 0 });
    // Being rewritten (settling), and a placeholder: kept, not missing.
    const now = new Date(t + 3_600_000 - 5_000);
    await utimes(path.join(lib, 'Weird "Al" Yankovic', "Eat It, (Live).mp3"), now, now);
    await truncate(path.join(lib, 'Weird "Al" Yankovic', 'White & "Nerdy".zip'), 0);
    const s2 = await scan();
    expect(s2).toMatchObject({ settling: 1, notDownloaded: 1, missing: { marked: 0 } });
    expect(fileAt('Weird "Al" Yankovic/White & "Nerdy".zip').status).toBe("ok");
  });
});

describe("Mac zips", () => {
  it("ignores __MACOSX/, ._ files and .DS_Store", async () => {
    await put(
      path.join(lib, "A", "Queen - Mac.zip"),
      makeZip([
        { name: "Queen - Mac.mp3", data: mp3Bytes(2) },
        { name: "Queen - Mac.cdg", data: cdgBytes(2, 1) },
        { name: "__MACOSX/._Queen - Mac.mp3", data: Buffer.alloc(100, 1) },
        { name: "__MACOSX/._Queen - Mac.cdg", data: Buffer.alloc(100, 2) },
        { name: "._Queen - Mac.cdg", data: Buffer.alloc(100, 3) },
        { name: ".DS_Store", data: Buffer.alloc(100, 4) },
      ]),
    );
    const s = await scan();
    expect(withoutListing(s.problems)).toEqual([]);
    expect(fileAt("A/Queen - Mac.zip")).toMatchObject({ status: "ok", cdgBytes: 2 * 7200 });
  });
});

describe("loose file size limits", () => {
  it("a .cdg over 20 MiB or an .mp3 over 60 MiB: a problem; a known file becomes an error", async () => {
    await putPair(lib, "A/Queen - Big Lyrics", 2, 1);
    await putPair(lib, "A/Queen - Big Audio", 2, 2);
    await scan();
    await truncate(path.join(lib, "A", "Queen - Big Lyrics.cdg"), 21 * 1024 * 1024); // sparse
    await truncate(path.join(lib, "A", "Queen - Big Audio.mp3"), 61 * 1024 * 1024);
    await putPair(lib, "A/Queen - New Big", 2, 3);
    await truncate(path.join(lib, "A", "Queen - New Big.cdg"), 21 * 1024 * 1024);
    const s = await scan();
    expect(s.problems.map((p) => [p.kind, p.path]).sort()).toEqual([
      ["bad_audio", "A/Queen - Big Audio.cdg"],
      ["bad_cdg", "A/Queen - Big Lyrics.cdg"],
      ["bad_cdg", "A/Queen - New Big.cdg"],
    ]);
    expect(fileAt("A/Queen - Big Lyrics.cdg").status).toBe("error");
    expect(songOf("A/Queen - Big Lyrics.cdg").embeddable).toBe(false);
    expect(store.files.has("A/Queen - New Big.cdg")).toBe(false);
  });
});

describe("same lyrics, different audio", () => {
  it("one song; the first file found plays, every scan; the other is listed", async () => {
    await putPair(lib, "A/Queen - One", 3, 7);
    await scan();
    await put(path.join(lib, "B", "Queen - One.mp3"), mp3Bytes(4));
    await put(path.join(lib, "B", "Queen - One.cdg"), cdgBytes(3, 7));
    const s = await scan();
    expect(fileAt("A/Queen - One.cdg").videoId).toBe(fileAt("B/Queen - One.cdg").videoId);
    expect(withoutListing(s.problems)).toEqual([
      expect.objectContaining({
        kind: "same_lyrics_different_audio",
        path: "B/Queen - One.cdg",
        detail: expect.stringMatching(/same lyrics as A\/Queen - One.cdg but different audio/),
      }),
    ]);
    // Stable: A was first, and stays first.
    expect(fileAt("A/Queen - One.cdg").createdAt < fileAt("B/Queen - One.cdg").createdAt).toBe(
      true,
    );
    await writeFile(path.join(lib, "A", "Queen - One.mp3"), mp3Bytes(3)); // A changes
    const s2 = await scan();
    expect(s2.problems.find((p) => p.kind === "same_lyrics_different_audio")?.path).toBe(
      "B/Queen - One.cdg",
    );
  });
});

describe("a good new song never stays unplayable", () => {
  it("availability writes lost halfway: the end-of-scan reconcile (or the next scan's) turns it on", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    store.failSetSongAvailability = 5; // every per-batch write fails
    const reconcile = store.reconcileAvailability.bind(store);
    let failReconcile = true;
    store.reconcileAvailability = async () => {
      if (failReconcile) {
        failReconcile = false;
        throw new Error("simulated blip");
      }
      return reconcile();
    };
    const first = await scan();
    expect(first.complete).toBe(true);
    expect(songOf("A/Queen - One.cdg").embeddable).toBe(false); // both writes failed
    expect(first.problems.map((p) => p.kind)).toContain("save_failed");
    // The file is unchanged now, so nothing revisits the song... except the reconcile.
    const second = await scan();
    expect(second.unchanged).toBe(1);
    expect(songOf("A/Queen - One.cdg").embeddable).toBe(true);
    expect(second.availability.on).toBe(1);
  });
});

describe("the scan lease", () => {
  it("a late timer write after a takeover is refused and changes nothing", async () => {
    await store.requestScan("worker");
    const a = (await store.claimScan(new Date(t).toISOString(), new Date(0).toISOString(), "A"))!;
    // B takes over (A's heartbeat is stale for B's rule).
    const b = (await store.claimScan(
      new Date(t + 600_000).toISOString(),
      new Date(t + 1).toISOString(),
      "B",
    ))!;
    expect(b).toMatchObject({ id: a.id, claimedBy: "B" });
    expect(await store.heartbeat(a.id, new Date(t + 700_000).toISOString(), "Z", "A")).toBe(false);
    expect(store.scans[0]).toMatchObject({
      claimedBy: "B",
      heartbeatAt: new Date(t + 600_000).toISOString(),
    });
    expect(await store.finishScan(a.id, "done", {}, new Date(t + 800_000).toISOString(), "A")).toBe(
      false,
    );
    expect(store.scans[0].status).toBe("running");
    expect(await store.finishScan(a.id, "done", {}, new Date(t + 900_000).toISOString(), "B")).toBe(
      true,
    );
  });

  it("a stale worker whose scan was taken over stops: nothing marked missing, no result written", async () => {
    for (const d of ["A", "B", "C"]) await putPair(lib, `${d}/Artist - ${d}`, 2, d.charCodeAt(0));
    await scan(); // a first full scan without a lease
    await rm(path.join(lib, "C"), { recursive: true }); // would be marked missing by a full scan
    await store.requestScan("worker");
    const mine = (await store.claimScan(
      new Date(t).toISOString(),
      new Date(0).toISOString(),
      "old",
    ))!;
    // After the first batch, another worker takes the scan over.
    const beat = store.heartbeat.bind(store);
    let taken = false;
    store.heartbeat = async (id, at, cursor, holder) => {
      if (!taken) {
        taken = true;
        await store.claimScan(
          new Date(t + 10 * 60_000).toISOString(),
          new Date(t + 10 * 60_000).toISOString(),
          "new",
        );
      }
      return beat(id, at, cursor, holder);
    };
    const s = await scan({ scan: mine, holder: "old", batchSize: 1 });
    expect(s).toMatchObject({ lost: true, complete: false, missing: { marked: 0 } });
    expect(fileAt("C/Artist - C.cdg").status).toBe("ok");
    expect(store.scans.at(-1)).toMatchObject({ status: "running", claimedBy: "new" });
  });
});
