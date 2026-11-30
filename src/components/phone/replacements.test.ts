import { describe, expect, it } from "vitest";
import type { Song } from "@/lib/room/types";
import { pickReplacements, replacementQuery, sameSong } from "./replacements";

let n = 0;
function song(title: string, artist: string | null, over: Partial<Song> = {}): Song {
  n++;
  return {
    videoId: `vid${String(n).padStart(8, "0")}`,
    song: title,
    artist,
    versionTags: [],
    rawTitle: `${artist ?? ""} - ${title} (Karaoke Version)`,
    channelId: null,
    channelTitle: "Some Karaoke",
    durationSeconds: 240,
    language: "en",
    thumbnailUrl: null,
    source: "sync",
    starredChannel: false,
    ...over,
  } as Song;
}

describe("replacementQuery", () => {
  it("is artist then song", () => {
    expect(replacementQuery(song("Hello", "Adele"))).toBe("Adele Hello");
    expect(replacementQuery(song("Hello", null))).toBe("Hello");
  });
});

describe("sameSong", () => {
  const hello = song("Hello", "Adele");
  it("matches the same song and artist, ignoring case, order and karaoke noise", () => {
    expect(sameSong(hello, song("hello", "ADELE"))).toBe(true);
    expect(sameSong(hello, song("Hello (Karaoke Version)", "Adele"))).toBe(true);
  });
  it("never matches the same title by a different artist", () => {
    expect(sameSong(hello, song("Hello", "Lionel Richie"))).toBe(false);
    expect(sameSong(song("Hallelujah", "Leonard Cohen"), song("Hallelujah", "Jeff Buckley"))).toBe(
      false,
    );
  });
  it("matches an unparsed upload that carries the artist in its title", () => {
    expect(sameSong(hello, song("Adele - Hello", null))).toBe(true);
    expect(sameSong(hello, song("Lionel Richie - Hello", null))).toBe(false);
  });
  it("doesn't match a different song by the same artist", () => {
    expect(sameSong(hello, song("Someone Like You", "Adele"))).toBe(false);
  });
});

describe("pickReplacements", () => {
  it("offers other versions of the same song, plain ones before Lower Key and Duet", () => {
    const original = song("Last Christmas", "Wham!", { channelTitle: "WhamVEVO" });
    const lower = song("Last Christmas", "Wham!", { versionTags: ["Lower Key"] });
    const duet = song("Last Christmas", "Wham!", { versionTags: ["Duet"] });
    const plain = song("Last Christmas", "Wham!", { channelTitle: "Easy Karaoke" });
    const cover = song("Last Christmas", "Taylor Swift");
    const other = song("Careless Whisper", "Wham!");
    const picks = pickReplacements(original, [original, lower, cover, duet, other, plain]);
    expect(picks.map((s) => s.videoId)).toEqual([plain.videoId, lower.videoId, duet.videoId]);
  });

  it("prefers starred channels, then keeps the search order", () => {
    const original = song("Shallow", "Lady Gaga & Bradley Cooper");
    const a = song("Shallow", "Lady Gaga & Bradley Cooper", { channelTitle: "A" });
    const b = song("Shallow", "Lady Gaga & Bradley Cooper", {
      channelTitle: "B",
      starredChannel: true,
    });
    const c = song("Shallow", "Lady Gaga & Bradley Cooper", { channelTitle: "C" });
    expect(pickReplacements(original, [a, b, c]).map((s) => s.channelTitle)).toEqual([
      "B",
      "A",
      "C",
    ]);
  });

  it("drops the bad video, excluded (reported or failed) ones and duplicates; at most three", () => {
    const original = song("Jingle Bells", "Traditional");
    const versions = Array.from({ length: 6 }, () => song("Jingle Bells", "Traditional"));
    const picks = pickReplacements(
      original,
      [original, versions[0], versions[0], ...versions.slice(1)],
      new Set([versions[1].videoId]),
    );
    expect(picks.map((s) => s.videoId)).toEqual([
      versions[0].videoId,
      versions[2].videoId,
      versions[3].videoId,
    ]);
  });

  it("a Lower Key original prefers another Lower Key version", () => {
    const original = song("Someone Like You", "Adele", { versionTags: ["Lower Key"] });
    const plain = song("Someone Like You", "Adele");
    const lower = song("Someone Like You", "Adele", { versionTags: ["Lower Key"] });
    expect(pickReplacements(original, [plain, lower]).map((s) => s.videoId)).toEqual([
      lower.videoId,
      plain.videoId,
    ]);
  });

  it("finds nothing when there's no other version", () => {
    const original = song("Feliz Navidad", "José Feliciano");
    expect(pickReplacements(original, [original, song("Navidad", "Someone")])).toEqual([]);
  });

  it("both directions: a failed file is offered YouTube first; a failed video always gets the file", () => {
    const file = (over: Partial<Song> = {}) =>
      song("Hello", "Adele", {
        videoId: `file:${"a".repeat(16)}`,
        source: "library",
        starredChannel: true,
        ...over,
      });
    const yt = [1, 2, 3, 4].map(() => song("Hello", "Adele"));
    // The file failed: YouTube versions, best first.
    const original = file();
    expect(pickReplacements(original, [original, ...yt]).map((x) => x.videoId)).toEqual(
      yt.slice(0, 3).map((x) => x.videoId),
    );
    // A YouTube video failed: other uploads first, but the file is always offered.
    const f = file();
    const offered = pickReplacements(yt[0], [f, ...yt]);
    expect(offered).toHaveLength(3);
    expect(offered.map((x) => x.videoId)).toEqual([yt[1].videoId, yt[2].videoId, f.videoId]);
    // With room to spare it sits after YouTube, as in the song rows.
    expect(pickReplacements(yt[0], [f, yt[1]]).map((x) => x.videoId)).toEqual([
      yt[1].videoId,
      f.videoId,
    ]);
    // An excluded file isn't forced in.
    expect(
      pickReplacements(yt[0], [f, ...yt], new Set([f.videoId])).map((x) => x.videoId),
    ).not.toContain(f.videoId);
  });
});
