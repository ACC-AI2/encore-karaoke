// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createYouTubeClient } from "./api";
import {
  fullSyncUnits,
  lastScheduledAt,
  nextPacificMidnight,
  pacificDay,
  parseChannelInput,
  QuotaGuard,
  QuotaStop,
  resolveChannel,
  SyncEngine,
} from "./sync";
import { chan, FakeYouTube, makeChannel, MemoryStore, quotaExceededBody, vid } from "./testing";

// ENCORE_TZ for the nightly refresh: Auckland, which has daylight saving (NZDT, UTC+13,
// in November; NZST, UTC+12, from 5 April 2026).
vi.stubEnv("ENCORE_TZ", "Pacific/Auckland");

const KEY = "AIzaTEST-not-a-real-key-000000000000";

class Clock {
  t: number;
  constructor(iso: string) {
    this.t = Date.parse(iso);
  }
  now = () => new Date(this.t);
  set(iso: string) {
    this.t = Date.parse(iso);
  }
  advance(ms: number) {
    this.t += ms;
  }
}

function setup(
  opts: {
    budget?: number;
    clock?: Clock;
    store?: MemoryStore;
    yt?: FakeYouTube;
    maxPagesPerRun?: number;
  } = {},
) {
  const clock = opts.clock ?? new Clock("2026-11-28T10:00:00Z");
  const store = opts.store ?? new MemoryStore(clock.now);
  const yt = opts.yt ?? new FakeYouTube();
  const guard = new QuotaGuard({
    store,
    now: clock.now,
    budgets: opts.budget !== undefined ? { units: opts.budget } : undefined,
  });
  const api = createYouTubeClient({
    apiKey: KEY,
    fetch: yt.fetch,
    beforeAttempt: guard.beforeAttempt,
    sleep: async () => {},
  });
  const engine = new SyncEngine({
    store,
    api,
    guard,
    now: clock.now,
    maxPagesPerRun: opts.maxPagesPerRun ?? 1000,
  });
  return { clock, store, yt, guard, api, engine };
}

/** Seed like the migration does: a channel row and a pending sync_state, no uploads id. */
async function seed(store: MemoryStore, channelId: string, uploadsKnown = false) {
  await store.upsertChannel({ channelId, title: "Seeded", starred: true });
  await store.ensureSyncState(channelId, uploadsKnown ? `UU${channelId.slice(2)}` : null);
}

const units = (store: MemoryStore, clock: Clock) => store.usageOn(pacificDay(clock.now()), "units");

describe("quota arithmetic", () => {
  it("a 5,000-video channel costs about 200 units", () => {
    expect(fullSyncUnits(5000, true)).toBe(200);
    expect(fullSyncUnits(5000, false)).toBe(201);
  });

  it("the five seeded channels cost about 1,220 units for the first full sync", () => {
    const seeded = { "Sing King": 6908, Stingray: 3471, KaraFun: 10537, GMM: 9301, Sonar: 81 };
    const total = Object.values(seeded).reduce((n, v) => n + fullSyncUnits(v, false), 0);
    expect(total).toBe(1223); // 609 pages x 2 + 5 channels.list
    expect(total).toBeLessThan(9000); // fits in one day's budget
  });

  it("a real full sync of 5,000 videos spends exactly what the arithmetic says", async () => {
    const { store, yt, engine, clock } = setup();
    const c = makeChannel("Big", 5000);
    yt.addChannel(c);
    await seed(store, c.id, true);
    const r = await engine.fullSync(c.id);
    expect(r).toMatchObject({ done: true, pages: 100, newVideos: 5000 });
    expect(yt.count("playlistItems.list")).toBe(100);
    expect(yt.count("videos.list")).toBe(100);
    expect(yt.count("channels.list")).toBe(0);
    expect(units(store, clock)).toBe(200);
    expect(store.videos.size).toBe(5000);
    expect(await store.getSyncState(c.id)).toMatchObject({
      status: "synced",
      nextPageToken: null,
      videosSeen: 5000,
    });
  }, 60_000);
});

describe("fullSync", () => {
  it("looks up the uploads playlist when it isn't stored (1 unit) and saves it", async () => {
    const { store, yt, engine, clock } = setup();
    const c = makeChannel("Small", 81);
    yt.addChannel(c);
    await seed(store, c.id);
    await engine.fullSync(c.id);
    expect((await store.getSyncState(c.id))?.uploadsPlaylistId).toBe(`UU${c.id.slice(2)}`);
    expect(units(store, clock)).toBe(fullSyncUnits(81, false));
    expect(store.channels.get(c.id)?.handle).toBe("@small");
  });

  it("saves the page token after every page and resumes after a crash at exactly that page", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const yt = new FakeYouTube();
    const c = makeChannel("Crash", 400); // 8 pages
    yt.addChannel(c);
    await seed(store, c.id, true);

    store.crashOnUpsert = 3; // dies while saving page 3
    const first = setup({ clock, store, yt });
    await expect(first.engine.runOnce()).rejects.toThrow("simulated crash");
    const mid = await store.getSyncState(c.id);
    expect(mid).toMatchObject({ status: "syncing", nextPageToken: "p100", videosSeen: 100 });

    // A fresh process (new engine, new guard) picks it up.
    store.crashOnUpsert = null;
    const second = setup({ clock, store, yt });
    const run = await second.engine.runOnce();
    expect(run.actions).toContainEqual(
      expect.objectContaining({ kind: "full_sync", channelId: c.id, done: true }),
    );
    expect(store.videos.size).toBe(400);
    expect(await store.getSyncState(c.id)).toMatchObject({ status: "synced", videosSeen: 400 });
    // Page 3 was fetched twice; pages 1-2 were not.
    const tokens = yt.calls
      .filter((x) => x.method === "playlistItems.list")
      .map((x) => x.params.pageToken ?? "start");
    expect(tokens).toEqual([
      "start",
      "p50",
      "p100",
      "p100",
      "p150",
      "p200",
      "p250",
      "p300",
      "p350",
    ]);
    expect(units(store, clock)).toBe(16 + 2);
  });

  it("stops at the daily budget, keeps the token, and resumes after midnight Pacific", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z"); // 02:00 PST
    const { store, yt, engine, guard } = setup({ clock, budget: 21 });
    const c = makeChannel("Quota", 1000); // 20 pages
    yt.addChannel(c);
    await seed(store, c.id); // uploads unknown: 1 + 2 per page

    const r1 = await engine.runOnce();
    expect(r1.actions).toContainEqual(
      expect.objectContaining({ kind: "quota_paused", bucket: "units" }),
    );
    expect(units(store, clock)).toBe(21); // never past the budget
    const s1 = await store.getSyncState(c.id);
    expect(s1).toMatchObject({ status: "syncing", nextPageToken: "p500", videosSeen: 500 });
    expect(s1?.lastError).toMatch(/paused/);

    // Later the same Pacific day: nothing is called at all.
    const callsBefore = yt.calls.length;
    clock.set("2026-11-29T07:59:00Z"); // 23:59 PST
    const r2 = await engine.runOnce();
    expect(r2.actions[0]).toMatchObject({ kind: "quota_paused" });
    expect(yt.calls.length).toBe(callsBefore);

    // After midnight Pacific the same process resumes at p500.
    clock.set("2026-11-29T08:00:01Z");
    expect(guard.pausedFor("units")).toBeNull();
    await engine.runOnce();
    const resumedAt = yt.calls
      .filter((x) => x.method === "playlistItems.list")
      .map((x) => x.params.pageToken)[10];
    expect(resumedAt).toBe("p500");
    expect(await store.getSyncState(c.id)).toMatchObject({ status: "synced", videosSeen: 1000 });
    expect(store.usageOn("2026-11-29", "units")).toBe(20);
  });

  it("treats Google's quotaExceeded as a pause until midnight Pacific", async () => {
    const { store, yt, guard, clock } = setup();
    const c = makeChannel("Gq", 200);
    yt.addChannel(c);
    await seed(store, c.id, true);
    // First page fine, second page: quota exceeded.
    let n = 0;
    const realFetch = yt.fetch;
    const api = createYouTubeClient({
      apiKey: KEY,
      beforeAttempt: guard.beforeAttempt,
      sleep: async () => {},
      fetch: async (u, i) =>
        u.includes("playlistItems") && ++n === 2
          ? new Response(JSON.stringify(quotaExceededBody), { status: 403 })
          : realFetch(u, i),
    });
    const e2 = new SyncEngine({ store, api, guard, now: clock.now });
    const r = await e2.runOnce();
    expect(r.actions).toContainEqual(
      expect.objectContaining({ kind: "quota_paused", until: "2026-11-29T08:00:00.000Z" }),
    );
    expect(await store.getSyncState(c.id)).toMatchObject({
      status: "syncing",
      nextPageToken: "p50",
    });
    expect(guard.pausedFor("units")?.reason).toBe("google");
  });

  it("stores unplayable videos as embeddable = false instead of dropping them, and skips premieres", async () => {
    const { store, yt, engine } = setup();
    const c = makeChannel("Mixed", 6, {
      videoFor: (i) =>
        [
          { embeddable: false },
          { missing: true, privacy: "private" as const },
          { missing: true },
          { live: "upcoming" as const },
          { privacy: "private" as const },
          {},
        ][i],
    });
    yt.addChannel(c);
    await seed(store, c.id, true);
    const r = await engine.fullSync(c.id);
    expect(r.unplayable).toBe(4);
    const row = (i: number) => store.videos.get(vid("Mix", i));
    expect(row(0)).toMatchObject({ embeddable: false, song: "Artist 0 - Song 0" }); // embedding disabled
    expect(row(1)).toMatchObject({
      embeddable: false,
      rawTitle: "Private video",
      durationSeconds: null,
    });
    expect(row(2)).toMatchObject({ embeddable: false, rawTitle: "Deleted video" });
    expect(row(3)).toBeUndefined(); // upcoming premiere: picked up by a later refresh
    expect(row(4)).toMatchObject({ embeddable: false });
    expect(row(5)).toMatchObject({
      embeddable: true,
      song: "Artist 5 - Song 5",
      durationSeconds: 210,
    });
    // The songs view hides the unplayable ones.
    expect(
      (await store.getSongs([0, 1, 2, 4, 5].map((i) => vid("Mix", i)))).map((s) => s.videoId),
    ).toEqual([vid("Mix", 5)]);
  });

  it("handles a video listed twice across pages: stored once, counted once", async () => {
    const { store, yt, engine } = setup();
    const c = makeChannel("Dup", 99);
    c.duplicateAt = [
      { position: 50, videoId: vid("Dup", 49) }, // last of page 1, first of page 2
      { position: 60, videoId: vid("Dup", 60) }, // twice inside page 2
    ];
    yt.addChannel(c);
    await seed(store, c.id, true);
    await engine.fullSync(c.id);
    expect(store.videos.size).toBe(99);
    expect((await store.getSyncState(c.id))?.videosSeen).toBe(99);
    for (const call of yt.calls.filter((x) => x.method === "videos.list")) {
      const ids = call.params.id.split(",");
      expect(new Set(ids).size).toBe(ids.length);
    }
  });

  it("marks a channel whose uploads playlist is gone as error with last_error", async () => {
    const { store, engine } = setup();
    const id = chan("Gone");
    await seed(store, id, true);
    const r = await engine.runOnce();
    expect(r.actions).toContainEqual(
      expect.objectContaining({ kind: "channel_error", channelId: id }),
    );
    expect(await store.getSyncState(id)).toMatchObject({
      status: "error",
      lastError: expect.stringMatching(/playlistNotFound/),
    });
  });

  it("parses titles with the channel's profile and language hint", async () => {
    const { store, yt, engine } = setup();
    const id = "UCHmKRqvKPYVx23RJ8uF6AtA"; // GMM Karaoke
    yt.addChannel({
      id,
      title: "GMM Karaoke",
      handle: "@gmmkaraoke",
      videos: [
        {
          id: "Ge9v4GQqu2k",
          title: "คาราโอเกะ Cosplay (Cos-Play) - The Mousses [ Original Karaoke ]",
          audioLanguage: "en",
        },
      ],
    });
    await store.upsertChannel({
      channelId: id,
      title: "GMM Karaoke",
      language: "th",
      starred: true,
    });
    await store.ensureSyncState(id, `UU${id.slice(2)}`);
    await engine.fullSync(id);
    expect(store.videos.get("Ge9v4GQqu2k")).toMatchObject({
      artist: "The Mousses",
      song: "Cosplay",
      language: "th",
      source: "sync",
    });
  });
});

describe("refresh", () => {
  let ctx: ReturnType<typeof setup>;
  const c = makeChannel("Fresh", 120);
  beforeEach(async () => {
    ctx = setup({ clock: new Clock("2026-11-28T10:00:00Z") });
    ctx.yt.addChannel(structuredClone(c));
    await seed(ctx.store, c.id, true);
    await ctx.engine.runOnce(); // full sync
    ctx.yt.calls.length = 0;
  });

  it("is not due again until the next 04:00 in ENCORE_TZ", async () => {
    // The full sync ran at 10:00Z, 23:00 on 28 Nov in Auckland.
    ctx.clock.set("2026-11-28T14:59:00Z"); // 03:59 on 29 Nov in Auckland
    const r = await ctx.engine.runOnce();
    expect(r.actions).toEqual([]);
    expect(ctx.yt.calls).toEqual([]);
  });

  it("reads only the newest page and stops at the first stored video (usually 2 units)", async () => {
    const ch = ctx.yt.channels.get(c.id)!;
    ch.videos.unshift(
      { id: vid("New", 1), title: "Adele - Hello (Karaoke Version)" },
      { id: vid("New", 2), title: "Adele - Skyfall (Karaoke Version)" },
    );
    ctx.clock.set("2026-11-28T15:01:00Z"); // 04:01 on 29 Nov in Auckland
    const before = units(ctx.store, ctx.clock);
    const r = await ctx.engine.runOnce();
    expect(r.actions).toEqual([{ kind: "refresh", channelId: c.id, pages: 1, newVideos: 2 }]);
    expect(units(ctx.store, ctx.clock) - before).toBe(2);
    expect(ctx.yt.calls.find((x) => x.method === "videos.list")?.params.id).toBe(
      `${vid("New", 1)},${vid("New", 2)}`,
    );
    expect(ctx.store.videos.get(vid("New", 1))).toMatchObject({
      song: "Adele - Hello",
      source: "sync",
      embeddable: true,
    });
    expect((await ctx.store.getSyncState(c.id))?.videosSeen).toBe(122);
  });

  it("costs 1 unit when nothing is new", async () => {
    ctx.clock.set("2026-11-28T21:01:00Z");
    const before = units(ctx.store, ctx.clock);
    await ctx.engine.runOnce();
    expect(units(ctx.store, ctx.clock) - before).toBe(1);
  });

  it("does not stop at a video that only a search saved", async () => {
    const ch = ctx.yt.channels.get(c.id)!;
    ch.videos.unshift(
      { id: vid("New", 1), title: "A - B (Karaoke Version)" },
      { id: vid("New", 2), title: "C - D (Karaoke Version)" },
      { id: vid("New", 3), title: "E - F (Karaoke Version)" },
    );
    await ctx.store.upsertVideos(
      [{ ...ctx.store.videos.get(vid("Fre", 0))!, videoId: vid("New", 2), source: "search" }],
      "replace",
    );
    ctx.clock.set("2026-11-28T21:01:00Z");
    await ctx.engine.runOnce();
    expect(ctx.store.videos.get(vid("New", 3))).toBeDefined();
    expect(ctx.store.videos.get(vid("New", 2))?.source).toBe("sync");
  });

  it("does nothing on a second runOnce once everything is done (idempotent)", async () => {
    ctx.clock.set("2026-11-28T21:01:00Z");
    await ctx.engine.runOnce();
    ctx.yt.calls.length = 0;
    const r = await ctx.engine.runOnce();
    expect(r.actions).toEqual([]);
    expect(ctx.yt.calls).toEqual([]);
  });
});

describe("recheckReported", () => {
  it("asks YouTube, batches 50 ids per unit, and keeps a video that YouTube still says is fine", async () => {
    const { store, yt, engine, clock } = setup();
    const c = makeChannel("Rep", 60);
    yt.addChannel(c);
    await seed(store, c.id, true);
    await engine.fullSync(c.id);
    clock.advance(25 * 3600_000); // checked by the sync more than 24 h ago
    // Since the sync: one had embedding turned off, one was deleted.
    c.videos[0].embeddable = false;
    c.videos[1].missing = true;
    let id = 0;
    for (let i = 0; i < 60; i++)
      store.reports.push({ id: `r${id++}`, videoId: vid("Rep", i), checkedAt: null });
    store.reports.push({ id: `r${id++}`, videoId: vid("Rep", 2), checkedAt: null }); // reported twice
    const before = units(store, clock);
    const r = await engine.recheckReported();
    expect(r).toEqual({
      kind: "recheck",
      videos: 60,
      skippedFresh: 0,
      nowUnplayable: 2,
      reports: 61,
      capped: false,
    });
    expect(units(store, clock) - before).toBe(2); // 60 ids -> 2 batches
    expect(store.videos.get(vid("Rep", 0))?.embeddable).toBe(false);
    expect(store.videos.get(vid("Rep", 1))?.embeddable).toBe(false);
    expect(store.videos.get(vid("Rep", 2))).toMatchObject({
      embeddable: true,
      lastChecked: clock.now().toISOString(),
    });
    expect(store.reports.every((x) => x.checkedAt)).toBe(true);
    expect(await engine.recheckReported()).toBeNull();
  });

  it("stamps reports without asking YouTube when the video was checked in the last 24 h, or is hidden", async () => {
    const { store, yt, engine, clock } = setup();
    const c = makeChannel("Frs", 3);
    yt.addChannel(c);
    await seed(store, c.id, true);
    await engine.fullSync(c.id); // last_checked = now
    clock.advance(23 * 3600_000);
    store.hidden.add(vid("Frs", 2));
    for (let i = 0; i < 3; i++)
      store.reports.push({ id: `f${i}`, videoId: vid("Frs", i), checkedAt: null });
    const calls = yt.calls.length;
    const r = await engine.recheckReported();
    expect(r).toMatchObject({ videos: 0, skippedFresh: 3, reports: 3, capped: false });
    expect(yt.calls.length).toBe(calls);
    expect(store.reports.every((x) => x.checkedAt)).toBe(true);
  });

  it("spends at most the day's re-check cap, counted before each call, and keeps the rest", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const yt = new FakeYouTube();
    const guard = new QuotaGuard({ store, now: clock.now });
    const api = createYouTubeClient({
      apiKey: KEY,
      fetch: yt.fetch,
      beforeAttempt: guard.beforeAttempt,
      sleep: async () => {},
    });
    const engine = new SyncEngine({ store, api, guard, now: clock.now, recheckUnitsPerDay: 2 });
    const c = makeChannel("Cap", 200);
    yt.addChannel(c);
    for (const v of c.videos) {
      store.videos.set(v.id, {
        videoId: v.id,
        channelId: c.id,
        rawTitle: v.title,
        artist: null,
        song: v.title,
        versionTags: [],
        durationSeconds: 1,
        language: "en",
        embeddable: true,
        thumbnailUrl: null,
        source: "sync",
        publishedAt: null,
        lastChecked: null,
      });
      store.reports.push({ id: `c${v.id}`, videoId: v.id, checkedAt: null });
    }
    const r = await engine.recheckReported();
    expect(r).toMatchObject({ videos: 100, capped: true });
    expect(yt.count("videos.list")).toBe(2);
    expect(store.reports.filter((x) => x.checkedAt).length).toBe(100);
    // The cap is per Pacific day and shared across processes (api_user_usage).
    expect(await engine.recheckReported()).toMatchObject({ videos: 0, capped: true });
    expect(yt.count("videos.list")).toBe(2);
    clock.set("2026-11-29T08:00:01Z");
    expect(await engine.recheckReported()).toMatchObject({ videos: 100 });
  });

  it("cools down after a transient failure instead of retrying every minute", async () => {
    const { store, yt, engine, clock } = setup();
    store.videos.set(vid("Out", 0), {
      videoId: vid("Out", 0),
      channelId: null,
      rawTitle: "x",
      artist: null,
      song: "x",
      versionTags: [],
      durationSeconds: 1,
      language: "en",
      embeddable: true,
      thumbnailUrl: null,
      source: "sync",
      publishedAt: null,
      lastChecked: null,
    });
    store.reports.push({ id: "o1", videoId: vid("Out", 0), checkedAt: null });
    yt.failAll = {
      method: "videos.list",
      override: {
        status: 503,
        body: { error: { code: 503, errors: [{ reason: "backendError" }] } },
      },
    };
    const r = await engine.runOnce();
    expect(r.actions).toContainEqual(
      expect.objectContaining({ kind: "transient_error", channelId: null }),
    );
    expect(yt.count("videos.list")).toBe(3); // 1 + 2 retries
    clock.advance(60_000);
    await engine.runOnce();
    clock.advance(60_000);
    await engine.runOnce();
    expect(yt.count("videos.list")).toBe(3); // cooling down
    yt.failAll = null;
    clock.advance(10 * 60_000);
    await engine.runOnce();
    expect(store.reports[0].checkedAt).not.toBeNull();
  });

  it("runs before syncs in runOnce and leaves reports unchecked when the budget stops it", async () => {
    const { store, yt, engine } = setup({ budget: 0 });
    yt.addChannel(makeChannel("Rq", 1));
    store.videos.set(vid("Rq", 0), {
      videoId: vid("Rq", 0),
      channelId: null,
      rawTitle: "x",
      artist: null,
      song: "x",
      versionTags: [],
      durationSeconds: 1,
      language: "en",
      embeddable: true,
      thumbnailUrl: null,
      source: "sync",
      publishedAt: null,
      lastChecked: null,
    });
    store.reports.push({ id: "r1", videoId: vid("Rq", 0), checkedAt: null });
    const r = await engine.runOnce();
    expect(r.actions[0]).toMatchObject({ kind: "quota_paused" });
    expect(store.reports[0].checkedAt).toBeNull();
  });
});

describe("runOnce errors", () => {
  it("on a bad key: says so, marks no channel as failed, and waits before trying again", async () => {
    const { store, yt, engine, clock } = setup();
    const c = makeChannel("Key", 10);
    yt.addChannel(c);
    await seed(store, c.id);
    yt.failAll = {
      method: "channels.list",
      override: {
        status: 400,
        body: {
          error: {
            code: 400,
            message: "API key not valid. Please pass a valid API key.",
            errors: [{ reason: "badRequest" }],
            details: [{ reason: "API_KEY_INVALID" }],
          },
        },
      },
    };
    const r = await engine.runOnce();
    expect(r.actions).toContainEqual(expect.objectContaining({ kind: "bad_key" }));
    expect((await store.getSyncState(c.id))?.status).toBe("syncing");
    const n = yt.calls.length;
    expect((await engine.runOnce()).actions[0]).toMatchObject({ kind: "skipped" });
    expect(yt.calls.length).toBe(n);
    yt.failAll = null;
    clock.advance(31 * 60_000);
    await engine.runOnce();
    expect((await store.getSyncState(c.id))?.status).toBe("synced");
  });

  it("on transient failures: retries with backoff, then cools the channel down without failing it", async () => {
    const { store, yt, engine, clock } = setup();
    const c = makeChannel("Flaky", 10);
    yt.addChannel(c);
    await seed(store, c.id, true);
    yt.failAll = {
      method: "playlistItems.list",
      override: {
        status: 503,
        body: {
          error: { code: 503, message: "Backend Error", errors: [{ reason: "backendError" }] },
        },
      },
    };
    const r = await engine.runOnce();
    expect(r.actions).toContainEqual(
      expect.objectContaining({ kind: "transient_error", channelId: c.id }),
    );
    expect(yt.count("playlistItems.list")).toBe(3); // 1 + 2 retries
    expect(units(store, clock)).toBe(3); // every attempt counted
    expect(await store.getSyncState(c.id)).toMatchObject({
      status: "syncing",
      lastError: expect.stringMatching(/will retry/),
    });
    yt.failAll = null;
    await engine.runOnce();
    expect(yt.count("playlistItems.list")).toBe(3); // cooling down
    clock.advance(11 * 60_000);
    await engine.runOnce();
    expect((await store.getSyncState(c.id))?.status).toBe("synced");
  });

  it("caps pages per run and reports moreWork so the worker loops again soon", async () => {
    const { store, yt, engine } = setup({ maxPagesPerRun: 3 });
    const a = makeChannel("Aaa", 200);
    const b = makeChannel("Bbb", 10);
    yt.addChannel(a).addChannel(b);
    await seed(store, a.id, true);
    await seed(store, b.id, true);
    const r = await engine.runOnce();
    expect(r.moreWork).toBe(true);
    expect(yt.count("playlistItems.list")).toBe(3);
    let guard = 0;
    while ((await engine.runOnce()).moreWork && guard++ < 10);
    expect((await store.getSyncState(a.id))?.status).toBe("synced");
    expect((await store.getSyncState(b.id))?.status).toBe("synced");
  });

  it("does not overlap with itself", async () => {
    const { store, yt, engine } = setup();
    const c = makeChannel("Ovl", 100);
    yt.addChannel(c);
    await seed(store, c.id, true);
    const [r1, r2] = await Promise.all([engine.runOnce(), engine.runOnce()]);
    expect(r2.actions).toEqual([{ kind: "skipped", reason: "previous run still going" }]);
    expect(r1.actions[0]).toMatchObject({ kind: "full_sync", done: true });
  });
});

describe("per-run page cap", () => {
  it("counts pages a sync spent before it threw, so the next channel gets only what's left", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const yt = new FakeYouTube();
    const a = makeChannel("Aaa", 500);
    const b = makeChannel("Bbb", 500);
    yt.addChannel(a).addChannel(b);
    await seed(store, a.id, true);
    await seed(store, b.id, true);
    let aPages = 0;
    const fetch: typeof yt.fetch = async (u, i) =>
      u.includes(`playlistId=UU${a.id.slice(2)}`) && ++aPages === 3
        ? new Response(
            JSON.stringify({ error: { code: 404, errors: [{ reason: "playlistNotFound" }] } }),
            { status: 404 },
          )
        : yt.fetch(u, i);
    const guard = new QuotaGuard({ store, now: clock.now });
    const api = createYouTubeClient({
      apiKey: KEY,
      fetch,
      beforeAttempt: guard.beforeAttempt,
      sleep: async () => {},
    });
    const engine = new SyncEngine({ store, api, guard, now: clock.now, maxPagesPerRun: 5 });
    const r = await engine.runOnce();
    expect(r.actions).toContainEqual(
      expect.objectContaining({ kind: "channel_error", channelId: a.id }),
    );
    // A spent 3 pages (2 good, 1 that threw); B gets the remaining 2, not 5.
    expect(r.actions).toContainEqual(
      expect.objectContaining({ kind: "full_sync", channelId: b.id, pages: 2 }),
    );
    expect(r.moreWork).toBe(true);
  });
});

describe("worker lock", () => {
  it("a second process is skipped while the first holds the lock, and can take it after", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const yt = new FakeYouTube();
    const c = makeChannel("Lck", 100);
    yt.addChannel(c);
    await seed(store, c.id, true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: typeof yt.fetch = async (u, i) => (await gate, yt.fetch(u, i));
    const mk = (holder: string, fetch: typeof yt.fetch) => {
      const guard = new QuotaGuard({ store, now: clock.now });
      const api = createYouTubeClient({
        apiKey: KEY,
        fetch,
        beforeAttempt: guard.beforeAttempt,
        sleep: async () => {},
      });
      return new SyncEngine({ store, api, guard, now: clock.now, lock: { holder } });
    };
    const pm2 = mk("pm2", slow);
    const manual = mk("manual", yt.fetch);
    const running = pm2.runOnce();
    await new Promise((r) => setTimeout(r, 10));
    expect(store.lock?.holder).toBe("pm2");
    expect((await manual.runOnce()).actions).toEqual([
      { kind: "skipped", reason: "another worker process holds the catalogue lock" },
    ]);
    release();
    await running;
    expect(store.lock).toBeNull(); // released at the end of the run
    expect((await manual.runOnce()).actions).toEqual([]); // nothing left to do, but it ran
  });

  it("an expired lock (its holder died) can be taken", async () => {
    const { store, yt } = setup();
    const clock = new Clock("2026-11-28T10:00:00Z");
    store.lock = { holder: "dead", until: clock.t - 1 };
    const guard = new QuotaGuard({ store, now: clock.now });
    const api = createYouTubeClient({
      apiKey: KEY,
      fetch: yt.fetch,
      beforeAttempt: guard.beforeAttempt,
    });
    const engine = new SyncEngine({ store, api, guard, now: clock.now, lock: { holder: "me" } });
    expect((await engine.runOnce()).actions).toEqual([]);
  });

  it("a run that loses its lock mid-way stops with LockLost", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const yt = new FakeYouTube();
    const c = makeChannel("Lost", 300);
    yt.addChannel(c);
    await seed(store, c.id, true);
    let n = 0;
    const fetch: typeof yt.fetch = async (u, i) => {
      if (u.includes("playlistItems") && ++n === 2) {
        clock.advance(20 * 60_000); // our 15-minute lock expires...
        store.lock = { holder: "other", until: clock.t + 60_000 }; // ...and another process takes it
      }
      return yt.fetch(u, i);
    };
    const guard = new QuotaGuard({ store, now: clock.now });
    const api = createYouTubeClient({ apiKey: KEY, fetch, beforeAttempt: guard.beforeAttempt });
    const engine = new SyncEngine({ store, api, guard, now: clock.now, lock: { holder: "me" } });
    await expect(engine.runOnce()).rejects.toThrow(/lock lost/);
    expect(store.lock?.holder).toBe("other"); // not released by the loser
  });
});

describe("QuotaGuard", () => {
  it("refuses the call that would pass the budget and records nothing for it", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const g = new QuotaGuard({ store, now: clock.now, budgets: { units: 2, search: 1 } });
    await g.beforeAttempt({ bucket: "units", units: 1 });
    await g.beforeAttempt({ bucket: "units", units: 1 });
    await expect(g.beforeAttempt({ bucket: "units", units: 1 })).rejects.toBeInstanceOf(QuotaStop);
    expect(store.usageOn("2026-11-28", "units")).toBe(2);
    await g.beforeAttempt({ bucket: "search", units: 1 }); // separate bucket
    await expect(g.beforeAttempt({ bucket: "search", units: 1 })).rejects.toThrow(/search budget/);
  });

  it("sees usage recorded by another process (shared counter)", async () => {
    const clock = new Clock("2026-11-28T10:00:00Z");
    const store = new MemoryStore(clock.now);
    const g = new QuotaGuard({ store, now: clock.now, budgets: { units: 10 } });
    await g.beforeAttempt({ bucket: "units", units: 1 });
    await store.recordUsage("units", 9); // the route handler, elsewhere: total now 10
    await expect(g.beforeAttempt({ bucket: "units", units: 1 })).rejects.toBeInstanceOf(QuotaStop);
    expect(store.usageOn("2026-11-28", "units")).toBe(11); // one refused call stays in the log
    await expect(g.beforeAttempt({ bucket: "units", units: 1 })).rejects.toBeInstanceOf(QuotaStop);
    expect(store.usageOn("2026-11-28", "units")).toBe(11);
  });

  it("knows when the Pacific quota day changes (PST and PDT)", () => {
    expect(pacificDay(new Date("2026-11-29T07:59:59Z"))).toBe("2026-11-28");
    expect(pacificDay(new Date("2026-11-29T08:00:00Z"))).toBe("2026-11-29");
    expect(nextPacificMidnight(new Date("2026-11-28T10:00:00Z")).toISOString()).toBe(
      "2026-11-29T08:00:00.000Z",
    );
    expect(nextPacificMidnight(new Date("2026-07-01T12:00:00Z")).toISOString()).toBe(
      "2026-07-02T07:00:00.000Z",
    );
    // The night US daylight saving ends (1 Nov 2026).
    expect(nextPacificMidnight(new Date("2026-10-31T12:00:00Z")).toISOString()).toBe(
      "2026-11-01T07:00:00.000Z",
    );
    expect(nextPacificMidnight(new Date("2026-11-01T12:00:00Z")).toISOString()).toBe(
      "2026-11-02T08:00:00.000Z",
    );
  });

  it("schedules the nightly refresh at 04:00 local, across a daylight-saving change", () => {
    const at = (now: string) => lastScheduledAt(new Date(now), 4, "Pacific/Auckland").toISOString();
    // November, NZDT (UTC+13): 04:00 on 29 Nov is 15:00Z on the 28th.
    expect(at("2026-11-28T15:30:00Z")).toBe("2026-11-28T15:00:00.000Z"); // 04:30 local
    expect(at("2026-11-28T14:30:00Z")).toBe("2026-11-27T15:00:00.000Z"); // 03:30 local
    // Daylight saving ends at 03:00 on 5 April 2026: that 04:00 is NZST (UTC+12), 16:00Z.
    expect(at("2026-04-04T16:30:00Z")).toBe("2026-04-04T16:00:00.000Z"); // 04:30 NZST
    expect(at("2026-04-04T15:30:00Z")).toBe("2026-04-03T15:00:00.000Z"); // 03:30 NZST: the day before, NZDT
    // Daylight saving starts at 02:00 on 27 September 2026: 04:00 that day is NZDT, 15:00Z.
    expect(at("2026-09-26T15:30:00Z")).toBe("2026-09-26T15:00:00.000Z"); // 04:30 NZDT
    expect(at("2026-09-26T14:30:00Z")).toBe("2026-09-25T16:00:00.000Z"); // 03:30 NZDT: the day before, NZST
  });
});

describe("channels", () => {
  it.each([
    ["UCwTRjvjVge51X-ILJ4i22ew", { by: "id", value: "UCwTRjvjVge51X-ILJ4i22ew" }],
    ["@singkingkaraoke", { by: "handle", value: "@singkingkaraoke" }],
    ["https://www.youtube.com/@singkingkaraoke", { by: "handle", value: "@singkingkaraoke" }],
    ["https://www.youtube.com/@gmmkaraoke/videos?view=0", { by: "handle", value: "@gmmkaraoke" }],
    ["youtube.com/@karafun", { by: "handle", value: "@karafun" }],
    [
      "https://m.youtube.com/channel/UCHmKRqvKPYVx23RJ8uF6AtA/featured",
      { by: "id", value: "UCHmKRqvKPYVx23RJ8uF6AtA" },
    ],
    ["https://www.youtube.com/user/singkingkaraoke", { by: "username", value: "singkingkaraoke" }],
    ["https://www.youtube.com/c/StingrayKaraoke", { by: "handle", value: "@StingrayKaraoke" }],
    [
      "https://www.youtube.com/@%E0%B8%84%E0%B8%B2%E0%B8%A3%E0%B8%B2",
      { by: "handle", value: "@คารา" },
    ],
    ["karafun", { by: "handle", value: "@karafun" }],
  ])("parses %s", (input, expected) => {
    expect(parseChannelInput(input)).toEqual(expected);
  });

  it.each([
    "",
    "https://example.com/@x",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "@a",
    "https://www.youtube.com/",
  ])("rejects %j", (input) => {
    expect(parseChannelInput(input)).toBeNull();
  });

  it("resolveChannel costs 1 unit and returns the uploads playlist", async () => {
    const { yt, api, store, clock } = setup();
    yt.addChannel(makeChannel("Res", 1));
    const c = await resolveChannel(api, "https://www.youtube.com/@res");
    expect(c).toMatchObject({
      channelId: chan("Res"),
      uploadsPlaylistId: `UU${chan("Res").slice(2)}`,
    });
    expect(units(store, clock)).toBe(1);
    await expect(resolveChannel(api, "@nobodyhere")).rejects.toThrow(/not found/);
  });
});

describe("library (MP3+CDG) songs are never sent to YouTube", () => {
  const LIB = "file:abcdefghijklmnop";
  const libraryRow = {
    videoId: LIB,
    channelId: "encore-library",
    rawTitle: "Queen - Bohemian Rhapsody",
    artist: "Queen",
    song: "Bohemian Rhapsody",
    versionTags: [],
    durationSeconds: 355,
    language: "en" as const,
    embeddable: true,
    thumbnailUrl: null,
    source: "library" as const,
    publishedAt: null,
    lastChecked: null,
  };

  it("a library failure report: zero YouTube calls, no quota, embeddable untouched, report left for the scanner", async () => {
    const { store, yt, engine, clock } = setup();
    await store.upsertVideos([libraryRow], "replace");
    store.reports.push({ id: "r1", videoId: LIB, checkedAt: null });
    const before = units(store, clock);
    expect(await engine.recheckReported()).toBeNull();
    const r = await engine.runOnce();
    expect(r.actions.filter((a) => a.kind === "recheck")).toEqual([]);
    expect(yt.calls).toEqual([]);
    expect(units(store, clock)).toBe(before);
    expect(store.videos.get(LIB)).toMatchObject({ embeddable: true, lastChecked: null });
    expect(store.reports[0].checkedAt).toBeNull();
  });

  it("the engine skips library ids even if a store hands them over (backstop)", async () => {
    class LeakyStore extends MemoryStore {
      override async listUncheckedReports(limit: number) {
        return this.reports
          .filter((x) => !x.checkedAt)
          .slice(0, limit)
          .map(({ id, videoId }) => ({ id, videoId }));
      }
    }
    const clock = new Clock("2026-11-28T10:00:00Z");
    const { store, yt, engine } = setup({ clock, store: new LeakyStore(clock.now) });
    const c = makeChannel("Mix", 2);
    yt.addChannel(c);
    await seed(store, c.id, true);
    await engine.fullSync(c.id);
    clock.advance(25 * 3600_000);
    await store.upsertVideos([libraryRow], "replace");
    store.reports.push({ id: "lib", videoId: LIB, checkedAt: null });
    store.reports.push({ id: "yt", videoId: vid("Mix", 0), checkedAt: null });
    yt.calls.length = 0;
    const r = await engine.recheckReported();
    expect(r).toMatchObject({ videos: 1, reports: 1 });
    const asked = yt.calls
      .filter((c) => c.method === "videos.list")
      .flatMap((c) => c.params.id.split(","));
    expect(asked).toEqual([vid("Mix", 0)]);
    expect(store.videos.get(LIB)?.embeddable).toBe(true);
    expect(store.reports.find((x) => x.id === "lib")?.checkedAt).toBeNull();
    expect(store.reports.find((x) => x.id === "yt")?.checkedAt).not.toBeNull();
  });
});
