// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  classifyError,
  createYouTubeClient,
  decodeHtmlEntities,
  parseIsoDuration,
  YouTubeApiError,
  type FetchLike,
} from "./api";

const KEY = "AIzaSyTEST_key_value_0123456789abcdefgh";

function fixture(name: string): { status: number; body: unknown } {
  return JSON.parse(readFileSync(join(__dirname, "__fixtures__", name), "utf8"));
}

/** A fetch that answers from fixtures (or a function), recording every URL. */
function fakeFetch(answer: (url: URL) => { status: number; body: unknown } | Error) {
  const urls: URL[] = [];
  const fn: FetchLike = async (input) => {
    const url = new URL(input);
    urls.push(url);
    const a = answer(url);
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify(a.body), {
      status: a.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fn, urls };
}

const client = (fetch: FetchLike, extra: Partial<Parameters<typeof createYouTubeClient>[0]> = {}) =>
  createYouTubeClient({ apiKey: KEY, fetch, sleep: async () => {}, ...extra });

describe("YouTube client against recorded responses", () => {
  it("channels.list by handle: Sing King's uploads playlist", async () => {
    const f = fakeFetch(() => fixture("channels.forHandle.singking.json"));
    const r = await client(f.fn).channelsList({ forHandle: "@singkingkaraoke" });
    expect(r.cost).toEqual({ bucket: "units", units: 1 });
    expect(r.data).toEqual([
      expect.objectContaining({
        channelId: "UCwTRjvjVge51X-ILJ4i22ew",
        title: "Sing King",
        handle: "@singkingkaraoke",
        uploadsPlaylistId: "UUwTRjvjVge51X-ILJ4i22ew",
      }),
    ]);
    expect(f.urls[0].pathname).toBe("/youtube/v3/channels");
    expect(f.urls[0].searchParams.get("forHandle")).toBe("@singkingkaraoke");
    expect(f.urls[0].searchParams.get("part")).toBe("snippet,contentDetails");
  });

  it("channels.list for an unknown handle is an empty list (200, no items), not an error", async () => {
    const f = fakeFetch(() => fixture("channels.forHandle.missing.json"));
    expect((await client(f.fn).channelsList({ forHandle: "@nope" })).data).toEqual([]);
  });

  it("playlistItems.list: 50 items, ids and the next page token", async () => {
    const f = fakeFetch(() => fixture("playlistItems.gmm.p1.json"));
    const r = await client(f.fn).playlistItemsList("UUHmKRqvKPYVx23RJ8uF6AtA", null);
    expect(r.data.items).toHaveLength(50);
    expect(r.data.nextPageToken).toMatch(/^\S+$/);
    expect(r.data.totalResults).toBe(9301);
    expect(r.data.items[0]).toMatchObject({
      videoId: "Ge9v4GQqu2k",
      title: expect.stringContaining("Cosplay"),
    });
    expect(f.urls[0].searchParams.get("maxResults")).toBe("50");
    expect(f.urls[0].searchParams.has("pageToken")).toBe(false);
  });

  it("videos.list: duration, embeddable (Sing King mostly isn't), language, thumbnails", async () => {
    const f = fakeFetch(() => fixture("videos.singking.p1.json"));
    const ids = (fixture("videos.singking.p1.json").body as { items: { id: string }[] }).items.map(
      (i) => i.id,
    );
    const r = await client(f.fn).videosList(ids);
    expect(r.data).toHaveLength(50);
    expect(r.data.filter((v) => v.embeddable).length).toBe(2); // 48 of 50 Sing King uploads refuse embedding
    expect(r.data[0]).toMatchObject({
      channelId: "UCwTRjvjVge51X-ILJ4i22ew",
      privacyStatus: "public",
      uploadStatus: "processed",
    });
    expect(
      r.data.every((v) => typeof v.durationSeconds === "number" && v.durationSeconds > 0),
    ).toBe(true);
    expect(r.data[0].thumbnailUrl).toMatch(/^https:\/\/i\.ytimg\.com\//);
  });

  it("videos.list leaves out ids that don't exist", async () => {
    const f = fakeFetch(() => fixture("videos.mixed-missing.json"));
    const r = await client(f.fn).videosList(["dQw4w9WgXcQ", "AAAAAAAAAAA"]);
    expect(r.data.map((v) => v.videoId)).toEqual(["dQw4w9WgXcQ"]);
  });

  it("videos.list dedupes ids, refuses more than 50, and costs nothing for none", async () => {
    const f = fakeFetch(() => ({ status: 200, body: { items: [] } }));
    const c = client(f.fn);
    await c.videosList(["aaaaaaaaaaa", "aaaaaaaaaaa", "bbbbbbbbbbb"]);
    expect(f.urls[0].searchParams.get("id")).toBe("aaaaaaaaaaa,bbbbbbbbbbb");
    await expect(
      c.videosList(Array.from({ length: 51 }, (_, i) => String(i).padStart(11, "x"))),
    ).rejects.toThrow(RangeError);
    expect(await c.videosList([])).toEqual({ data: [], cost: { bucket: "units", units: 0 } });
    expect(f.urls).toHaveLength(1);
  });

  it("search.list: type=video, embeddable only, search bucket, HTML entities decoded", async () => {
    const f = fakeFetch(() => fixture("search.en.json"));
    const r = await client(f.fn).searchList({ q: "hello adele karaoke", relevanceLanguage: "en" });
    expect(r.cost).toEqual({ bucket: "search", units: 1 });
    expect(r.data).toHaveLength(25);
    expect(r.data.map((x) => x.title)).toContain(
      'Jimmy Fallon, Adele & The Roots Sing "Hello" (w/Classroom Instruments)',
    );
    const p = f.urls[0].searchParams;
    expect([
      p.get("type"),
      p.get("videoEmbeddable"),
      p.get("maxResults"),
      p.get("relevanceLanguage"),
    ]).toEqual(["video", "true", "25", "en"]);
  });

  it("search.list in Thai", async () => {
    const f = fakeFetch(() => fixture("search.th.json"));
    const r = await client(f.fn).searchList({ q: "ใจสั่งมา คาราโอเกะ" });
    expect(r.data[0]).toMatchObject({
      channelTitle: "GMM Karaoke",
      title: expect.stringContaining("ใจสั่งมา"),
    });
  });
});

describe("errors", () => {
  it("classifies the recorded bad-key response (400 badRequest + API_KEY_INVALID) as bad_key", () => {
    const f = fixture("error.badkey.json");
    expect(classifyError(f.status, f.body).kind).toBe("bad_key");
  });

  it("classifies the recorded 404 playlistNotFound as not_found, without retrying", async () => {
    const f = fakeFetch(() => fixture("playlistItems.notfound.json"));
    const err = await client(f.fn)
      .playlistItemsList("UUnope", null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(YouTubeApiError);
    expect(err).toMatchObject({
      kind: "not_found",
      status: 404,
      reason: "playlistNotFound",
      bucket: "units",
    });
    expect(f.urls).toHaveLength(1);
  });

  it.each([
    [403, "quotaExceeded", "quota_exceeded"],
    [403, "dailyLimitExceeded", "quota_exceeded"],
    [403, "rateLimitExceeded", "transient"],
    [429, "rateLimitExceeded", "transient"],
    [400, "keyInvalid", "bad_key"],
    [400, "keyExpired", "bad_key"],
    [403, "accessNotConfigured", "bad_key"],
    [403, "forbidden", "bad_key"],
    [500, "internalError", "transient"],
    [503, "backendError", "transient"],
    [400, "invalidPageToken", "bad_request"],
  ])("%i %s -> %s", (status, reason, kind) => {
    expect(classifyError(status, { error: { code: status, errors: [{ reason }] } }).kind).toBe(
      kind,
    );
  });

  it("quota exceeded is not retried and reports its bucket", async () => {
    const f = fakeFetch(() => ({
      status: 403,
      body: { error: { code: 403, errors: [{ reason: "quotaExceeded" }] } },
    }));
    const err = await client(f.fn)
      .searchList({ q: "x" })
      .catch((e) => e);
    expect(err).toMatchObject({ kind: "quota_exceeded", bucket: "search" });
    expect(f.urls).toHaveLength(1);
  });

  it("retries transient failures with backoff, counting every attempt", async () => {
    let n = 0;
    const f = fakeFetch(() =>
      ++n < 3
        ? { status: 503, body: { error: { code: 503, errors: [{ reason: "backendError" }] } } }
        : fixture("channels.forHandle.singking.json"),
    );
    const sleeps: number[] = [];
    const attempts: number[] = [];
    const c = createYouTubeClient({
      apiKey: KEY,
      fetch: f.fn,
      sleep: async (ms) => void sleeps.push(ms),
      beforeAttempt: (cost) => void attempts.push(cost.units),
    });
    const r = await c.channelsList({ id: "UCwTRjvjVge51X-ILJ4i22ew" });
    expect(r.cost.units).toBe(3);
    expect(attempts).toEqual([1, 1, 1]);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]);
  });

  it("gives up after the bounded number of retries", async () => {
    const f = fakeFetch(() => new TypeError("fetch failed"));
    const err = await client(f.fn, { maxRetries: 2 })
      .channelsList({ id: "x" })
      .catch((e) => e);
    expect(err).toMatchObject({ kind: "transient", reason: "network" });
    expect(f.urls).toHaveLength(3);
  });

  it("times out a hanging request", async () => {
    const hang: FetchLike = (_u, init) =>
      new Promise((_, reject) =>
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)),
      );
    const err = await client(hang, { timeoutMs: 20, maxRetries: 0 })
      .channelsList({ id: "x" })
      .catch((e) => e);
    expect(err).toMatchObject({ kind: "transient", reason: "timeout" });
  });

  it("a refusal from beforeAttempt stops the call before any request", async () => {
    const f = fakeFetch(() => fixture("channels.forHandle.singking.json"));
    const c = createYouTubeClient({
      apiKey: KEY,
      fetch: f.fn,
      beforeAttempt: () => Promise.reject(new Error("budget")),
    });
    await expect(c.channelsList({ id: "x" })).rejects.toThrow("budget");
    expect(f.urls).toHaveLength(0);
  });

  it("never puts the API key in an error message, even if Google echoes it", async () => {
    const log = vi.fn();
    const f = fakeFetch((u) => ({
      status: 400,
      body: {
        error: {
          code: 400,
          message: `Bad request for ${u.toString()} key=${KEY}`,
          errors: [{ reason: "badRequest" }],
        },
      },
    }));
    const err = await client(f.fn)
      .channelsList({ id: "x" })
      .catch((e) => e);
    log(String(err), err.message, JSON.stringify(err), err.stack);
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
    expect(err.message).toContain("[redacted]");
    // ...and the key is only ever sent as the `key` query parameter.
    expect(f.urls[0].searchParams.get("key")).toBe(KEY);
  });

  it("network error messages don't carry the URL", async () => {
    const f = fakeFetch(
      () =>
        new TypeError(`fetch failed for https://www.googleapis.com/youtube/v3/channels?key=${KEY}`),
    );
    const err = await client(f.fn, { maxRetries: 0 })
      .channelsList({ id: "x" })
      .catch((e) => e);
    expect(JSON.stringify({ m: err.message, s: err.stack, c: err.cause })).not.toContain(KEY);
  });
});

describe("helpers", () => {
  it.each([
    ["PT3M53S", 233],
    ["PT1H2M3S", 3723],
    ["PT45S", 45],
    ["PT10M", 600],
    ["P1DT1S", 86401],
    ["P0D", 0],
    ["garbage", null],
  ])("parseIsoDuration(%s) = %s", (iso, s) => {
    expect(parseIsoDuration(iso)).toBe(s);
  });

  it("decodes the entities search.list uses", () => {
    expect(
      decodeHtmlEntities("Rock &amp; Roll &#39;n&#39; &quot;Soul&quot; &lt;3 &#x41; &bogus;"),
    ).toBe(`Rock & Roll 'n' "Soul" <3 A &bogus;`);
  });
});
