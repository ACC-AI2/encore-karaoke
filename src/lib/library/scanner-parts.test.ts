// @vitest-environment node
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LIBRARY_ID } from "../room/ids";
import { parseTitle } from "../youtube/parse-title";
import { silentMp3 } from "./fixtures";
import { base32, hashFile, libraryIdFromSha256 } from "./id";
import { id3v2Size, mp3Duration, readMp3Duration, reconcileDuration } from "./mp3-duration";
import { pairDirectory } from "./pair";
import { cleanFileName, parseFileName, parseOrder } from "./parse-file-name";
import { cdgBytes, makeZip, mp3Bytes, put } from "./testing";
import { compareDirs, walkLibrary, type WalkDir } from "./walk";
import { CACHE_KEY, readKaraokeZip, ZIP_LIMITS, ZipRefused } from "./zip";

let base: string;
beforeAll(async () => {
  base = await mkdtemp(path.join(tmpdir(), "encore-scan-parts-"));
});
afterAll(async () => {
  await chmod(path.join(base, "walk", "Locked"), 0o755).catch(() => {});
  await rm(base, { recursive: true, force: true });
});

describe("ids", () => {
  it("RFC 4648 base32, lowercase, no padding", () => {
    // RFC 4648 test vectors.
    const enc = (s: string) => base32(Buffer.from(s));
    expect([
      enc(""),
      enc("f"),
      enc("fo"),
      enc("foo"),
      enc("foob"),
      enc("fooba"),
      enc("foobar"),
    ]).toEqual(["", "my", "mzxq", "mzxw6", "mzxw6yq", "mzxw6ytb", "mzxw6ytboi"]);
  });

  it("file: + 16 base32 characters of the CDG's sha256, matching the contract's LIBRARY_ID", async () => {
    const file = path.join(base, "id.cdg");
    const data = cdgBytes(2, 7);
    await put(file, data);
    const h = await hashFile(file);
    expect(h.sha256).toBe(createHash("sha256").update(data).digest("hex"));
    expect(h.bytes).toBe(data.length);
    const id = libraryIdFromSha256(h.sha256);
    expect(id).toMatch(LIBRARY_ID);
    expect(id).toBe(`file:${base32(Buffer.from(h.sha256, "hex")).slice(0, 16)}`);
    expect(() => libraryIdFromSha256("xyz")).toThrow();
  });
});

describe("mp3 duration", () => {
  function frame(b2: number, b3 = 0xc0, len = 417) {
    const f = Buffer.alloc(len);
    f.set([0xff, 0xfb, b2, b3]);
    return f;
  }

  it("CBR without a tag: from the bitrate (the silent fixture is exact)", () => {
    const mp3 = silentMp3(12.5);
    const info = mp3Duration(mp3.bytes, { headOffset: 0, fileSize: mp3.bytes.length });
    expect(info).toMatchObject({ method: "bitrate", firstFrame: 0 });
    expect(info!.durationSeconds).toBeCloseTo(mp3.durationSeconds, 6);
    expect(info!.header).toMatchObject({
      version: 1,
      bitrateKbps: 32,
      sampleRate: 48000,
      mono: true,
    });
  });

  it("a Xing/Info frame count wins over the bitrate", () => {
    // MPEG-1 Layer III, 128 kbit/s, 44.1 kHz, mono: 417-byte frames.
    const first = frame(0x90);
    first.write("Xing", 4 + 17, "latin1");
    first.writeUInt32BE(1, 4 + 17 + 4); // flags: frames present
    first.writeUInt32BE(1000, 4 + 17 + 8);
    const head = Buffer.concat([first, frame(0x90), frame(0x90)]);
    const info = mp3Duration(head, { headOffset: 0, fileSize: 10_000_000 });
    expect(info?.method).toBe("xing");
    expect(info!.durationSeconds).toBeCloseTo((1000 * 1152) / 44100, 6);
    // Info (LAME's CBR tag) is the same thing.
    first.write("Info", 4 + 17, "latin1");
    expect(mp3Duration(head, { headOffset: 0, fileSize: 10_000_000 })?.method).toBe("xing");
  });

  it("a VBRI frame count", () => {
    const first = frame(0x90);
    first.write("VBRI", 36, "latin1");
    first.writeUInt32BE(2000, 36 + 14);
    const info = mp3Duration(Buffer.concat([first, frame(0x90)]), { headOffset: 0, fileSize: 1e7 });
    expect(info?.method).toBe("vbri");
    expect(info!.durationSeconds).toBeCloseTo((2000 * 1152) / 44100, 6);
  });

  it("skips an ID3v2 tag and an ID3v1 trailer, and a stray 0xFF sync in the tag", async () => {
    const mp3 = Buffer.from(mp3Bytes(10));
    const tag = Buffer.alloc(10 + 1000);
    tag.write("ID3", 0, "latin1");
    tag[3] = 3;
    tag[8] = 7;
    tag[9] = 104; // syncsafe 1000
    tag[50] = 0xff;
    tag[51] = 0xfb; // a fake sync with no frame after it
    const trailer = Buffer.alloc(128);
    trailer.write("TAG", 0, "latin1");
    expect(id3v2Size(tag)).toBe(1010);
    const file = path.join(base, "tagged.mp3");
    await put(file, Buffer.concat([tag, mp3, trailer]));
    const info = await readMp3Duration(file);
    expect(info).toMatchObject({ method: "bitrate", firstFrame: 1010 });
    expect(info!.durationSeconds).toBeCloseTo(silentMp3(10).durationSeconds, 6);
  });

  it("not an MP3: null; reconcile falls back to the CDG and flags a mismatch over 10 s", async () => {
    const file = path.join(base, "noise.mp3");
    await put(file, Buffer.alloc(50_000, 0x41));
    expect(await readMp3Duration(file)).toBeNull();
    expect(reconcileDuration(null, 7200 * 30)).toEqual({
      seconds: 30,
      source: "cdg",
      cdgSeconds: 30,
      mismatch: false,
    });
    const info = mp3Duration(silentMp3(100).bytes, {
      headOffset: 0,
      fileSize: silentMp3(100).bytes.length,
    });
    expect(reconcileDuration(info, 7200 * 95).mismatch).toBe(false);
    expect(reconcileDuration(info, 7200 * 80)).toMatchObject({ source: "mp3", mismatch: true });
    expect(reconcileDuration(null, null)).toMatchObject({ seconds: null, source: "none" });
  });
});

describe("parse file names", () => {
  const known = new Set(["toto", "abba"]);
  it.each([
    ["Queen - Bohemian Rhapsody.cdg", "Queen", "Bohemian Rhapsody", []],
    ["SC8245-03 - Queen - Bohemian Rhapsody.cdg", "Queen", "Bohemian Rhapsody", []],
    ["SF001-01 Wham! - Last Christmas.zip", "Wham!", "Last Christmas", []],
    ["[PHM0603-09] Toto - Africa.cdg", "Toto", "Africa", []],
    ["(MRH10-05) ABBA - Waterloo.cdg", "ABBA", "Waterloo", []],
    ["MRH10-05 - ABBA - Waterloo.cdg", "ABBA", "Waterloo", []],
    ["Toto_-_Africa.cdg", "Toto", "Africa", []],
    ["Toto__-__Africa.cdg", "Toto", "Africa", []],
    ["Toto/01 - Africa.cdg", "Toto", "Africa", []],
    ["Toto/01. Africa.cdg", "Toto", "Africa", []],
    ["Toto/Africa.cdg", "Toto", "Africa", []],
    ["SC8245/Africa.cdg", null, "Africa", []],
    ["Bohemian Rhapsody.cdg", null, "Bohemian Rhapsody", []],
    ["UB40 - Red Red Wine.cdg", "UB40", "Red Red Wine", []],
    ["B52s - Love Shack.cdg", "B52s", "Love Shack", []],
    ["Blink-182 - All The Small Things.cdg", "Blink-182", "All The Small Things", []],
    ["U2 - One.cdg", "U2", "One", []],
    ["Africa - Toto.cdg", "Toto", "Africa", []], // auto: Toto is a known artist
    [
      "Elton John & Kiki Dee - Don't Go Breaking My Heart (Duet).cdg",
      "Elton John & Kiki Dee",
      "Don't Go Breaking My Heart",
      ["Duet"],
    ],
    ["Queen - Bohemian Rhapsody [Karaoke].cdg", "Queen", "Bohemian Rhapsody", []],
    ["1999 - Prince.cdg", "1999", "Prince", []],
  ])("%s", (rel, artist, song, tags) => {
    const p = parseFileName({ relPath: rel, order: "auto", knownArtists: known });
    expect({ artist: p.artist, song: p.song, tags: p.versionTags }).toEqual({ artist, song, tags });
    expect(p.rawTitle).toBe(
      rel
        .split("/")
        .pop()!
        .replace(/\.[^.]+$/, ""),
    );
  });

  it("ENCORE_LIBRARY_ORDER: song-first and artist-first override auto", () => {
    expect(parseFileName({ relPath: "Africa - Toto.cdg", order: "song-first" })).toMatchObject({
      artist: "Toto",
      song: "Africa",
    });
    expect(
      parseFileName({ relPath: "Africa - Toto.cdg", order: "artist-first", knownArtists: known }),
    ).toMatchObject({
      artist: "Africa",
      song: "Toto",
    });
    expect(parseFileName({ relPath: "Africa - Toto.cdg", order: "auto" })).toMatchObject({
      artist: "Africa",
      song: "Toto",
    });
    expect([
      parseOrder("song-first"),
      parseOrder("ARTIST-FIRST"),
      parseOrder(""),
      parseOrder("x"),
    ]).toEqual(["song-first", "artist-first", "auto", "auto"]);
  });

  it("cleanFileName only drops leading ids", () => {
    expect(cleanFileName("SC8245-03 - 01 - Queen - Bohemian Rhapsody")).toBe(
      "Queen - Bohemian Rhapsody",
    );
    expect(cleanFileName("ZZ Top - La Grange")).toBe("ZZ Top - La Grange");
  });

  it("parseTitle without `order` (YouTube titles) is unchanged", () => {
    expect(parseTitle("Africa - Toto", {})).toMatchObject({ artist: null, song: "Africa - Toto" });
    expect(parseTitle("Africa - Toto", { order: "song-first" })).toMatchObject({
      artist: "Toto",
      song: "Africa",
    });
  });
});

describe("walk and pair", () => {
  let root: string;
  const NOW = new Date("2026-11-29T12:00:00Z").getTime();
  beforeAll(async () => {
    root = path.join(base, "walk");
    await put(path.join(root, "A", "Song.MP3"), "x");
    await put(path.join(root, "A", "song.cdg"), "x");
    await put(path.join(root, "A", "Lonely.cdg"), "x");
    await put(path.join(root, "A", "Plain.mp3"), "x");
    await put(path.join(root, "A", "Twin.mp3"), "x");
    await put(path.join(root, "A", "TWIN.MP3"), "x");
    await put(path.join(root, "A", "Twin.cdg"), "x");
    await put(path.join(root, "A", "Disc.ZIP"), "x");
    await put(path.join(root, "A", "notes.txt"), "x");
    await put(path.join(root, "A", ".hidden.cdg"), "x");
    await put(path.join(root, "A", "half.cdg.partial"), "x");
    await put(path.join(root, "A", "copy.tmp"), "x");
    await put(path.join(root, "A", "B", "Deep.mp3"), "x");
    await put(path.join(root, "A", "B", "Deep.cdg"), "x");
    await put(path.join(root, "C", "Fresh.cdg"), "x", new Date(NOW - 10_000)); // being copied
    await put(path.join(root, ".git", "x.cdg"), "x");
    await mkdir(path.join(root, "Locked"), { recursive: true });
    await put(path.join(root, "Locked", "x.cdg"), "x");
    await chmod(path.join(root, "Locked"), 0o000);
    await symlink(path.join(root, "A", "song.cdg"), path.join(root, "C", "Link.cdg"));
    await symlink(path.join(root, "A"), path.join(root, "LinkDir"));
    await utimes(path.join(root, "C"), new Date(), new Date());
  });

  const walk = async (after: string | null = null) => {
    const errors: string[] = [];
    const dirs: WalkDir[] = [];
    for await (const d of walkLibrary({
      root,
      after,
      now: () => NOW,
      onError: (rel) => errors.push(rel),
    }))
      dirs.push(d);
    return { dirs, errors };
  };

  it("walks in a fixed order, without symlinks, dotfiles, partial or other files", async () => {
    const { dirs, errors } = await walk();
    expect(dirs.map((d) => d.rel)).toEqual(["", "A", "A/B", "C"]);
    expect(errors).toEqual(["Locked"]);
    const a = dirs.find((d) => d.rel === "A")!;
    expect(a.files.map((f) => f.name)).toEqual([
      "Disc.ZIP",
      "Lonely.cdg",
      "Plain.mp3",
      "Song.MP3",
      "TWIN.MP3",
      "Twin.cdg",
      "Twin.mp3",
      "song.cdg",
    ]);
    expect(a.files.find((f) => f.name === "Disc.ZIP")?.ext).toBe(".zip");
    expect(a.skipped).toEqual({ symlinks: 0, ignored: 4 });
    const c = dirs.find((d) => d.rel === "C")!;
    expect(c.files.map((f) => [f.name, f.settling])).toEqual([["Fresh.cdg", true]]);
    expect(c.skipped.symlinks).toBe(1);
    expect(dirs.find((d) => d.rel === "")!.skipped).toMatchObject({ symlinks: 1, ignored: 1 });
  });

  it("resumes after a cursor", async () => {
    expect((await walk("A")).dirs.map((d) => d.rel)).toEqual(["A/B", "C"]);
    expect((await walk("A/B")).dirs.map((d) => d.rel)).toEqual(["C"]);
    expect((await walk("C")).dirs.map((d) => d.rel)).toEqual([]);
    expect(compareDirs("A/B", "A")).toBeGreaterThan(0);
    expect(compareDirs("A/B", "AB")).toBeLessThan(0);
  });

  it("pairs by base name without case; reports orphans and ambiguous groups", async () => {
    const a = (await walk()).dirs.find((d) => d.rel === "A")!;
    const { candidates, problems } = pairDirectory(a.files);
    expect(candidates.map((c) => [c.container, c.path])).toEqual([
      ["zip", "A/Disc.ZIP"],
      ["pair", "A/song.cdg"],
    ]);
    expect(problems.map((p) => p.kind).sort()).toEqual(["ambiguous", "orphan_cdg", "orphan_mp3"]);
    expect(problems.find((p) => p.kind === "ambiguous")?.path).toContain("TWIN.MP3");
  });
});

describe("zips", () => {
  const cdg = cdgBytes(4, 3);
  const mp3 = mp3Bytes(4);
  const sha = createHash("sha256").update(cdg).digest("hex");
  const zipAt = async (name: string, entries: Parameters<typeof makeZip>[0]) => {
    const file = path.join(base, "zips", name);
    await put(file, makeZip(entries));
    return file;
  };

  it.each(["store", "deflate"] as const)(
    "%s: hashes the CDG and extracts under our own names",
    async (method) => {
      const file = await zipAt(`${method}.zip`, [
        { name: "Disc 1/Queen - Song.MP3", data: mp3, method },
        { name: "Disc 1/Queen - Song.CDG", data: cdg, method },
        { name: "cover.jpg", data: Buffer.alloc(100), method },
      ]);
      const cache = path.join(base, `cache-${method}`);
      const r = await readKaraokeZip(file, { cacheRoot: cache });
      expect(r).toMatchObject({
        cdgSha256: sha,
        cdgBytes: cdg.length,
        audioBytes: mp3.length,
        videoId: libraryIdFromSha256(sha),
      });
      expect(r.mp3?.durationSeconds).toBeCloseTo(silentMp3(4).durationSeconds, 5);
      const dir = r.cacheKey;
      expect(dir).toMatch(CACHE_KEY);
      expect(dir.startsWith(r.videoId.slice(5))).toBe(true);
      expect([r.audioPath, r.cdgPath]).toEqual([`${dir}/audio.mp3`, `${dir}/lyrics.cdg`]);
      expect((await readFile(path.join(cache, dir, "lyrics.cdg"))).equals(Buffer.from(cdg))).toBe(
        true,
      );
      expect((await readFile(path.join(cache, dir, "audio.mp3"))).equals(Buffer.from(mp3))).toBe(
        true,
      );
      // Without a cache root (dry run): the same answer, nothing written.
      const dry = await readKaraokeZip(file);
      expect(dry).toMatchObject({ videoId: r.videoId, audioPath: null, cdgPath: null });
    },
  );

  it.each([
    [
      "zip-slip names",
      [
        { name: "../../evil.cdg", data: cdg },
        { name: "a.mp3", data: mp3 },
      ],
      /invalid relative path/,
    ],
    [
      "absolute names",
      [
        { name: "/etc/evil.cdg", data: cdg },
        { name: "a.mp3", data: mp3 },
      ],
      /absolute path/,
    ],
    ["no lyrics", [{ name: "a.mp3", data: mp3 }], /exactly one .mp3 and one .cdg/],
    [
      "two songs",
      [
        { name: "a.mp3", data: mp3 },
        { name: "b.mp3", data: mp3 },
        { name: "a.cdg", data: cdg },
      ],
      /exactly one/,
    ],
    [
      "encrypted",
      [
        { name: "a.mp3", data: mp3, encrypted: true, method: "deflate" as const },
        { name: "a.cdg", data: cdg },
      ],
      /encrypted/,
    ],
    [
      "an MP3 declared over 60 MiB",
      [
        {
          name: "a.mp3",
          data: mp3,
          declaredSize: ZIP_LIMITS.mp3Bytes + 1,
          method: "deflate" as const,
        },
        { name: "a.cdg", data: cdg },
      ],
      /over/,
    ],
    [
      "a CDG declared over 20 MiB",
      [
        { name: "a.mp3", data: mp3 },
        {
          name: "a.cdg",
          data: cdg,
          declaredSize: ZIP_LIMITS.cdgBytes + 1,
          method: "deflate" as const,
        },
      ],
      /over/,
    ],
    [
      "a CDG bigger than declared",
      [
        { name: "a.mp3", data: mp3 },
        { name: "a.cdg", data: cdg, declaredSize: 100, method: "deflate" as const },
      ],
      /too many bytes|over/,
    ],
    [
      "51 entries",
      [
        { name: "a.mp3", data: mp3 },
        { name: "a.cdg", data: cdg },
        ...Array.from({ length: 49 }, (_, i) => ({ name: `x${i}.txt`, data: Buffer.from("x") })),
      ],
      /51 entries/,
    ],
  ])("refuses %s, writing nothing", async (label, entries, message) => {
    const file = await zipAt(
      `${label.replace(/\W+/g, "-")}.zip`,
      entries as Parameters<typeof makeZip>[0],
    );
    const cache = path.join(base, `cache-bad-${label.replace(/\W+/g, "-")}`);
    await expect(readKaraokeZip(file, { cacheRoot: cache })).rejects.toThrow(message);
    const left = await import("node:fs/promises").then((fs) => fs.readdir(cache).catch(() => []));
    expect(left).toEqual([]);
  });

  it("a file that isn't a zip", async () => {
    const file = path.join(base, "zips", "fake.zip");
    await put(file, "not a zip at all");
    await expect(readKaraokeZip(file)).rejects.toThrow();
    await expect(readKaraokeZip(file)).rejects.not.toBeInstanceOf(ZipRefused);
  });
});
