import { describe, expect, it } from "vitest";
import { createYouTubeClient } from "../youtube/api";
import { QuotaGuard, QuotaStop, type VideoRow } from "../youtube/sync";
import { FakeYouTube, MemoryStore, makeChannel, vid } from "../youtube/testing";
import {
  checkImport,
  ImportRefused,
  parseImportText,
  playlistIdFrom,
  previewImport,
  saveImport,
  type ChannelContext,
  type ExistingVideo,
  type ImportStore,
} from "./import";

/** In-memory ImportStore; units are counted through the same guard as production. */
class MemoryImportStore implements ImportStore {
  existing = new Map<string, ExistingVideo>();
  channels = new Map<string, ChannelContext>();
  inserted: (VideoRow & { locked: boolean })[] = [];
  insertedChannels: { channelId: string; title: string | null }[] = [];
  constructor(readonly usage: MemoryStore) {}
  async getExisting(ids: string[]) {
    return new Map(ids.filter((i) => this.existing.has(i)).map((i) => [i, this.existing.get(i)!]));
  }
  async getChannels(ids: string[]) {
    return new Map(ids.filter((i) => this.channels.has(i)).map((i) => [i, this.channels.get(i)!]));
  }
  unitsToday() {
    return this.usage.recordUsage("units", 0);
  }
  async insertVideos(rows: (VideoRow & { locked: boolean })[]) {
    const fresh = rows.filter((r) => !this.existing.has(r.videoId));
    this.inserted.push(...fresh);
    return fresh.map((r) => r.videoId);
  }
  async insertChannelsIfAbsent(c: { channelId: string; title: string | null }[]) {
    this.insertedChannels.push(...c.filter((x) => !this.channels.has(x.channelId)));
  }
}

function setup(budget = 9000) {
  const yt = new FakeYouTube();
  const channel = makeChannel("Zoom", 120, {
    title: "Zoom Karaoke",
    videoFor: (i) =>
      i === 1
        ? { embeddable: false }
        : i === 2
          ? { missing: true }
          : i === 3
            ? { live: "upcoming" }
            : {},
  });
  yt.addChannel(channel);
  const usage = new MemoryStore();
  const guard = new QuotaGuard({ store: usage, budgets: { units: budget } });
  const api = createYouTubeClient({
    apiKey: "k",
    fetch: yt.fetch,
    beforeAttempt: guard.beforeAttempt,
    sleep: async () => {},
  });
  const store = new MemoryImportStore(usage);
  return { yt, channel, usage, api, store };
}

describe("parsing pasted text", () => {
  it("takes links, bare ids and playlist links, keeps order and drops repeats", () => {
    const a = vid("Zoo", 0);
    const p = parseImportText(
      `https://www.youtube.com/watch?v=${a}\nyoutu.be/${a}\n${vid("Zoo", 5)}, https://www.youtube.com/playlist?list=PLabcdefghij12345\nnot a link`,
    );
    expect(p).toEqual({
      videoIds: [a, vid("Zoo", 5)],
      playlistIds: ["PLabcdefghij12345"],
      invalid: ["not", "a", "link"],
    });
  });

  it("treats a watch link inside a playlist as that video", () => {
    expect(
      playlistIdFrom("https://www.youtube.com/watch?v=abcdefghijk&list=PLabcdefghij12345"),
    ).toBeNull();
    expect(
      parseImportText("https://www.youtube.com/watch?v=abcdefghijk&list=PLabcdefghij12345")
        .videoIds,
    ).toEqual(["abcdefghijk"]);
    expect(playlistIdFrom("https://music.youtube.com/playlist?list=PLabcdefghij12345")).toBe(
      "PLabcdefghij12345",
    );
    expect(playlistIdFrom("https://evil.example/playlist?list=PLabcdefghij12345")).toBeNull();
  });
});

describe("checkImport (free)", () => {
  it("prices the lookup before anything is spent", async () => {
    const { store, yt } = setup();
    store.existing.set(vid("Zoo", 0), {} as ExistingVideo);
    const ids = Array.from({ length: 60 }, (_, i) => vid("Zoo", i)).join("\n");
    const c = await checkImport(
      store,
      `${ids}\nhttps://www.youtube.com/playlist?list=PLabcdefghij12345`,
      9000,
    );
    expect(c.alreadyInLibrary).toBe(1);
    expect(c.videoUnits).toBe(2); // 59 new: two videos.list calls
    expect(c.playlistUnitsMax).toBe(20);
    expect(yt.calls).toHaveLength(0);
  });
});

describe("previewImport", () => {
  it("looks up only new videos, reports each status, and counts every unit", async () => {
    const { store, api, usage, yt } = setup();
    store.existing.set(vid("Zoo", 4), {
      hidden: true,
      rawTitle: "x",
      artist: null,
      song: "x",
      versionTags: [],
      durationSeconds: 200,
      channelTitle: "Zoom Karaoke",
      thumbnailUrl: null,
    });
    const text = [0, 1, 2, 3, 4].map((i) => `https://youtu.be/${vid("Zoo", i)}`).join("\n");
    const { preview, pending } = await previewImport({ store, api, unitsBudget: 9000 }, text);
    expect(preview.rows.map((r) => [r.videoId, r.status])).toEqual([
      [vid("Zoo", 0), "new"],
      [vid("Zoo", 1), "not_embeddable"],
      [vid("Zoo", 2), "unavailable"],
      [vid("Zoo", 3), "live"],
      [vid("Zoo", 4), "exists_hidden"],
    ]);
    expect(preview.rows[0]).toMatchObject({
      artist: "Artist 0",
      song: "Song 0",
      channelTitle: "Zoom Karaoke",
    });
    expect(preview.unitsSpent).toBe(1);
    expect(await usage.recordUsage("units", 0)).toBe(1);
    expect(yt.calls.map((c) => c.method)).toEqual(["videos.list"]);
    expect(yt.calls[0].params.id.split(",")).not.toContain(vid("Zoo", 4));
    expect([...pending.rows.keys()]).toEqual([vid("Zoo", 0)]);
  });

  it("expands a playlist page by page", async () => {
    const { store, api, channel } = setup();
    const uploads = `UU${channel.id.slice(2)}`;
    const { preview } = await previewImport(
      { store, api, unitsBudget: 9000 },
      `https://www.youtube.com/playlist?list=${uploads}`,
    );
    expect(preview.rows).toHaveLength(120);
    expect(preview.unitsSpent).toBe(3 + 3); // 3 playlist pages, 3 videos.list batches
    expect(preview.rows.filter((r) => r.status === "new")).toHaveLength(117);
  });

  it("refuses before spending anything when the worst case would pass the budget", async () => {
    const { store, api, yt, usage } = setup(10);
    await usage.recordUsage("units", 5);
    await expect(
      previewImport(
        { store, api, unitsBudget: 10 },
        "https://www.youtube.com/playlist?list=PLabcdefghij12345",
      ),
    ).rejects.toBeInstanceOf(ImportRefused);
    expect(yt.calls).toHaveLength(0);
  });

  it("the quota guard still stops a lookup that the up-front check let through", async () => {
    const { store, api } = setup(0);
    await expect(
      previewImport({ store, api, unitsBudget: 9000 }, vid("Zoo", 0)),
    ).rejects.toBeInstanceOf(QuotaStop);
  });

  it("refuses an empty paste", async () => {
    const { store, api } = setup();
    await expect(previewImport({ store, api, unitsBudget: 9000 }, "nothing here")).rejects.toThrow(
      /Nothing to look up/,
    );
  });
});

describe("saveImport", () => {
  it("saves only rows the preview found addable, as manual, locking hand-edited ones", async () => {
    const { store, api } = setup();
    const text = [0, 1, 5].map((i) => vid("Zoo", i)).join(" ");
    const { pending } = await previewImport({ store, api, unitsBudget: 9000 }, text);
    const r = await saveImport(store, pending, [
      { videoId: vid("Zoo", 0), artist: "Artist 0", song: "Song 0" }, // unchanged
      { videoId: vid("Zoo", 5), artist: "  The Real Artist ", song: "Real Song" }, // edited
      { videoId: vid("Zoo", 1), artist: null, song: "sneaky" }, // not embeddable: refused
      { videoId: "zzzzzzzzzzz", artist: null, song: "made up" }, // never previewed
    ]);
    expect(r.added).toEqual([vid("Zoo", 0), vid("Zoo", 5)]);
    expect(r.skipped).toEqual([vid("Zoo", 1), "zzzzzzzzzzz"]);
    const [a, b] = store.inserted;
    expect(a).toMatchObject({ source: "manual", locked: false, embeddable: true, song: "Song 0" });
    expect(b).toMatchObject({
      source: "manual",
      locked: true,
      artist: "The Real Artist",
      song: "Real Song",
    });
    expect(store.insertedChannels).toEqual([{ channelId: a.channelId, title: "Zoom Karaoke" }]);
  });

  it("an empty song keeps the parsed one", async () => {
    const { store, api } = setup();
    const { pending } = await previewImport({ store, api, unitsBudget: 9000 }, vid("Zoo", 0));
    await saveImport(store, pending, [{ videoId: vid("Zoo", 0), artist: "Artist 0", song: "  " }]);
    expect(store.inserted[0]).toMatchObject({ song: "Song 0", locked: false });
  });
});
