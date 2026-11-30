import { describe, expect, it } from "vitest";
import { groupKey, groupSongs, isSearchable } from "./song-groups";
import type { Song } from "./types";

const s = (videoId: string, song: string, artist: string | null, starred = false): Song => ({
  videoId,
  song,
  artist,
  versionTags: [],
  rawTitle: song,
  channelId: null,
  channelTitle: `ch-${videoId}`,
  durationSeconds: 240,
  language: /[฀-๿]/.test(song) ? "th" : "en",
  thumbnailUrl: null,
  source: "sync",
  starredChannel: starred,
});

// Shapes seen in the recorded YouTube data (parsed by parseTitle).
describe("groupKey", () => {
  it("joins parsed and unparsed titles of one song", () => {
    const k = groupKey(s("a", "Hello", "Adele"));
    expect(groupKey(s("b", "Adele - Hello", null))).toBe(k);
    expect(groupKey(s("c", "HELLO - ADELE", null))).toBe(k);
    expect(groupKey(s("d", "Adele Hello", null))).toBe(k);
    expect(groupKey(s("f", "Hello by Adele", null))).toBe(k);
    expect(groupKey(s("e", "Hello - Adele (Karaoke Version) with Lyrics On Screen", null))).toBe(k);
  });

  it("drops track numbers but keeps different artists apart", () => {
    expect(groupKey(s("a", "No.13 ใจสั่งมา", "LOSO"))).toBe(groupKey(s("b", "ใจสั่งมา", "LOSO")));
    expect(groupKey(s("c", "ใจสั่งมา", "เสก โลโซ"))).not.toBe(groupKey(s("b", "ใจสั่งมา", "LOSO")));
    expect(groupKey(s("d", "Hello", "Lionel Richie"))).not.toBe(groupKey(s("a", "Hello", "Adele")));
  });
});

describe("groupSongs", () => {
  it("one row per song, starred channel first, groups in search order", () => {
    const groups = groupSongs([
      s("1", "Adele - Hello", null),
      s("2", "Someone Like You", "Adele"),
      s("3", "Hello", "Adele", true),
      s("4", "HELLO - ADELE", null),
    ]);
    expect(groups.map((g) => g.versions.length)).toEqual([3, 1]);
    expect(groups[0].best.videoId).toBe("3");
    expect(groups[0].versions.map((v) => v.videoId)).toEqual(["3", "1", "4"]);
    expect(groups[0].artist).toBe("Adele");
  });

  it("YouTube first, files second: a file is never the default next to a playable YouTube version", () => {
    const file = {
      ...s("file:aaaaaaaaaaaaaaaa", "Hello", "Adele", true),
      source: "library" as const,
    };
    // The file is starred and ranked first; an unstarred YouTube upload still leads.
    const [g] = groupSongs([file, s("1", "Adele - Hello", null), s("2", "Hello", "Adele", true)]);
    expect(g.best.videoId).toBe("2");
    expect(g.versions.map((v) => v.videoId)).toEqual(["2", "1", "file:aaaaaaaaaaaaaaaa"]);
    // Recognised by its id alone, too.
    const [h] = groupSongs([
      s("file:bbbbbbbbbbbbbbbb", "Hello", "Adele", true),
      s("3", "Hello", "Adele"),
    ]);
    expect(h.best.videoId).toBe("3");
  });

  it("a YouTube version that can't play here doesn't outrank the file", () => {
    const file = { ...s("file:aaaaaaaaaaaaaaaa", "Hello", "Adele"), source: "library" as const };
    const groups = groupSongs(
      [s("1", "Hello", "Adele", true), file, s("2", "Hello", "Adele")],
      new Set(["1", "2"]),
    );
    expect(groups[0].versions.map((v) => v.videoId)).toEqual(["file:aaaaaaaaaaaaaaaa", "1", "2"]);
    // With one playable upload left, it leads again.
    const again = groupSongs(
      [s("1", "Hello", "Adele", true), file, s("2", "Hello", "Adele")],
      new Set(["1"]),
    );
    expect(again[0].best.videoId).toBe("2");
  });

  it("library-only groups keep the old order: starred, then search order", () => {
    const lib = (id: string, starred: boolean) => ({
      ...s(`file:${id.repeat(16)}`, "Hello", "Adele", starred),
      source: "library" as const,
    });
    const [g] = groupSongs([lib("a", false), lib("b", true), lib("c", false)]);
    expect(g.versions.map((v) => v.videoId[5])).toEqual(["b", "a", "c"]);
  });

  it("borrows an artist from another version when the best has none", () => {
    const [g] = groupSongs([s("1", "Adele - Hello", null), s("2", "Hello", "Adele")]);
    expect(g.best.videoId).toBe("1");
    expect(g.artist).toBe("Adele");
  });
});

describe("isSearchable", () => {
  it.each([
    ["he", false],
    ["hel", true],
    ["ab1", true],
    ["  a b ", false],
    ["ใจ", true],
    ["ใ", false],
    ["ก a", false],
  ])("%s -> %s", (q, ok) => {
    expect(isSearchable(q)).toBe(ok);
  });
});
