// @vitest-environment node
import { describe, expect, it } from "vitest";
import { reparseCatalogue } from "./reparse";
import type { VideoRow } from "./sync";
import { MemoryStore } from "./testing";

const SONAR = "UCAIl_wGwpNAe0YIgZvf66jg";

function row(videoId: string, rawTitle: string, over: Partial<VideoRow> = {}): VideoRow {
  return {
    videoId,
    channelId: SONAR,
    rawTitle,
    artist: null,
    song: rawTitle,
    versionTags: [],
    durationSeconds: 200,
    language: "th",
    embeddable: true,
    thumbnailUrl: null,
    source: "sync",
    publishedAt: null,
    lastChecked: null,
    ...over,
  };
}

async function setup() {
  const store = new MemoryStore();
  await store.upsertChannel({ channelId: SONAR, title: "Sonar Karaoke Thailand", language: "th" });
  await store.upsertVideos(
    [
      // Parsed by an older parser: label stuck to the artist.
      row("aaaaaaaaaa1", "ซอมทาง คาราโอเกะ 🎤 เบิ้ล ปทุมราช Rsiam", {
        artist: "เบิ้ล ปทุมราช Rsiam",
        song: "ซอมทาง",
      }),
      // Already right.
      row("aaaaaaaaaa2", "คนกระจอก คาราโอเกะ 🎤 บุ๊ค ศุภกาญจน์", {
        artist: "บุ๊ค ศุภกาญจน์",
        song: "คนกระจอก",
      }),
      // A curator's hand edit: must not change even though the parser disagrees.
      row("aaaaaaaaaa3", "เยฮี้เย คาราโอเกะ 🎤 อ๊อฟ ดอกฟ้า Rsiam", {
        artist: "Off Dokfa",
        song: "Ye Hee Ye",
      }),
      // A non-karaoke link row, no language yet.
      row("aaaaaaaaaa4", "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)", {
        channelId: null,
        song: "Rick Astley - Never Gonna Give You Up (Official Video) (4K Remaster)",
        language: null,
        source: "link",
      }),
      // A KaraFun Spanish song the sync tagged "other" from its audio language: kept.
      row("aaaaaaaaaa5", "Amargura - Karol G | Versión Karaoke | KaraFun", {
        channelId: "UCbqcG1rdt9LMwOJN4PyGTKg",
        artist: "Karol G",
        song: "Amargura",
        language: "other",
      }),
    ],
    "replace",
  );
  store.locked.add("aaaaaaaaaa3");
  return store;
}

describe("reparseCatalogue", () => {
  it("rewrites only rows whose parse changed, never locked ones, and spends no quota", async () => {
    const store = await setup();
    const r = await reparseCatalogue(store, { batchSize: 2 });
    expect(r).toMatchObject({ scanned: 4, changed: 2 });
    expect(store.videos.get("aaaaaaaaaa1")).toMatchObject({ artist: "เบิ้ล ปทุมราช", song: "ซอมทาง" });
    expect(store.videos.get("aaaaaaaaaa3")).toMatchObject({
      artist: "Off Dokfa",
      song: "Ye Hee Ye",
    });
    expect(store.videos.get("aaaaaaaaaa4")).toMatchObject({
      song: "Rick Astley - Never Gonna Give You Up",
      language: "en",
    });
    expect(store.videos.get("aaaaaaaaaa5")).toMatchObject({ language: "other" });
    expect(r.samples.map((s) => s.videoId)).toEqual(["aaaaaaaaaa1", "aaaaaaaaaa4"]);
    expect(store.usage.size).toBe(0);
  });

  it("a dry run reports the same changes and writes nothing", async () => {
    const store = await setup();
    const before = JSON.stringify([...store.videos.values()]);
    const r = await reparseCatalogue(store, { dryRun: true });
    expect(r.changed).toBe(2);
    expect(store.updateParsedCalls).toBe(0);
    expect(JSON.stringify([...store.videos.values()])).toBe(before);
  });

  it("is idempotent: a second pass changes nothing", async () => {
    const store = await setup();
    await reparseCatalogue(store);
    expect((await reparseCatalogue(store)).changed).toBe(0);
  });
});

describe("library songs", () => {
  it("are never re-parsed: their names come from file names, not YouTube titles", async () => {
    const store = new MemoryStore();
    await store.upsertVideos(
      [
        row("file:abcdefghijklmnop", "SC8245-03 - Queen - Bohemian Rhapsody", {
          channelId: "encore-library",
          source: "library",
          artist: "Queen",
          song: "Bohemian Rhapsody",
          language: "en",
        }),
      ],
      "replace",
    );
    const r = await reparseCatalogue(store);
    expect(r).toMatchObject({ scanned: 0, changed: 0 });
    expect(store.videos.get("file:abcdefghijklmnop")).toMatchObject({
      artist: "Queen",
      song: "Bohemian Rhapsody",
    });
    // Even a store that hands them over: skipped.
    const leaky = {
      listChannels: async () => [],
      listForReparse: async (after: string | null) =>
        after
          ? []
          : [
              {
                videoId: "file:abcdefghijklmnop",
                channelId: "encore-library",
                rawTitle: "x - y",
                artist: "Queen",
                song: "Bohemian Rhapsody",
                versionTags: [],
                language: "en" as const,
              },
            ],
      updateParsed: async () => {
        throw new Error("must not write");
      },
    };
    expect((await reparseCatalogue(leaky)).changed).toBe(0);
  });
});
