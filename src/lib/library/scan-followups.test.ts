// @vitest-environment node
// published_at, names from a Mac (NFD), the zip cache key and its clean-up, cloud-drive
// placeholders, and --prune-library-cache.
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  truncate,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { libraryConfig } from "./roots";
import { artistKey } from "./parse-file-name";
import { pruneLibraryCache } from "./prune";
import { deepCheckFile, isPlaceholderError, scanLibrary, type ScanOptions } from "./scan";
import { MemoryLibraryStore } from "./store";
import { cdgBytes, makeZip, mp3Bytes, put, putPair, withoutListing } from "./testing";

let base: string;
let lib: string;
let cache: string;
let store: MemoryLibraryStore;
let t: number;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "encore-follow-"));
  lib = path.join(base, "library");
  cache = path.join(base, "cache");
  await mkdir(lib, { recursive: true });
  store = new MemoryLibraryStore(artistKey);
  // The test clock starts at the real time (whole hour): files the test writes get a
  // real mtime, and a fixed past clock would see them as still being copied.
  t = Math.floor(Date.now() / 3_600_000) * 3_600_000;
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function scan(over: Partial<ScanOptions> = {}) {
  t += 3_600_000;
  return scanLibrary({ store, libraryDir: lib, cacheDir: cache, now: () => new Date(t), ...over });
}
const fileAt = (p: string) => store.files.get(p)!;
const songOf = (p: string) => store.songs.get(fileAt(p).videoId)!;

describe("published_at", () => {
  it("none by default (after dated YouTube songs); the file's mtime when asked", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await scan();
    expect(songOf("A/Queen - One.cdg").publishedAt).toBeNull();
    await putPair(lib, "A/Queen - Two", 2, 2);
    await scan({ publishedAt: "mtime" });
    expect(songOf("A/Queen - Two.cdg").publishedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(libraryConfig({}).publishedAt).toBe("none");
    expect(libraryConfig({ ENCORE_LIBRARY_PUBLISHED_AT: "mtime" }).publishedAt).toBe("mtime");
  });
});

describe("names from a Mac (NFD)", () => {
  it("an NFD .mp3 pairs with an NFC .cdg; raw_title and names are NFC; paths stay byte-exact", async () => {
    const nfd = "Beyoncé - Halo";
    const nfc = "Beyoncé - Halo";
    await put(path.join(lib, "A", `${nfd}.mp3`), mp3Bytes(3));
    await put(path.join(lib, "A", `${nfc}.cdg`), cdgBytes(3, 1));
    // A whole Mac copy: both NFD, and a Thai one.
    await put(path.join(lib, "B", `${nfd}.MP3`), mp3Bytes(3));
    await put(path.join(lib, "B", `${nfd}.cdg`), cdgBytes(3, 2));
    const thai = "เบิร์ด ธงไชย - ฝากไว้".normalize("NFD");
    await put(path.join(lib, "B", `${thai}.mp3`), mp3Bytes(3));
    await put(path.join(lib, "B", `${thai}.cdg`), cdgBytes(3, 3));
    const s = await scan();
    expect(withoutListing(s.problems)).toEqual([]);
    expect(s.added).toBe(3);

    const a = fileAt(`A/${nfc}.cdg`);
    expect(a).toMatchObject({ audioPath: `A/${nfd}.mp3`, status: "ok" });
    const b = fileAt(`B/${nfd}.cdg`);
    expect(b.path).toBe(`B/${nfd}.cdg`); // byte-exact: the file opens by it
    expect(Buffer.from(b.path).equals(Buffer.from(`B/${nfd}.cdg`))).toBe(true);
    for (const song of [songOf(`A/${nfc}.cdg`), songOf(`B/${nfd}.cdg`)]) {
      expect(song.rawTitle).toBe(nfc);
      expect(song.artist).toBe("Beyoncé");
      expect(song.artist!.normalize("NFC")).toBe(song.artist);
    }
    expect(songOf(`B/${thai}.cdg`)).toMatchObject({
      artist: "เบิร์ด ธงไชย",
      song: "ฝากไว้",
      language: "th",
    });
    // The stored paths open the files.
    expect((await readFile(path.join(lib, b.audioPath))).length).toBe(mp3Bytes(3).length);
  });

  it("an NFC and an NFD copy of one name in one folder: ambiguous, not guessed", async () => {
    await put(path.join(lib, "A", "Beyoncé - Halo.mp3"), mp3Bytes(2));
    await put(path.join(lib, "A", "Beyoncé - Halo.mp3"), mp3Bytes(2));
    await put(path.join(lib, "A", "Beyoncé - Halo.cdg"), cdgBytes(2, 1));
    const s = await scan();
    expect(s.problems.map((p) => p.kind)).toEqual(["ambiguous"]);
    expect(store.files.size).toBe(0);
  });
});

describe("the zip cache", () => {
  const zip = (cdgVariant: number, mp3Seconds: number) =>
    makeZip([
      { name: "song.cdg", data: cdgBytes(3, cdgVariant), method: "deflate" },
      { name: "song.mp3", data: mp3Bytes(mp3Seconds), method: "deflate" },
    ]);

  it("two zips with the same lyrics but different audio: one song, separate extractions", async () => {
    await put(path.join(lib, "A", "Queen - One.zip"), zip(1, 3));
    await put(path.join(lib, "B", "Queen - One.zip"), zip(1, 4));
    await scan();
    const a = fileAt("A/Queen - One.zip");
    const b = fileAt("B/Queen - One.zip");
    expect(a.videoId).toBe(b.videoId);
    expect(a.audioPath).not.toBe(b.audioPath);
    expect((await readFile(path.join(cache, a.audioPath))).equals(Buffer.from(mp3Bytes(3)))).toBe(
      true,
    );
    expect((await readFile(path.join(cache, b.audioPath))).equals(Buffer.from(mp3Bytes(4)))).toBe(
      true,
    );
    expect(store.songs.size).toBe(1);
  });

  it("a changed zip: the new extraction is used and the old one removed, unless another zip uses it", async () => {
    await put(path.join(lib, "A", "Queen - One.zip"), zip(1, 3));
    await put(path.join(lib, "B", "Queen - One.zip"), zip(1, 3)); // identical: shares the folder
    await scan();
    const before = fileAt("A/Queen - One.zip").audioPath.split("/")[0];
    expect(fileAt("B/Queen - One.zip").audioPath.split("/")[0]).toBe(before);

    await put(path.join(lib, "A", "Queen - One.zip"), zip(1, 5), new Date("2026-02-01T00:00:00Z"));
    let s = await scan();
    const after = fileAt("A/Queen - One.zip").audioPath.split("/")[0];
    expect(after).not.toBe(before);
    expect(s.cacheRemoved).toBe(0); // B still uses it
    expect((await readdir(cache)).sort()).toEqual([before, after].sort());

    await put(path.join(lib, "B", "Queen - One.zip"), zip(1, 6), new Date("2026-02-01T00:00:00Z"));
    s = await scan();
    expect(s.cacheRemoved).toBe(1);
    expect(await readdir(cache)).not.toContain(before);
    for (const p of ["A/Queen - One.zip", "B/Queen - One.zip"])
      expect(await readdir(path.join(cache, fileAt(p).audioPath.split("/")[0]))).toEqual([
        "audio.mp3",
        "lyrics.cdg",
      ]);
  });
});

describe("cloud-drive placeholders", () => {
  it("an empty file: 'not downloaded yet', never an error; a known song stays playable", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await scan();
    await truncate(path.join(lib, "A", "Queen - One.mp3"), 0);
    await utimes(
      path.join(lib, "A", "Queen - One.mp3"),
      new Date("2026-03-01"),
      new Date("2026-03-01"),
    );
    await put(path.join(lib, "A", "Queen - New.mp3"), mp3Bytes(2));
    await put(path.join(lib, "A", "Queen - New.cdg"), "");
    await put(path.join(lib, "A", "Queen - Zip.zip"), "");
    const s = await scan();
    expect(s.notDownloaded).toBe(3);
    expect(s.problems.map((p) => [p.kind, p.path]).sort()).toEqual([
      ["not_downloaded", "A/Queen - New.cdg"],
      ["not_downloaded", "A/Queen - One.cdg"],
      ["not_downloaded", "A/Queen - Zip.zip"],
    ]);
    expect(fileAt("A/Queen - One.cdg")).toMatchObject({ status: "ok", error: null });
    expect(songOf("A/Queen - One.cdg").embeddable).toBe(true);
    expect(store.files.has("A/Queen - New.cdg")).toBe(false);
    expect(s.missing.marked).toBe(0); // seen, so not missing
  });

  it("the deep check: a placeholder is inconclusive (report kept for later), never 'broken'", async () => {
    await putPair(lib, "A/Queen - One", 2, 1);
    await scan();
    const f = fileAt("A/Queen - One.cdg");
    store.reports.push({ id: "r1", videoId: f.videoId, checkedAt: null });
    const mp3 = path.join(lib, "A", "Queen - One.mp3");
    const orig = {
      atime: new Date("2026-01-01T00:00:00Z"),
      mtime: new Date("2026-01-01T00:00:00Z"),
    };
    // Same size and mtime as before (a placeholder that still reports its size), unreadable content:
    // simulate with a file removed between the walk and the check.
    expect(
      await deepCheckFile({ ...f, audioPath: "A/gone.mp3" }, { libraryDir: lib, cacheDir: cache }),
    ).toEqual({
      notDownloaded: "the audio can't be read right now (ENOENT)",
    });
    await truncate(mp3, 0);
    await utimes(mp3, orig.atime, orig.mtime);
    const s = await scan();
    expect(s.reports).toEqual({ checked: 0, broken: 0 });
    expect(store.reports[0].checkedAt).toBeNull();
    expect(fileAt("A/Queen - One.cdg").status).toBe("ok");
    expect(songOf("A/Queen - One.cdg").embeddable).toBe(true);
    // Downloaded again (the real content): checked, fine.
    await writeFile(mp3, mp3Bytes(2));
    await utimes(mp3, orig.atime, orig.mtime);
    expect((await scan()).reports).toEqual({ checked: 1, broken: 0 });
  });

  it("which errors count as 'not downloaded'", () => {
    const err = (code: string) => Object.assign(new Error(code), { code });
    expect(["EIO", "ENOENT", "ETIMEDOUT", "EAGAIN"].map((c) => isPlaceholderError(err(c)))).toEqual(
      [true, true, true, true],
    );
    expect(isPlaceholderError(err("EACCES"))).toBe(false);
    expect(isPlaceholderError(new Error("x"))).toBe(false);
  });
});

describe("--prune-library-cache", () => {
  it("removes only unused extractions with our names; dry run removes nothing", async () => {
    await put(
      path.join(lib, "A", "Queen - One.zip"),
      makeZip([
        { name: "a.cdg", data: cdgBytes(2, 1) },
        { name: "a.mp3", data: mp3Bytes(2) },
      ]),
    );
    await scan();
    const used = fileAt("A/Queen - One.zip").audioPath.split("/")[0];
    const unused = "abcdefghijklmnop-abcdefgh";
    const legacy = "qrstuvwxyz234567";
    for (const d of [unused, legacy, ".tmp-0123456789ab", ".tmp-ba9876543210", "not-ours"]) {
      await mkdir(path.join(cache, d), { recursive: true });
      await writeFile(path.join(cache, d, "audio.mp3"), "x".repeat(1000));
    }
    const hourAgo = new Date(Date.now() - 2 * 3_600_000);
    await utimes(path.join(cache, ".tmp-0123456789ab"), hourAgo, hourAgo); // stale leftover
    await writeFile(path.join(cache, "stray.txt"), "x");
    const outside = path.join(base, "elsewhere");
    await mkdir(outside);
    await writeFile(path.join(outside, "keep.mp3"), "x");
    await symlink(outside, path.join(cache, "zyxwvutsrqponmlk-zyxwvuts")); // a symlink named like ours

    const dry = await pruneLibraryCache({ store, cacheDir: cache, libraryDir: lib, dryRun: true });
    expect(dry.removed.sort()).toEqual([".tmp-0123456789ab", legacy, unused].sort());
    expect(dry.bytes).toBe(3000);
    expect((await readdir(cache)).length).toBe(8);

    const real = await pruneLibraryCache({ store, cacheDir: cache, libraryDir: lib });
    expect(real.removed.sort()).toEqual(dry.removed.sort());
    expect((await readdir(cache)).sort()).toEqual(
      [".tmp-ba9876543210", "not-ours", "stray.txt", used, "zyxwvutsrqponmlk-zyxwvuts"].sort(),
    );
    expect(await readdir(outside)).toEqual(["keep.mp3"]);
    expect(real.ignored.sort()).toEqual(
      ["not-ours", "stray.txt", "zyxwvutsrqponmlk-zyxwvuts"].sort(),
    );
  });

  it("a missing file's extraction is kept (it may come back); a cache inside the library is refused", async () => {
    await put(
      path.join(lib, "A", "Queen - One.zip"),
      makeZip([
        { name: "a.cdg", data: cdgBytes(2, 1) },
        { name: "a.mp3", data: mp3Bytes(2) },
      ]),
    );
    await scan();
    await rm(path.join(lib, "A"), { recursive: true });
    await scan();
    expect(fileAt("A/Queen - One.zip").status).toBe("missing");
    expect((await pruneLibraryCache({ store, cacheDir: cache, libraryDir: lib })).removed).toEqual(
      [],
    );
    await mkdir(path.join(lib, "cache"));
    await expect(
      pruneLibraryCache({ store, cacheDir: path.join(lib, "cache"), libraryDir: lib }),
    ).rejects.toThrow(/inside the library/);
  });
});
