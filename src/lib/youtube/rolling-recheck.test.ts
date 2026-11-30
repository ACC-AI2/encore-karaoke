// @vitest-environment node
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createYouTubeClient, type FetchLike } from "./api";
import { callsTonight, localHour, rollingRecheck } from "./rolling-recheck";
import { COUNTER_IDS, QuotaGuard, type VideoRow } from "./sync";
import { MemoryStore } from "./testing";

// ENCORE_TZ for the night window: Auckland (NZDT, UTC+13, in November).
vi.stubEnv("ENCORE_TZ", "Pacific/Auckland");

/** A recorded videos.list answer: dQw4w9WgXcQ, public and embeddable; nothing else. */
const recorded = JSON.parse(
  readFileSync(join(__dirname, "__fixtures__", "videos.mixed-missing.json"), "utf8"),
) as { status: number; body: { items: Record<string, unknown>[] } };

/** videos.list as if every id asked for exists: the recorded item, once per id. */
const echo = (ids: string[]) => ({
  status: 200,
  body: { items: ids.map((id) => ({ ...recorded.body.items[0], id })) },
});

// 03:00 on 30 Nov in Auckland (inside the night window); still 29 Nov for the Pacific
// quota day (06:00 PST), as is DAY.
const NIGHT = new Date("2026-11-29T14:00:00Z");
const DAY = new Date("2026-11-29T23:00:00Z"); // 12:00 on 30 Nov in Auckland

function row(videoId: string, over: Partial<VideoRow> = {}): VideoRow {
  return {
    videoId,
    channelId: "UCuAXFkgsw1L7xaCfnd5JJOw",
    rawTitle: videoId,
    artist: null,
    song: videoId,
    versionTags: [],
    durationSeconds: 200,
    language: "en",
    embeddable: true,
    thumbnailUrl: null,
    source: "sync",
    publishedAt: null,
    lastChecked: "2026-10-01T00:00:00.000Z",
    ...over,
  };
}

function setup(rows: VideoRow[], answer?: (ids: string[]) => { status: number; body: unknown }) {
  let t = NIGHT;
  const store = new MemoryStore(() => t);
  for (const r of rows) store.videos.set(r.videoId, r);
  const asked: string[][] = [];
  const fetch: FetchLike = async (input) => {
    const ids = (new URL(input).searchParams.get("id") ?? "").split(",");
    asked.push(ids);
    const a = answer ? answer(ids) : recorded;
    return new Response(JSON.stringify(a.body), {
      status: a.status,
      headers: { "content-type": "application/json" },
    });
  };
  const guard = new QuotaGuard({ store, budgets: { units: 100 }, now: () => t });
  const api = createYouTubeClient({
    apiKey: "test-key",
    fetch,
    beforeAttempt: guard.beforeAttempt,
  });
  return {
    store,
    guard,
    api,
    asked,
    run: (over: Partial<Parameters<typeof rollingRecheck>[0]> = {}) =>
      rollingRecheck({ store, api, guard, now: () => t, ...over }),
    at(d: Date) {
      t = d;
    },
  };
}

describe("the rolling re-check", () => {
  it("a thirtieth of the catalogue a night, in 50s: about 20 units at 30,000 songs, capped", () => {
    expect(callsTonight(30_000, 30, 40)).toBe(20);
    expect(callsTonight(1_000, 30, 40)).toBe(1);
    expect(callsTonight(0, 30, 40)).toBe(0);
    expect(callsTonight(1_000_000, 30, 40)).toBe(40);
    expect(localHour(NIGHT, "Pacific/Auckland")).toBe(3);
    expect(localHour(NIGHT, "UTC")).toBe(14);
  });

  it("oldest first; missing once: marked, still on; missing the next night: off; library and hidden songs never sent", async () => {
    const t = setup([
      row("dQw4w9WgXcQ", { lastChecked: "2026-09-01T00:00:00.000Z" }),
      row("AAAAAAAAAAA", { lastChecked: null }), // never checked: first
      row("BBBBBBBBBBB", { lastChecked: "2026-11-28T00:00:00.000Z" }),
      row("file:abcdefghijklmnop", { source: "library", lastChecked: null }),
      row("HHHHHHHHHHH", { lastChecked: null }),
      row("OFFOFFOFFOF", { embeddable: false, lastChecked: null }),
    ]);
    t.store.hidden.add("HHHHHHHHHHH");
    const r = await t.run();
    expect(r).toMatchObject({ ran: true, calls: 1, checked: 3, nowUnplayable: 0, missingOnce: 2 });
    expect(t.asked).toEqual([["AAAAAAAAAAA", "dQw4w9WgXcQ", "BBBBBBBBBBB"]]);
    const v = (id: string) => t.store.videos.get(id)!;
    expect(v("dQw4w9WgXcQ")).toMatchObject({ embeddable: true, lastChecked: NIGHT.toISOString() });
    // Gone from YouTube's answer once: still on, marked.
    expect(v("AAAAAAAAAAA").embeddable).toBe(true);
    expect([...t.store.missingSince.keys()].sort()).toEqual(["AAAAAAAAAAA", "BBBBBBBBBBB"]);
    expect(v("file:abcdefghijklmnop")).toMatchObject({ embeddable: true, lastChecked: null });
    expect(v("HHHHHHHHHHH").lastChecked).toBeNull();
    // One unit, counted against the worker's daily budget.
    expect(await t.guard.usageToday("units")).toBe(1);

    // The next night the marked ones come first; still missing: off, marker cleared.
    t.at(new Date(NIGHT.getTime() + 86_400_000));
    const next = await t.run();
    expect(t.asked[1].slice(0, 2)).toEqual(["AAAAAAAAAAA", "BBBBBBBBBBB"]);
    expect(next).toMatchObject({ nowUnplayable: 2, missingOnce: 0 });
    expect([v("AAAAAAAAAAA").embeddable, v("BBBBBBBBBBB").embeddable]).toEqual([false, false]);
    expect(t.store.missingSince.size).toBe(0);
  });

  it("missing once, then found again: the marker clears and the song stays on", async () => {
    const t = setup([row("dQw4w9WgXcQ")]);
    t.store.missingSince.set("dQw4w9WgXcQ", "2026-11-28T20:00:00.000Z");
    await t.run();
    expect(t.store.videos.get("dQw4w9WgXcQ")!.embeddable).toBe(true);
    expect(t.store.missingSince.size).toBe(0);
  });

  it("an answer missing more than half of a batch of 10 or more: nothing written, logged once, the night stops", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => row(`v${String(i).padStart(10, "0")}`));
    const lines: string[] = [];
    const t = setup(rows); // the recorded answer has none of these
    const r = await t.run({ log: (l) => lines.push(l) });
    expect(r).toMatchObject({ reason: "anomaly", checked: 0, nowUnplayable: 0 });
    expect(lines).toEqual([expect.stringMatching(/left out 12 of 12; not believed/)]);
    expect(t.store.missingSince.size).toBe(0);
    expect(rows.every((x) => t.store.videos.get(x.videoId)!.lastChecked === x.lastChecked)).toBe(
      true,
    );
    // A small batch (under 10) is believed: two missing of three are marked.
    const small = setup([row("dQw4w9WgXcQ"), row("AAAAAAAAAAA"), row("BBBBBBBBBBB")]);
    expect((await small.run()).missingOnce).toBe(2);
  });

  it("no longer embeddable, or private: off; a locked row keeps its curated fields", async () => {
    const blocked = structuredClone(recorded);
    (blocked.body.items[0].status as Record<string, unknown>).embeddable = false;
    const t = setup([row("dQw4w9WgXcQ", { song: "Curated Title" })], () => blocked);
    t.store.locked.add("dQw4w9WgXcQ");
    await t.run();
    expect(t.store.videos.get("dQw4w9WgXcQ")).toMatchObject({
      embeddable: false,
      song: "Curated Title",
    });
  });

  it("once a night: the day's slots are shared by every run and worker; outside the window, nothing", async () => {
    const rows = Array.from({ length: 3_000 }, (_, i) => row(`v${String(i).padStart(10, "0")}`));
    const t = setup(rows, echo);
    const first = await t.run();
    expect(first.calls).toBe(2); // ceil(3000/30) = 100 songs = 2 calls
    expect(t.asked.every((ids) => ids.length === 50)).toBe(true);
    expect(new Set(t.asked.flat()).size).toBe(100); // never the same song twice
    const again = await t.run();
    expect(again).toMatchObject({ ran: false, reason: "done_today", calls: 0 });
    expect(t.store.userQuota.get(`2026-11-29|${COUNTER_IDS.rollingRecheck}|resolve`)).toBe(2);
    t.at(DAY);
    expect(await t.run()).toMatchObject({ ran: false, reason: "outside_window" });
    expect(t.asked).toHaveLength(2);
  });

  it("the units budget spent: stops, nothing written for the unsent call", async () => {
    const t = setup([row("dQw4w9WgXcQ")]);
    await t.store.recordUsage("units", 100);
    const r = await t.run();
    expect(r.reason).toBe("quota");
    expect(t.asked).toHaveLength(0);
    expect(t.store.videos.get("dQw4w9WgXcQ")!.lastChecked).toBe("2026-10-01T00:00:00.000Z");
  });
});
