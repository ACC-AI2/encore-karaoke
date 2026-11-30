// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createYouTubeClient } from "./api";
import { starChannel } from "./channels";
import { pacificDay, QuotaGuard } from "./sync";
import { FakeYouTube, makeChannel, MemoryStore } from "./testing";

const NOW = new Date("2026-11-28T10:00:00Z");

function setup() {
  const store = new MemoryStore(() => NOW);
  const yt = new FakeYouTube();
  const guard = new QuotaGuard({ store, now: () => NOW });
  const api = createYouTubeClient({
    apiKey: "AIzaTEST",
    fetch: yt.fetch,
    beforeAttempt: guard.beforeAttempt,
    sleep: async () => {},
  });
  return { store, yt, api };
}

describe("starChannel (worker CLI only)", () => {
  it("stars the channel and queues its sync as pending, for 1 unit", async () => {
    const { store, yt, api } = setup();
    const c = makeChannel("Star", 3, { title: "Star Karaoke" });
    yt.addChannel(c);
    const r = await starChannel(store, api, "https://www.youtube.com/@star/videos", {
      language: "th",
    });
    expect(r).toEqual({
      channelId: c.id,
      title: "Star Karaoke",
      handle: "@star",
      thumbnailUrl: expect.any(String),
      starred: true,
      sync: { status: "pending", videosSeen: 0 },
    });
    expect(store.channels.get(c.id)).toMatchObject({ starred: true, language: "th" });
    expect(store.syncStates.get(c.id)).toMatchObject({
      status: "pending",
      uploadsPlaylistId: `UU${c.id.slice(2)}`,
    });
    expect(store.usageOn(pacificDay(NOW), "units")).toBe(1);
  });

  it("can add a channel to sync without starring it (like Sonar in the seed)", async () => {
    const { store, yt, api } = setup();
    const c = makeChannel("Plain", 1);
    yt.addChannel(c);
    await starChannel(store, api, c.id, { starred: false });
    expect(store.channels.get(c.id)?.starred).toBe(false);
    expect(store.syncStates.get(c.id)?.status).toBe("pending");
  });

  it("adding again leaves a running sync alone and retries a failed one from its page", async () => {
    const { store, yt, api } = setup();
    const c = makeChannel("Again", 3);
    yt.addChannel(c);
    await starChannel(store, api, c.id);
    await store.updateSyncState(c.id, { status: "syncing", nextPageToken: "p50" });
    expect((await starChannel(store, api, c.id)).sync.status).toBe("syncing");
    await store.updateSyncState(c.id, { status: "error", lastError: "boom" });
    expect((await starChannel(store, api, c.id)).sync.status).toBe("pending");
    expect(store.syncStates.get(c.id)).toMatchObject({
      status: "pending",
      nextPageToken: "p50",
      lastError: null,
    });
  });

  it("an unknown channel throws ChannelNotFound", async () => {
    const { store, api } = setup();
    await expect(starChannel(store, api, "@nobodyatall")).rejects.toThrow(/not found/);
    await expect(starChannel(store, api, "https://example.com")).rejects.toThrow(/not found/);
  });
});
