// @vitest-environment node
import { describe, expect, it } from "vitest";
import { createYouTubeClient, type FetchLike } from "./api";
import {
  handleResolveSong,
  handleSearchYouTube,
  LIMITS,
  normalizeQuery,
  readBodyLimited,
  scopedCounterId,
  type RouteDeps,
} from "./handlers";
import { ROUTE_UNITS_STOP } from "./budget";
import { COUNTER_IDS, pacificDay, QuotaGuard } from "./sync";
import { FakeYouTube, makeChannel, MemoryStore, quotaExceededBody, vid } from "./testing";

const NOW = new Date("2026-11-28T10:00:00Z");
const TOKENS: Record<string, string> = {
  "guest-token": "user-guest",
  "other-token": "user-other",
  "outsider-token": "user-outsider",
};

function deps(
  opts: {
    key?: boolean;
    supabase?: boolean;
    searchBudget?: number;
    unitsBudget?: number;
    oembed?: FetchLike;
    fetch?: FetchLike;
  } = {},
) {
  const store = new MemoryStore(() => NOW);
  const yt = new FakeYouTube();
  store.liveParticipants.add("user-guest").add("user-other");
  const guard = new QuotaGuard({
    store,
    now: () => NOW,
    budgets: {
      search: opts.searchBudget ?? LIMITS.searchBucketStop,
      units: opts.unitsBudget ?? ROUTE_UNITS_STOP,
    },
  });
  const api = createYouTubeClient({
    apiKey: "AIzaTEST",
    fetch: opts.fetch ?? yt.fetch,
    beforeAttempt: guard.beforeAttempt,
    sleep: async () => {},
  });
  const logs: string[] = [];
  const d: RouteDeps = {
    store: opts.supabase === false ? null : store,
    verifyToken: opts.supabase === false ? null : async (t) => TOKENS[t] ?? null,
    youtube: opts.key === false ? null : { api, guard },
    oembedFetch: opts.oembed ?? (async () => new Response("Not Found", { status: 404 })),
    now: () => NOW,
    log: (l) => void logs.push(l),
  };
  return { d, store, yt, guard, logs };
}

function post(path: string, body: unknown, token: string | null = "guest-token") {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function json(res: Response) {
  return { status: res.status, body: await res.json() };
}

const searchVideos = [
  { id: vid("Srch", 1), title: "Hello - Adele | Karaoke Version | KaraFun" },
  { id: vid("Srch", 2), title: "Adele - Hello (Karaoke Version)", embeddable: false },
  { id: vid("Srch", 3), title: "Rock & Roll - Someone (Karaoke Version)" },
];

describe("POST /api/search/youtube", () => {
  it("needs a signed-in caller who is in a live room", async () => {
    const { d, yt } = deps();
    expect(
      await json(
        await handleSearchYouTube(post("/api/search/youtube", { query: "hello" }, null), d),
      ),
    ).toMatchObject({ status: 401, body: { error: { code: "not_allowed" } } });
    expect(
      (await handleSearchYouTube(post("/api/search/youtube", { query: "hello" }, "forged"), d))
        .status,
    ).toBe(401);
    expect(
      await json(
        await handleSearchYouTube(
          post("/api/search/youtube", { query: "hello" }, "outsider-token"),
          d,
        ),
      ),
    ).toMatchObject({ status: 403, body: { error: { code: "not_joined" } } });
    expect(yt.calls).toHaveLength(0);
  });

  it("allows 5 live searches per user per day; cached hits are free and not counted", async () => {
    const { d, yt } = deps();
    for (let i = 0; i < 5; i++)
      expect(
        (await handleSearchYouTube(post("/api/search/youtube", { query: `song ${i}` }), d)).status,
      ).toBe(200);
    expect(
      (await handleSearchYouTube(post("/api/search/youtube", { query: "song 0" }), d)).status,
    ).toBe(200); // cached
    expect(
      await json(await handleSearchYouTube(post("/api/search/youtube", { query: "song 6" }), d)),
    ).toMatchObject({ status: 429, body: { error: { code: "quota_exhausted" } } });
    expect(yt.count("search.list")).toBe(5);
    expect(
      (
        await handleSearchYouTube(
          post("/api/search/youtube", { query: "song 6" }, "other-token"),
          d,
        )
      ).status,
    ).toBe(200); // someone else
  });

  it("stops every live search at 90 of the day's 100, even when requests race", async () => {
    const { d, yt, store } = deps();
    await store.recordUsage("search", 88);
    const users = ["a", "b", "c", "d", "e", "f"];
    for (const u of users) {
      TOKENS[`t-${u}`] = `u-${u}`;
      store.liveParticipants.add(`u-${u}`);
    }
    const res = await Promise.all(
      users.map((u, i) =>
        handleSearchYouTube(post("/api/search/youtube", { query: `race ${i}` }, `t-${u}`), d),
      ),
    );
    const statuses = res.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 200)).toHaveLength(2);
    expect(statuses.filter((s) => s === 429)).toHaveLength(4);
    expect(yt.count("search.list")).toBe(2);
  });

  it("never echoes YouTube's error body (it can carry the request URL)", async () => {
    const leaky: FetchLike = async (u) =>
      new Response(
        JSON.stringify({
          error: { code: 400, message: `bad ${u}`, errors: [{ reason: "badRequest" }] },
        }),
        { status: 400 },
      );
    const { d } = deps({ fetch: leaky });
    const r = await handleSearchYouTube(post("/api/search/youtube", { query: "x" }), d);
    const text = await r.text();
    expect(r.status).toBe(502);
    expect(text).not.toMatch(/AIzaTEST|googleapis|key=/);
    expect(JSON.parse(text)).toEqual({
      error: { code: "youtube_unavailable", message: "YouTube is not answering right now" },
    });
  });

  it("validates input", async () => {
    const { d } = deps();
    for (const body of [
      {},
      { query: "" },
      { query: "x".repeat(101) },
      { query: "hi", language: "fr" },
      { query: "hi", limit: 0 },
      "not json",
    ]) {
      const r = await json(await handleSearchYouTube(post("/api/search/youtube", body), d));
      expect(r.status, JSON.stringify(body)).toBe(400);
      expect(r.body.error.code).toBe("unknown");
    }
  });

  it("one search.list + one videos.list, saved to the catalogue as source 'search', returns Song[]", async () => {
    const { d, yt, store } = deps();
    yt.searchResults.set("adele hello karaoke", searchVideos);
    const r = await json(
      await handleSearchYouTube(post("/api/search/youtube", { query: "adele hello" }), d),
    );
    expect(r.status).toBe(200);
    expect(r.body.map((s: { videoId: string }) => s.videoId)).toEqual([
      vid("Srch", 1),
      vid("Srch", 3),
    ]); // non-embeddable hidden
    expect(r.body[0]).toMatchObject({
      song: "Hello",
      artist: "Adele",
      source: "search",
      channelTitle: "Some Karaoke",
      starredChannel: false,
      durationSeconds: 210,
    });
    expect(r.body[1].rawTitle).toBe("Rock & Roll - Someone (Karaoke Version)"); // entities decoded
    expect([yt.count("search.list"), yt.count("videos.list")]).toEqual([1, 1]);
    expect(store.usageOn(pacificDay(NOW), "search")).toBe(1);
    expect(store.usageOn(pacificDay(NOW), "units")).toBe(1);
    expect(store.videos.get(vid("Srch", 2))?.embeddable).toBe(false); // stored, so never fetched again
    expect(store.channels.get("UCsearchresultchannel0001")).toMatchObject({
      starred: false,
      title: "Some Karaoke",
    });
  });

  it("never spends quota on the same normalised query twice", async () => {
    const { d, yt, store } = deps();
    yt.searchResults.set("adele hello karaoke", searchVideos);
    await handleSearchYouTube(post("/api/search/youtube", { query: "adele hello" }), d);
    const again = await json(
      await handleSearchYouTube(
        post("/api/search/youtube", { query: "  ADELE, Hello karaoke! " }),
        d,
      ),
    );
    expect(again.status).toBe(200);
    expect(again.body).toHaveLength(2);
    expect(yt.count("search.list")).toBe(1);
    expect(store.usageOn(pacificDay(NOW), "search")).toBe(1);
  });

  it("adds คาราโอเกะ for Thai queries and asks for Thai relevance", async () => {
    const { d, yt } = deps();
    await handleSearchYouTube(post("/api/search/youtube", { query: "ใจสั่งมา", language: "th" }), d);
    const p = yt.calls.find((c) => c.method === "search.list")!.params;
    expect([p.q, p.relevanceLanguage, p.type, p.videoEmbeddable]).toEqual([
      "ใจสั่งมา คาราโอเกะ",
      "th",
      "video",
      "true",
    ]);
  });

  it("asks for Indonesian relevance with 'id', none for 'other', and saves each filter apart", async () => {
    const { d, yt, store } = deps();
    await handleSearchYouTube(
      post("/api/search/youtube", { query: "kangen dewa", language: "id" }),
      d,
    );
    await handleSearchYouTube(
      post("/api/search/youtube", { query: "kangen dewa", language: "other" }),
      d,
    );
    const searches = yt.calls.filter((c) => c.method === "search.list").map((c) => c.params);
    expect(searches.map((p) => [p.q, p.relevanceLanguage])).toEqual([
      ["kangen dewa karaoke", "id"],
      ["kangen dewa karaoke", undefined],
    ]);
    expect(await store.getSearchFallback("kangen dewa", "id")).not.toBeNull();
  });

  it("maps a spent search bucket to quota_exhausted without calling YouTube", async () => {
    const { d, yt } = deps({ searchBudget: 0 });
    const r = await json(
      await handleSearchYouTube(post("/api/search/youtube", { query: "adele" }), d),
    );
    expect(r).toMatchObject({ status: 429, body: { error: { code: "quota_exhausted" } } });
    expect(yt.calls).toHaveLength(0);
  });

  it("maps Google's quotaExceeded to quota_exhausted and stops asking for the rest of the day", async () => {
    let n = 0;
    const fetch: FetchLike = async () => (
      n++,
      new Response(JSON.stringify(quotaExceededBody), { status: 403 })
    );
    const { d, store } = deps({ fetch });
    expect((await handleSearchYouTube(post("/api/search/youtube", { query: "a" }), d)).status).toBe(
      429,
    );
    expect((await handleSearchYouTube(post("/api/search/youtube", { query: "b" }), d)).status).toBe(
      429,
    );
    expect(n).toBe(1);
    // The pause is checked before the user's counter, so the second try cost them nothing.
    expect(store.userQuota.get(`${pacificDay(NOW)}|user-guest|search`)).toBe(1);
  });

  it("keeps the paid-for results when videos.list fails after the search", async () => {
    const yt = new FakeYouTube();
    yt.searchResults.set("adele karaoke", searchVideos.slice(0, 1));
    const fetch: FetchLike = async (u, i) =>
      u.includes("/videos?") ? new Response("{}", { status: 503 }) : yt.fetch(u, i);
    const { d, store } = deps({ fetch });
    const r = await json(
      await handleSearchYouTube(post("/api/search/youtube", { query: "adele" }), d),
    );
    expect(r.status).toBe(200);
    expect(r.body[0]).toMatchObject({ videoId: vid("Srch", 1), durationSeconds: null });
    expect(store.fallbacks.size).toBe(1);
  });

  it("youtube_unavailable without a key (cache still served); not_configured without Supabase", async () => {
    const { d, store } = deps({ key: false });
    expect(
      await json(await handleSearchYouTube(post("/api/search/youtube", { query: "adele" }), d)),
    ).toMatchObject({
      status: 503,
      // Exactly the message the phone recognises (src/lib/room/errors.ts): it then stops
      // offering "Search YouTube" and says plainly it isn't set up.
      body: { error: { code: "youtube_unavailable", message: "YouTube search is not set up" } },
    });
    await store.upsertVideos(
      [
        {
          videoId: vid("C", 1),
          channelId: null,
          rawTitle: "x",
          artist: null,
          song: "x",
          versionTags: [],
          durationSeconds: 1,
          language: "en",
          embeddable: true,
          thumbnailUrl: null,
          source: "search",
          publishedAt: null,
          lastChecked: null,
        },
      ],
      "replace",
    );
    await store.saveSearchFallback("adele", "any", [vid("C", 1)]);
    expect(
      (await handleSearchYouTube(post("/api/search/youtube", { query: "adele" }), d)).status,
    ).toBe(200);
    const none = deps({ supabase: false });
    expect(
      await json(
        await handleSearchYouTube(post("/api/search/youtube", { query: "adele" }), none.d),
      ),
    ).toMatchObject({ status: 503, body: { error: { code: "not_configured" } } });
  });

  it("normalises queries for the cache key", () => {
    expect(normalizeQuery("  ADELE,  Hello!! Karaoke ")).toBe("adele hello");
    expect(normalizeQuery("ใจสั่งมา คาราโอเกะ")).toBe("ใจสั่งมา");
    expect(normalizeQuery("Karaoke")).toBe("karaoke");
    expect(normalizeQuery("Ｈｅｌｌｏ")).toBe("hello");
  });
});

describe("body limits", () => {
  it("rejects a declared Content-Length over the limit before reading", async () => {
    const { d } = deps();
    let pulled = 0;
    const body = new ReadableStream({
      pull: (c) => {
        pulled++;
        c.enqueue(new TextEncoder().encode("{"));
      },
    });
    const req = new Request("http://localhost/api/search/youtube", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-length": "20000",
        authorization: "Bearer guest-token",
      },
      body,
      duplex: "half",
    } as RequestInit);
    expect(await json(await handleSearchYouTube(req, d))).toMatchObject({ status: 413 });
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("stops reading a stream as soon as it passes 10,000 bytes", async () => {
    let sent = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 4096;
        c.enqueue(new Uint8Array(4096).fill(32));
      },
      cancel() {
        cancelled = true;
      },
    });
    const req = new Request("http://localhost/x", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit);
    await expect(readBodyLimited(req, 10_000)).rejects.toMatchObject({ status: 413 });
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(4096 * 4);
  });

  it("reads a small body, multi-byte text intact", async () => {
    const req = new Request("http://localhost/x", {
      method: "POST",
      body: JSON.stringify({ query: "ใจสั่งมา" }),
    });
    expect(JSON.parse(await readBodyLimited(req, 10_000))).toEqual({ query: "ใจสั่งมา" });
  });
});

describe("POST /api/songs/resolve", () => {
  const oembedOk: FetchLike = async () =>
    new Response(
      JSON.stringify({ title: "A - B (Karaoke Version)", author_name: "Zoom Karaoke Official" }),
      { status: 200 },
    );
  const day = pacificDay(NOW);

  it("a known hidden video is song_not_found and a known unplayable one not_embeddable, with no YouTube call", async () => {
    const { d, yt, store } = deps({ oembed: oembedOk });
    const c = makeChannel("Hid", 2);
    yt.addChannel(c);
    for (const v of c.videos)
      await handleResolveSong(post("/api/songs/resolve", { input: v.id }), d);
    store.hidden.add(c.videos[0].id);
    await store.setVideoAvailability([
      { videoId: c.videos[1].id, embeddable: false, lastChecked: NOW.toISOString() },
    ]);
    yt.calls.length = 0;
    const oembedCalls = store.userQuota.get(`${day}|${COUNTER_IDS.oembedResolves}|resolve`);
    expect(
      await json(await handleResolveSong(post("/api/songs/resolve", { input: c.videos[0].id }), d)),
    ).toMatchObject({ status: 404, body: { error: { code: "song_not_found" } } });
    expect(
      await json(await handleResolveSong(post("/api/songs/resolve", { input: c.videos[1].id }), d)),
    ).toMatchObject({ status: 422, body: { error: { code: "not_embeddable" } } });
    expect(yt.calls).toHaveLength(0);
    expect(store.userQuota.get(`${day}|${COUNTER_IDS.oembedResolves}|resolve`)).toBe(oembedCalls);
    expect(store.usageOn(day, "units")).toBe(2); // only the first two lookups
  });

  it("stops key-backed lookups at 300 a day across all users, then uses oEmbed", async () => {
    const { d, yt, store } = deps({ oembed: oembedOk });
    store.userQuota.set(`${day}|${COUNTER_IDS.keyResolves}|resolve`, LIMITS.keyResolvesPerDay);
    const r = await handleResolveSong(post("/api/songs/resolve", { input: vid("Glob", 1) }), d);
    expect(r.status).toBe(200);
    expect(yt.calls).toHaveLength(0);
    expect(store.videos.get(vid("Glob", 1))?.durationSeconds).toBeNull();
  });

  it("stops key-backed lookups when the day's units reach the routes' stop (6,000), then uses oEmbed", async () => {
    const { d, yt, store } = deps({ oembed: oembedOk });
    expect(ROUTE_UNITS_STOP).toBe(6000);
    await store.recordUsage("units", 6000); // the worker's sync, say
    const r = await handleResolveSong(post("/api/songs/resolve", { input: vid("Stop", 1) }), d);
    expect(r.status).toBe(200);
    expect(yt.calls).toHaveLength(0);
    expect(store.usageOn(day, "units")).toBe(6000);
    // ...and the guard now stays paused, so the next caller doesn't even count against the caps.
    await handleResolveSong(post("/api/songs/resolve", { input: vid("Stop", 2) }), d);
    expect(store.userQuota.get(`${day}|${COUNTER_IDS.keyResolves}|resolve`)).toBe(1);
  });

  it("caps keyless oEmbed resolves at 30 per user and 500 overall per day", async () => {
    const { d, store } = deps({ key: false, oembed: oembedOk });
    for (let i = 0; i < 30; i++)
      expect(
        (await handleResolveSong(post("/api/songs/resolve", { input: vid("Oem", i) }), d)).status,
      ).toBe(200);
    expect(
      await json(await handleResolveSong(post("/api/songs/resolve", { input: vid("Oem", 30) }), d)),
    ).toMatchObject({ status: 429, body: { error: { code: "quota_exhausted" } } });
    expect(store.videos.has(vid("Oem", 30))).toBe(false);
    // Known videos stay free past the cap.
    expect(
      (await handleResolveSong(post("/api/songs/resolve", { input: vid("Oem", 0) }), d)).status,
    ).toBe(200);
    // Someone else is fine until the global 500.
    expect(
      (
        await handleResolveSong(
          post("/api/songs/resolve", { input: vid("Oem", 31) }, "other-token"),
          d,
        )
      ).status,
    ).toBe(200);
    store.userQuota.set(
      `${day}|${COUNTER_IDS.oembedResolves}|resolve`,
      LIMITS.oembedResolvesPerDay,
    );
    expect(
      (
        await handleResolveSong(
          post("/api/songs/resolve", { input: vid("Oem", 32) }, "other-token"),
          d,
        )
      ).status,
    ).toBe(429);
  });

  it("derives a stable per-user counter id that can't be a real (v4) user id", async () => {
    const a = await scopedCounterId("oembed", "user-guest");
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-0[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(await scopedCounterId("oembed", "user-guest")).toBe(a);
    expect(await scopedCounterId("oembed", "user-other")).not.toBe(a);
    expect(await scopedCounterId("other", "user-guest")).not.toBe(a);
  });

  it("needs a participant of a live room", async () => {
    const { d } = deps();
    expect(
      (
        await handleResolveSong(
          post("/api/songs/resolve", { input: vid("A", 1) }, "outsider-token"),
          d,
        )
      ).status,
    ).toBe(403);
  });

  it("spends units for at most 30 lookups per user per day, then uses keyless oEmbed", async () => {
    const oembed: FetchLike = async () =>
      new Response(
        JSON.stringify({ title: "A - B (Karaoke Version)", author_name: "Zoom Karaoke Official" }),
        { status: 200 },
      );
    const { d, yt, store } = deps({ oembed });
    const c = makeChannel("Cap", 32);
    yt.addChannel(c);
    for (let i = 0; i < 32; i++)
      expect(
        (await handleResolveSong(post("/api/songs/resolve", { input: c.videos[i].id }), d)).status,
      ).toBe(200);
    expect(yt.count("videos.list")).toBe(30);
    expect(store.usageOn(pacificDay(NOW), "units")).toBe(30);
    expect(store.videos.get(c.videos[31].id)?.durationSeconds).toBeNull(); // came from oEmbed
    // Known videos stay free, even past the cap.
    expect(
      (await handleResolveSong(post("/api/songs/resolve", { input: c.videos[0].id }), d)).status,
    ).toBe(200);
    expect(yt.count("videos.list")).toBe(30);
  });

  it("rejects input that isn't a YouTube link", async () => {
    const { d } = deps();
    expect(
      await json(
        await handleResolveSong(post("/api/songs/resolve", { input: "https://example.com/x" }), d),
      ),
    ).toMatchObject({ status: 400, body: { error: { code: "song_not_found" } } });
  });

  it("returns a catalogue row without any API call when it is already known", async () => {
    const { d, yt, store } = deps();
    const c = makeChannel("Kno", 1);
    yt.addChannel(c);
    await handleResolveSong(
      post("/api/songs/resolve", { input: `https://youtu.be/${c.videos[0].id}` }),
      d,
    );
    yt.calls.length = 0;
    const r = await json(
      await handleResolveSong(post("/api/songs/resolve", { input: c.videos[0].id }), d),
    );
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ videoId: c.videos[0].id, source: "link" });
    expect(yt.calls).toHaveLength(0);
    expect(store.usageOn(pacificDay(NOW), "units")).toBe(1);
  });

  it("with a key: videos.list (1 unit), saves source 'link' with duration", async () => {
    const { d, yt, store } = deps();
    yt.addChannel({
      id: "UCbqcG1rdt9LMwOJN4PyGTKg",
      title: "KaraFun Karaoke",
      handle: "@karafun",
      videos: [
        {
          id: "1XZf5rOJQfI",
          title: "Let It Snow - Jessie J | Karaoke Version | KaraFun",
          durationIso: "PT2M41S",
        },
      ],
    });
    const r = await json(
      await handleResolveSong(
        post("/api/songs/resolve", { input: "https://www.youtube.com/watch?v=1XZf5rOJQfI&t=3s" }),
        d,
      ),
    );
    expect(r.body).toMatchObject({
      song: "Let It Snow",
      artist: "Jessie J",
      source: "link",
      durationSeconds: 161,
      channelTitle: "KaraFun Karaoke",
    });
    expect(store.videos.get("1XZf5rOJQfI")?.source).toBe("link");
  });

  it("not_embeddable and song_not_found from videos.list", async () => {
    const { d, yt } = deps();
    yt.addChannel(makeChannel("Emb", 1, { videoFor: () => ({ embeddable: false }) }));
    expect(
      await json(await handleResolveSong(post("/api/songs/resolve", { input: vid("Emb", 0) }), d)),
    ).toMatchObject({ status: 422, body: { error: { code: "not_embeddable" } } });
    // ...and the second time it comes from the catalogue, still refused.
    expect(
      (await handleResolveSong(post("/api/songs/resolve", { input: vid("Emb", 0) }), d)).status,
    ).toBe(422);
    expect(
      await json(await handleResolveSong(post("/api/songs/resolve", { input: "AAAAAAAAAAA" }), d)),
    ).toMatchObject({ status: 404, body: { error: { code: "song_not_found" } } });
  });

  it("without a key: oEmbed, keyless", async () => {
    const oembed: FetchLike = async (u) =>
      new URL(u).searchParams.get("url")!.endsWith("Ge9v4GQqu2k")
        ? new Response(
            JSON.stringify({
              title: "คาราโอเกะ Cosplay (Cos-Play) - The Mousses [ Original Karaoke ]",
              author_name: "GMM Karaoke",
              author_url: "https://www.youtube.com/@gmmkaraoke",
              thumbnail_url: "https://i.ytimg.com/vi/Ge9v4GQqu2k/hqdefault.jpg",
            }),
            { status: 200 },
          )
        : new Response("Unauthorized", { status: 401 });
    const { d, store } = deps({ key: false, oembed });
    const r = await json(
      await handleResolveSong(
        post("/api/songs/resolve", { input: "https://youtube.com/shorts/Ge9v4GQqu2k" }),
        d,
      ),
    );
    expect(r.body).toMatchObject({
      song: "Cosplay",
      artist: "The Mousses",
      language: "th",
      source: "link",
      durationSeconds: null,
    });
    expect(store.videos.get("Ge9v4GQqu2k")).toMatchObject({ channelId: null, embeddable: true });
    expect(
      (await handleResolveSong(post("/api/songs/resolve", { input: "-_jNgfwKBDA" }), d)).status,
    ).toBe(422);
  });

  it("falls back to oEmbed when the units budget is spent", async () => {
    const oembed: FetchLike = async () =>
      new Response(
        JSON.stringify({ title: "A - B (Karaoke Version)", author_name: "Zoom Karaoke Official" }),
        { status: 200 },
      );
    const { d, guard, yt } = deps({ oembed });
    guard.budgets.units = 0;
    const r = await handleResolveSong(post("/api/songs/resolve", { input: vid("Any", 1) }), d);
    expect(r.status).toBe(200);
    expect(yt.calls).toHaveLength(0);
  });
});
