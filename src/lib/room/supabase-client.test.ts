// @vitest-environment node
// The Supabase RoomClient against a fake Supabase client (rpc, channel,
// removeChannel, realtime.setAuth): no network. The real project is covered by
// supabase-client.integration.test.ts (`pnpm test:integration`).
import type { SupabaseClient } from "@supabase/supabase-js";
import { getTheme } from "../../themes";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSupabaseRoomClient, type RoomEnvironment } from "./supabase-client";
import type { ConnectionState, Reaction, RoomError, RoomListener, RoomSnapshot } from "./types";

// ---------------------------------------------------------------------------
// Fakes

type RpcAnswer = { data: unknown; error: unknown; status: number };
type Status = "SUBSCRIBED" | "CLOSED" | "CHANNEL_ERROR" | "TIMED_OUT";

class FakeChannel {
  bindings: { table: string; filter: string }[] = [];
  events: string[] = [];
  callbacks: ((payload?: unknown) => void)[] = [];
  statusCb: ((s: Status, e?: Error) => void) | null = null;
  removed = false;
  constructor(
    public topic: string,
    public opts: unknown,
  ) {}
  on(
    _type: string,
    filter: { table: string; filter: string; event?: string },
    cb: (payload?: unknown) => void,
  ) {
    this.bindings.push({ table: filter.table, filter: filter.filter });
    this.events.push(filter.event ?? "*");
    this.callbacks.push(cb);
    return this;
  }
  subscribe(cb: (s: Status, e?: Error) => void) {
    this.statusCb = cb;
    return this;
  }
  status(s: Status, e?: Error) {
    this.statusCb?.(s, e);
  }
  emit(table: string, payload?: unknown) {
    const i = this.bindings.findIndex((b) => b.table === table);
    this.callbacks[i](payload);
  }
}

function fakeSupabase(answer: (fn: string, args: Record<string, unknown>) => Promise<RpcAnswer>) {
  const channels: FakeChannel[] = [];
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const supabase = {
    rpc: (fn: string, args: Record<string, unknown>) => {
      calls.push({ fn, args });
      return answer(fn, args);
    },
    channel: (topic: string, opts: unknown) => {
      const ch = new FakeChannel(topic, opts);
      channels.push(ch);
      return ch;
    },
    removeChannel: async (ch: FakeChannel) => {
      ch.removed = true;
      ch.statusCb?.("CLOSED");
      return "ok";
    },
    realtime: { setAuth: async () => {} },
  };
  return { supabase: supabase as unknown as SupabaseClient, channels, calls };
}

function fakeEnv() {
  const handlers = {
    online: new Set<() => void>(),
    offline: new Set<() => void>(),
    visible: new Set<() => void>(),
  };
  let online = true;
  const env: RoomEnvironment = {
    isOnline: () => online,
    isVisible: () => true,
    on(event, fn) {
      handlers[event].add(fn);
      return () => handlers[event].delete(fn);
    },
  };
  return {
    env,
    handlers,
    goOffline() {
      online = false;
      handlers.offline.forEach((f) => f());
    },
    goOnline() {
      online = true;
      handlers.online.forEach((f) => f());
    },
    becomeVisible() {
      handlers.visible.forEach((f) => f());
    },
    listenerCount: () => handlers.online.size + handlers.offline.size + handlers.visible.size,
  };
}

const ROOM = "11111111-1111-4111-8111-111111111111";
const NEW_ITEM = "33333333-3333-4333-8333-333333333333";
const ME = {
  id: "p1",
  room_id: ROOM,
  user_id: "u1",
  display_name: "TV",
  avatar: "tv",
  colour: "#ffffff",
  role: "tv",
  joined_at: "2026-11-28T10:00:00Z",
};

function snapshot(nonce: number, status: "lobby" | "open" | "ended" = "open"): RoomSnapshot {
  const me = {
    id: "p1",
    roomId: ROOM,
    userId: "u1",
    displayName: "TV",
    avatar: "tv",
    colour: "#ffffff",
    role: "tv" as const,
  };
  return {
    room: {
      id: ROOM,
      code: "ABCD",
      themeId: "christmas",
      status,
      locked: false,
      currentItemId: null,
      playback: "idle",
      restartNonce: nonce,
      hostKeyRotatedAt: null,
    },
    me,
    participants: [me],
    queue: [],
    history: [],
  };
}

const ok = (data: unknown): RpcAnswer => ({ data, error: null, status: 200 });
const raised = (message: string): RpcAnswer => ({
  data: null,
  error: { code: "P0001", message, details: null, hint: null },
  status: 400,
});
const dropped = (): RpcAnswer => ({
  data: null,
  error: { code: "", message: "TypeError: fetch failed", details: "", hint: "" },
  status: 0,
});

function recorder() {
  const snapshots: RoomSnapshot[] = [];
  const states: ConnectionState[] = [];
  const errors: RoomError[] = [];
  const listener: RoomListener = {
    onSnapshot: (s) => snapshots.push(s),
    onConnection: (s) => states.push(s),
    onError: (e) => errors.push(e),
  };
  return { listener, snapshots, states, errors };
}

/** Let every pending promise chain settle (real timers only). */
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(
  answer?: (fn: string, args: Record<string, unknown>) => Promise<RpcAnswer>,
  opts: { log?: (line: string) => void } = {},
) {
  let nonce = 0;
  const fake = fakeSupabase(
    answer ??
      (async (fn) => {
        if (fn === "get_membership") return ok([ME]);
        if (fn === "room_snapshot") return ok(snapshot(nonce++));
        if (fn === "add_to_queue") return ok([{ id: NEW_ITEM }]);
        return ok(null);
      }),
  );
  const env = fakeEnv();
  const ensureSession = vi.fn(async () => ({ access_token: "token-1" }));
  const fetchFn = vi.fn<typeof fetch>();
  const client = createSupabaseRoomClient({
    supabase: fake.supabase,
    ensureSession,
    environment: env.env,
    debounceMs: 0,
    pollIntervalMs: 0,
    apiBaseUrl: "http://app.test",
    fetch: fetchFn,
    log: opts.log ?? (() => {}),
  });
  return { ...fake, env, client, ensureSession, fetchFn };
}

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------

describe("open()", () => {
  it("resolves the room, delivers a snapshot, subscribes to the three tables, then goes live", async () => {
    const t = setup();
    const r = recorder();
    const sub = t.client.open("abcd", r.listener);
    await flush();

    expect(t.calls[0]).toEqual({ fn: "get_membership", args: { p_code: "abcd" } });
    expect(t.calls[1]).toEqual({ fn: "room_snapshot", args: { p_room_id: ROOM } });
    expect(r.snapshots).toHaveLength(1);
    expect(t.channels).toHaveLength(1);
    expect(t.channels[0].bindings).toEqual([
      { table: "rooms", filter: `id=eq.${ROOM}` },
      { table: "queue_items", filter: `room_id=eq.${ROOM}` },
      { table: "participants", filter: `room_id=eq.${ROOM}` },
    ]);
    expect(t.channels[0].opts).toEqual({ config: { postgres_changes_options: { wait: true } } });
    expect(r.states).toEqual([]); // still connecting: the channel hasn't joined

    t.channels[0].status("SUBSCRIBED");
    await flush();
    expect(r.states).toEqual(["live"]);
    // A (re)subscribe refetches, to cover the gap before the subscription.
    expect(t.calls.filter((c) => c.fn === "room_snapshot")).toHaveLength(2);
    sub.close();
  });

  it("refetches on events, coalescing a burst into one follow-up fetch, in order", async () => {
    const pending: ((a: RpcAnswer) => void)[] = [];
    let nonce = 0;
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") {
        const mine = nonce++;
        return new Promise<RpcAnswer>((res) => pending.push(() => res(ok(snapshot(mine)))));
      }
      return ok(null);
    });
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    pending.shift()!(ok(null)); // initial fetch
    await flush();
    expect(r.snapshots.map((s) => s.room.restartNonce)).toEqual([0]);

    const ch = t.channels[0];
    ch.emit("queue_items"); // starts fetch 1
    await flush();
    ch.emit("rooms");
    ch.emit("participants");
    ch.emit("queue_items"); // all three collapse into one queued fetch
    await flush();
    expect(pending).toHaveLength(1);
    pending.shift()!(ok(null));
    await flush();
    expect(pending).toHaveLength(1); // the single follow-up
    pending.shift()!(ok(null));
    await flush();
    expect(pending).toHaveLength(0);
    expect(r.snapshots.map((s) => s.room.restartNonce)).toEqual([0, 1, 2]);
    sub.close();
  });

  it("does not deliver an identical snapshot twice", async () => {
    const t = setup(async (fn) =>
      fn === "get_membership" ? ok([ME]) : fn === "room_snapshot" ? ok(snapshot(7)) : ok(null),
    );
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].emit("rooms");
    await flush();
    expect(r.snapshots).toHaveLength(1);
    sub.close();
  });

  it("not joined is fatal: onError, and no channel", async () => {
    const t = setup(async (fn) => (fn === "get_membership" ? ok([]) : ok(null)));
    const r = recorder();
    t.client.open("ABCD", r.listener);
    await flush();
    expect(r.errors.map((e) => e.code)).toEqual(["not_joined"]);
    expect(t.channels).toHaveLength(0);
    expect(r.snapshots).toHaveLength(0);
  });

  it("a snapshot refusing not_joined later is fatal too", async () => {
    let first = true;
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") {
        if (first) {
          first = false;
          return ok(snapshot(0));
        }
        return raised("not_joined");
      }
      return ok(null);
    });
    const r = recorder();
    t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].emit("participants");
    await flush();
    expect(r.errors.map((e) => e.code)).toEqual(["not_joined"]);
    expect(t.channels[0].removed).toBe(true);
  });

  it("an ended room is not an error: the final snapshot arrives and the subscription goes quiet", async () => {
    let n = 0;
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(n++, n > 1 ? "ended" : "open"));
      return ok(null);
    });
    const r = recorder();
    t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].status("SUBSCRIBED");
    await flush();
    expect(r.snapshots.at(-1)?.room.status).toBe("ended");
    expect(r.errors).toEqual([]);
    expect(t.channels[0].removed).toBe(true);
    const fetches = t.calls.filter((c) => c.fn === "room_snapshot").length;
    t.env.becomeVisible();
    t.env.goOnline();
    await flush();
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(fetches);
  });

  it("close() before the room resolves (strict mode) leaves nothing behind", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = setup(async (fn) => {
      if (fn === "get_membership") {
        await gate;
        return ok([ME]);
      }
      return fn === "room_snapshot" ? ok(snapshot(0)) : ok(null);
    });
    const r1 = recorder();
    const first = t.client.open("ABCD", r1.listener);
    await flush();
    first.close();
    const r2 = recorder();
    const second = t.client.open("ABCD", r2.listener);
    release();
    await flush();
    expect(t.channels).toHaveLength(1); // only the second mount subscribed
    expect(r1.snapshots).toHaveLength(0);
    expect(r2.snapshots).toHaveLength(1);
    second.close();
    await flush();
    expect(t.channels[0].removed).toBe(true);
    expect(t.env.listenerCount()).toBe(0);
  });

  it("rebuilds a channel that closed under it, then refetches and returns to live", async () => {
    vi.useFakeTimers();
    const t = setup();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await vi.advanceTimersByTimeAsync(0);
    t.channels[0].status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    expect(r.states).toEqual(["live"]);

    t.channels[0].status("CLOSED"); // server dropped it
    await vi.advanceTimersByTimeAsync(0);
    expect(r.states).toEqual(["live", "reconnecting"]);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(t.channels).toHaveLength(2);
    const before = t.calls.filter((c) => c.fn === "room_snapshot").length;
    t.channels[1].status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(before + 1);
    expect(r.states).toEqual(["live", "reconnecting", "live"]);
    sub.close();
  });

  it("the watchdog rebuilds a channel stuck in CHANNEL_ERROR", async () => {
    vi.useFakeTimers();
    const t = setup();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await vi.advanceTimersByTimeAsync(0);
    t.channels[0].status("CHANNEL_ERROR");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(t.channels).toHaveLength(2);
    expect(t.channels[0].removed).toBe(true);
    sub.close();
  });

  it("reports offline from the environment, and refetches when back online", async () => {
    const t = setup();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].status("SUBSCRIBED");
    await flush();
    t.env.goOffline();
    expect(r.states).toEqual(["live", "offline"]);
    const before = t.calls.filter((c) => c.fn === "room_snapshot").length;
    t.env.goOnline();
    await flush();
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(before + 1);
    expect(r.states).toEqual(["live", "offline", "live"]);
    sub.close();
  });

  it("refetches when the tab becomes visible", async () => {
    const t = setup();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    const before = t.calls.filter((c) => c.fn === "room_snapshot").length;
    t.env.becomeVisible();
    await flush();
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(before + 1);
    sub.close();
  });

  it("a failed refetch shows reconnecting and retries", async () => {
    vi.useFakeTimers();
    let fail = false;
    let n = 0;
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return fail ? dropped() : ok(snapshot(n++));
      return ok(null);
    });
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await vi.advanceTimersByTimeAsync(0);
    t.channels[0].status("SUBSCRIBED");
    await vi.advanceTimersByTimeAsync(0);
    fail = true;
    t.channels[0].emit("rooms");
    await vi.advanceTimersByTimeAsync(0);
    expect(r.states.at(-1)).toBe("reconnecting");
    fail = false;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(r.states.at(-1)).toBe("live");
    expect(r.errors).toEqual([]);
    sub.close();
  });

  it("network trouble while resolving the room is retried, not fatal", async () => {
    vi.useFakeTimers();
    let tries = 0;
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ++tries < 3 ? dropped() : ok([ME]);
      return fn === "room_snapshot" ? ok(snapshot(0)) : ok(null);
    });
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(r.errors).toEqual([]);
    expect(r.snapshots).toHaveLength(1);
    sub.close();
  });

  it("polls as a safety net", async () => {
    vi.useFakeTimers();
    const fake = fakeSupabase(async (fn) =>
      fn === "get_membership" ? ok([ME]) : fn === "room_snapshot" ? ok(snapshot(0)) : ok(null),
    );
    const client = createSupabaseRoomClient({
      supabase: fake.supabase,
      ensureSession: async () => ({ access_token: "t" }),
      environment: fakeEnv().env,
      debounceMs: 0,
      pollIntervalMs: 20_000,
      log: () => {},
    });
    const sub = client.open("ABCD", recorder().listener);
    await vi.advanceTimersByTimeAsync(0);
    const count = () => fake.calls.filter((c) => c.fn === "room_snapshot").length;
    const before = count();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count()).toBe(before + 3);
    sub.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(count()).toBe(before + 3);
  });
});

describe("actions", () => {
  it("map to their RPCs with the room id, then refetch", async () => {
    const t = setup();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    t.calls.length = 0;
    const a = sub.actions;
    await a.addToQueue("dQw4w9WgXcQ");
    await a.removeFromQueue("i1");
    await a.moveInQueue("i1", null);
    await a.setPlayback("paused");
    await a.restartSong();
    await a.skipSong("i2");
    await a.skipSong();
    await a.setLocked(true);
    await a.setTheme("new-year");
    await a.openRoom();
    await a.advanceQueue(null, "done");
    await a.advanceQueue("i3", "failed", { allowMidnightSong: false });
    await a.advanceQueue("i3", "done", { allowMidnightSong: true });
    await a.endRoom();
    await flush();
    const writes = t.calls.filter((c) => c.fn !== "room_snapshot");
    expect(writes).toEqual([
      { fn: "add_to_queue", args: { p_room_id: ROOM, p_video_id: "dQw4w9WgXcQ" } },
      { fn: "remove_queue_item", args: { p_item_id: "i1" } },
      { fn: "move_queue_item", args: { p_item_id: "i1", p_before_item_id: null } },
      { fn: "set_playback", args: { p_room_id: ROOM, p_state: "paused" } },
      { fn: "restart_song", args: { p_room_id: ROOM } },
      { fn: "skip_song", args: { p_room_id: ROOM, p_expected_item_id: "i2" } },
      { fn: "skip_song", args: { p_room_id: ROOM, p_expected_item_id: null } },
      { fn: "set_locked", args: { p_room_id: ROOM, p_locked: true } },
      { fn: "set_theme", args: { p_room_id: ROOM, p_theme_id: "new-year" } },
      { fn: "open_room", args: { p_room_id: ROOM } },
      {
        fn: "advance_queue",
        args: { p_room_id: ROOM, p_expected_item_id: null, p_outcome: "done" },
      },
      // The 0016 flag only when true, so other calls work on a database before 0016.
      {
        fn: "advance_queue",
        args: { p_room_id: ROOM, p_expected_item_id: "i3", p_outcome: "failed" },
      },
      {
        fn: "advance_queue",
        args: {
          p_room_id: ROOM,
          p_expected_item_id: "i3",
          p_outcome: "done",
          p_allow_midnight_song: true,
        },
      },
      { fn: "end_room", args: { p_room_id: ROOM } },
    ]);
    expect(t.calls.some((c) => c.fn === "room_snapshot")).toBe(true);
    sub.close();
  });

  it("reject with the raised code", async () => {
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "add_to_queue") return raised("queue_full");
      return ok(null);
    });
    const sub = t.client.open("ABCD", recorder().listener);
    await expect(sub.actions.addToQueue("x")).rejects.toMatchObject({ code: "queue_full" });
    sub.close();
  });
});

describe("one-shot methods", () => {
  it("createRoom returns code and host key", async () => {
    const t = setup(async () => ok([{ room_id: ROOM, code: "MWMW", host_key: "k".repeat(64) }]));
    await expect(t.client.createRoom("christmas")).resolves.toEqual({
      code: "MWMW",
      hostKey: "k".repeat(64),
    });
    expect(t.calls[0]).toEqual({ fn: "create_room", args: { p_theme_id: "christmas" } });
    expect(t.ensureSession).toHaveBeenCalled();
  });

  it("join/claim refusals become RoomErrors", async () => {
    const t = setup(async (fn) =>
      ok(
        fn === "claim_tv"
          ? { ok: false, error: "bad_host_key" }
          : { ok: false, error: "room_full" },
      ),
    );
    const profile = { displayName: "Ann", avatar: "star", colour: "#ff0000" };
    await expect(t.client.joinRoom("ABCD", profile)).rejects.toMatchObject({ code: "room_full" });
    await expect(t.client.claimHost("ABCD", "k", profile)).rejects.toMatchObject({
      code: "room_full",
    });
    await expect(t.client.claimTv("ABCD", "k")).rejects.toMatchObject({ code: "bad_host_key" });
    expect(t.calls[1]).toEqual({
      fn: "claim_host",
      args: {
        p_code: "ABCD",
        p_host_key: "k",
        p_display_name: "Ann",
        p_avatar: "star",
        p_colour: "#ff0000",
      },
    });
  });

  it("peekRoom: a room, null, or a refusal", async () => {
    const answers = [
      ok({ ok: true, room: { code: "ABCD", themeId: "christmas", status: "open", locked: false } }),
      ok({ ok: true, room: null }),
      ok({ ok: false, error: "too_many_attempts" }),
    ];
    const t = setup(async () => answers.shift()!);
    await expect(t.client.peekRoom("ABCD")).resolves.toEqual({
      code: "ABCD",
      themeId: "christmas",
      status: "open",
      locked: false,
    });
    await expect(t.client.peekRoom("ZZZZ")).resolves.toBeNull();
    await expect(t.client.peekRoom("ZZZZ")).rejects.toMatchObject({ code: "too_many_attempts" });
  });

  it("getMembership maps the participants row", async () => {
    const t = setup(async () => ok([ME]));
    await expect(t.client.getMembership("ABCD")).resolves.toEqual({
      id: "p1",
      roomId: ROOM,
      userId: "u1",
      displayName: "TV",
      avatar: "tv",
      colour: "#ffffff",
      role: "tv",
    });
  });

  it("searchCatalogue maps songs view rows", async () => {
    const row = {
      video_id: "Ge9v4GQqu2k",
      song: "Cosplay",
      artist: "The Mousses",
      version_tags: [],
      raw_title: "raw",
      channel_id: "UC1",
      channel_title: "GMM",
      duration_seconds: 245,
      language: "th",
      thumbnail_url: null,
      source: "sync",
      starred_channel: true,
      published_at: "2026-11-28T04:00:09Z",
    };
    const t = setup(async () => ok([row]));
    const songs = await t.client.searchCatalogue("cosplay", { language: "th", limit: 5 });
    expect(t.calls[0]).toEqual({
      fn: "search_catalogue",
      args: { p_query: "cosplay", p_language: "th", p_limit: 5 },
    });
    expect(songs[0]).toMatchObject({
      videoId: "Ge9v4GQqu2k",
      channelTitle: "GMM",
      starredChannel: true,
    });
  });

  it("searchCatalogue passes and maps Indonesian ('id'); a language it doesn't know reads as other", async () => {
    const row = {
      video_id: "EHzBzVp7F4Q",
      song: "Lagu Cinta",
      artist: "Dewa 19",
      version_tags: [],
      raw_title: "Dewa 19 – Lagu Cinta (Karaoke Version)",
      channel_id: "UCsQEBUYZjxSFNqC7bc-VqBg",
      channel_title: "Capleo Music",
      duration_seconds: 289,
      language: "id",
      thumbnail_url: null,
      source: "sync",
      starred_channel: true,
      published_at: "2026-09-17T04:00:09Z",
    };
    const t = setup(async () => ok([row]));
    const songs = await t.client.searchCatalogue("lagu cinta", { language: "id" });
    expect(t.calls[0].args).toMatchObject({ p_language: "id" });
    expect(songs[0].language).toBe("id");

    const drift = setup(async () => ok([{ ...row, language: "ms" }]));
    // A newer database must not break search or a room snapshot on an older build.
    expect((await drift.client.searchCatalogue("x"))[0].language).toBe("other");
  });

  it("a contract drift fails loudly as unknown", async () => {
    const t = setup(async () => ok([{ video_id: 1 }]));
    await expect(t.client.searchCatalogue("x")).rejects.toMatchObject({ code: "unknown" });
  });

  it("searchYouTube posts to the route with the access token and maps its errors", async () => {
    const t = setup();
    t.fetchFn.mockResolvedValueOnce(
      Response.json({ error: { code: "quota_exhausted", message: "used up" } }, { status: 429 }),
    );
    await expect(t.client.searchYouTube("song", { limit: 10 })).rejects.toMatchObject({
      code: "quota_exhausted",
    });
    const [url, init] = t.fetchFn.mock.calls[0];
    expect(url).toBe("http://app.test/api/search/youtube");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer token-1");
    expect(JSON.parse(init?.body as string)).toEqual({ query: "song", language: "any", limit: 10 });

    t.fetchFn.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await expect(t.client.resolveLink("https://youtu.be/x")).rejects.toMatchObject({
      code: "network",
    });
  });

  it("a disabled anonymous sign-in surfaces as not_configured", async () => {
    const { RoomError } = await import("./types");
    const fake = fakeSupabase(async () => ok(null));
    const client = createSupabaseRoomClient({
      supabase: fake.supabase,
      ensureSession: () => Promise.reject(new RoomError("not_configured", "anon disabled")),
      environment: fakeEnv().env,
      log: () => {},
    });
    await expect(client.createRoom("christmas")).rejects.toMatchObject({ code: "not_configured" });
    const r = recorder();
    client.open("ABCD", r.listener);
    await flush();
    expect(r.errors.map((e) => e.code)).toEqual(["not_configured"]);
    expect(fake.calls).toHaveLength(0);
  });
});

describe("song lists, named singers, removal", () => {
  const LIST = "22222222-2222-4222-8222-222222222222";
  const songRow = {
    video_id: "Ge9v4GQqu2k",
    song: "Cosplay",
    artist: "The Mousses",
    version_tags: null,
    raw_title: "raw",
    channel_id: null,
    channel_title: null,
    duration_seconds: null,
    language: null,
    thumbnail_url: null,
    source: "manual",
    starred_channel: null,
    published_at: null,
  };

  it("getSongLists sends the room this device opened (null before) and maps rows", async () => {
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "get_song_lists")
        return ok([
          { id: LIST, title: "Christmas", description: null, theme_id: "christmas", song_count: 3 },
        ]);
      return ok(null);
    });
    await t.client.getSongLists();
    expect(t.calls.at(-1)).toEqual({ fn: "get_song_lists", args: { p_room_id: null } });
    const sub = t.client.open("ABCD", recorder().listener);
    await flush();
    await expect(t.client.getSongLists()).resolves.toEqual([
      { id: LIST, title: "Christmas", description: null, themeId: "christmas", songCount: 3 },
    ]);
    expect(t.calls.at(-1)).toEqual({ fn: "get_song_lists", args: { p_room_id: ROOM } });
    sub.close();
  });

  it("getSongLists uses the room a join returned", async () => {
    const other = "33333333-3333-4333-8333-333333333333";
    const t = setup(async (fn) => {
      if (fn === "join_room")
        return ok({ ok: true, participant: { ...snapshot(0).me, roomId: other, role: "guest" } });
      return ok([]);
    });
    await t.client.joinRoom("WXYZ", { displayName: "Ann", avatar: "star", colour: "#ff0000" });
    await t.client.getSongLists();
    expect(t.calls.at(-1)).toEqual({ fn: "get_song_lists", args: { p_room_id: other } });
  });

  it("getSongList maps songs view rows; a non-uuid id never reaches the server", async () => {
    const t = setup(async () => ok([songRow]));
    await expect(t.client.getSongList("not-a-list")).resolves.toEqual([]);
    expect(t.calls).toHaveLength(0);
    const songs = await t.client.getSongList(LIST);
    expect(t.calls[0]).toEqual({ fn: "get_song_list", args: { p_list_id: LIST } });
    expect(songs[0]).toMatchObject({ videoId: "Ge9v4GQqu2k", versionTags: [], source: "manual" });
  });

  it("getSongs(a theme's featured ids): the theme's published list wins; none, empty or failing: the ids", async () => {
    const christmas = getTheme("christmas");
    let lists: unknown = [
      { id: LIST, title: "Christmas", description: null, theme_id: "christmas", song_count: 2 },
      { id: "x", title: "Other", description: null, theme_id: null, song_count: 9 },
    ];
    const t = setup(async (fn) => {
      if (fn === "get_song_lists") return lists instanceof Error ? raised("unknown") : ok(lists);
      if (fn === "get_song_list") return ok([songRow]);
      if (fn === "get_songs") return ok([{ ...songRow, video_id: "dQw4w9WgXcQ" }]);
      return ok(null);
    });
    const ids = () => t.calls.map((c) => c.fn);
    expect((await t.client.getSongs([...christmas.featured]))[0].videoId).toBe("Ge9v4GQqu2k");
    expect(ids()).toEqual(["get_song_lists", "get_song_list"]);
    // Not a theme's list: straight to get_songs.
    t.calls.length = 0;
    await t.client.getSongs(christmas.featured.slice(1));
    expect(ids()).toEqual(["get_songs"]);
    // No list for the theme, or an empty one: the featured ids.
    for (const l of [
      [],
      [{ id: LIST, title: "C", description: null, theme_id: "christmas", song_count: 0 }],
    ]) {
      lists = l;
      t.calls.length = 0;
      expect((await t.client.getSongs([...christmas.featured]))[0].videoId).toBe("dQw4w9WgXcQ");
      expect(ids()).toEqual(["get_song_lists", "get_songs"]);
    }
    lists = new Error("down");
    t.calls.length = 0;
    expect((await t.client.getSongs([...christmas.featured]))[0].videoId).toBe("dQw4w9WgXcQ");
    expect(ids().at(-1)).toBe("get_songs");
  });

  it("getSongs(featured) after the night ended: refused once, quietly, no get_songs", async () => {
    const christmas = getTheme("christmas");
    const logs: string[] = [];
    for (const code of ["not_joined", "room_ended"]) {
      const t = setup(async (fn) => (fn === "get_song_lists" ? raised(code) : ok([])), {
        log: (l: string) => logs.push(l),
      });
      await expect(t.client.getSongs([...christmas.featured])).rejects.toMatchObject({ code });
      expect(t.calls.map((c) => c.fn)).toEqual(["get_song_lists"]);
    }
    expect(logs).toEqual([]);
  });

  it("a song list drift fails loudly as unknown", async () => {
    const t = setup(async () => ok([{ id: LIST, title: "x" }]));
    await expect(t.client.getSongLists()).rejects.toMatchObject({ code: "unknown" });
  });

  it("addToQueue sends p_singer_name only when given; removeParticipant maps to its RPC", async () => {
    const t = setup();
    const sub = t.client.open("ABCD", recorder().listener);
    await flush();
    t.calls.length = 0;
    await sub.actions.addToQueue("dQw4w9WgXcQ", {});
    await sub.actions.addToQueue("dQw4w9WgXcQ", { singerName: "Grandma" });
    await sub.actions.removeParticipant("p9");
    const writes = t.calls.filter((c) => c.fn !== "room_snapshot");
    expect(writes).toEqual([
      { fn: "add_to_queue", args: { p_room_id: ROOM, p_video_id: "dQw4w9WgXcQ" } },
      {
        fn: "add_to_queue",
        args: { p_room_id: ROOM, p_video_id: "dQw4w9WgXcQ", p_singer_name: "Grandma" },
      },
      { fn: "remove_participant", args: { p_room_id: ROOM, p_participant_id: "p9" } },
    ]);
    expect(await sub.actions.addToQueue("dQw4w9WgXcQ")).toEqual({ itemId: NEW_ITEM });
    sub.close();
  });

  it("0015: addToQueue for a participant, resolving with the item id; rotateHostKey; demoteHost", async () => {
    const KEY = "a".repeat(64);
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "add_to_queue") return ok([{ id: NEW_ITEM, singer_name: "Nok" }]);
      if (fn === "rotate_host_key") return ok(KEY);
      return ok(null);
    });
    const sub = t.client.open("ABCD", recorder().listener);
    await flush();
    t.calls.length = 0;
    const P = "44444444-4444-4444-8444-444444444444";
    expect(await sub.actions.addToQueue("dQw4w9WgXcQ", { singerParticipantId: P })).toEqual({
      itemId: NEW_ITEM,
    });
    expect(await sub.actions.rotateHostKey()).toEqual({ hostKey: KEY });
    await sub.actions.demoteHost(P);
    expect(t.calls.filter((c) => c.fn !== "room_snapshot")).toEqual([
      {
        fn: "add_to_queue",
        args: { p_room_id: ROOM, p_video_id: "dQw4w9WgXcQ", p_singer_participant_id: P },
      },
      { fn: "rotate_host_key", args: { p_room_id: ROOM } },
      { fn: "demote_host", args: { p_room_id: ROOM, p_participant_id: P } },
    ]);
    // Bad ids never reach the server.
    const before = t.calls.length;
    await expect(
      sub.actions.addToQueue("dQw4w9WgXcQ", { singerParticipantId: "nok" }),
    ).rejects.toMatchObject({ code: "not_allowed" });
    await expect(sub.actions.demoteHost("x")).rejects.toMatchObject({ code: "not_allowed" });
    expect(t.calls.length).toBe(before);
    sub.close();
  });

  it("0015: special is sent as p_special (checked first); getHostKey reads get_host_key", async () => {
    const KEY = "b".repeat(64);
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "add_to_queue") return ok([{ id: NEW_ITEM }]);
      if (fn === "get_host_key") return ok(KEY);
      return ok(null);
    });
    const sub = t.client.open("ABCD", recorder().listener);
    await flush();
    t.calls.length = 0;
    await sub.actions.addToQueue("dQw4w9WgXcQ", { special: "closing_carol" });
    expect(await sub.actions.getHostKey()).toEqual({ hostKey: KEY });
    await expect(
      sub.actions.addToQueue("dQw4w9WgXcQ", { special: "carol" as never }),
    ).rejects.toMatchObject({ code: "unknown" });
    expect(t.calls.filter((c) => c.fn !== "room_snapshot")).toEqual([
      {
        fn: "add_to_queue",
        args: { p_room_id: ROOM, p_video_id: "dQw4w9WgXcQ", p_special: "closing_carol" },
      },
      { fn: "get_host_key", args: { p_room_id: ROOM } },
    ]);
    sub.close();
  });

  it("0015 fields default when a snapshot lacks them: hostKeyRotatedAt and special null", async () => {
    const r = recorder();
    const old = () => {
      // As a database before 0015 answers: neither field is there.
      const snap = structuredClone(snapshot(0)) as unknown as {
        room: Record<string, unknown>;
        queue: Record<string, unknown>[];
      };
      delete snap.room.hostKeyRotatedAt;
      for (const i of snap.queue) delete i.special;
      return snap;
    };
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(old());
      return ok(null);
    });
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    expect(r.snapshots[0].room.hostKeyRotatedAt).toBeNull();
    for (const i of r.snapshots[0].queue) expect(i.special).toBeNull();
    sub.close();
  });

  it("0015: an add_to_queue answer without an item id, or a key that isn't one, is an error", async () => {
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "rotate_host_key") return ok({ nope: true });
      return ok([]);
    });
    const sub = t.client.open("ABCD", recorder().listener);
    await flush();
    await expect(sub.actions.addToQueue("dQw4w9WgXcQ")).rejects.toMatchObject({ code: "unknown" });
    await expect(sub.actions.rotateHostKey()).rejects.toMatchObject({ code: "unknown" });
    sub.close();
  });

  it("removed while watching: the participants event's refetch fails the subscription", async () => {
    let removed = false;
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return removed ? raised("removed") : ok(snapshot(0));
      return ok(null);
    });
    const r = recorder();
    t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].status("SUBSCRIBED");
    await flush();
    removed = true;
    t.channels[0].emit("participants"); // our own row's UPDATE
    await flush();
    expect(r.errors.map((e) => e.code)).toEqual(["removed"]);
    expect(t.channels[0].removed).toBe(true);
  });

  it("removed before opening: get_membership's refusal is fatal", async () => {
    const t = setup(async (fn) => (fn === "get_membership" ? raised("removed") : ok(null)));
    const r = recorder();
    t.client.open("ABCD", r.listener);
    await flush();
    expect(r.errors.map((e) => e.code)).toEqual(["removed"]);
    expect(t.channels).toHaveLength(0);
    await expect(t.client.getMembership("ABCD")).rejects.toMatchObject({ code: "removed" });
  });

  it("an action refused with removed ends the subscription as well", async () => {
    const t = setup(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "add_to_queue") return raised("removed");
      return ok(null);
    });
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    await expect(sub.actions.addToQueue("x")).rejects.toMatchObject({ code: "removed" });
    expect(r.errors.map((e) => e.code)).toEqual(["removed"]);
    sub.close();
  });
});

// ---------------------------------------------------------------------------
describe("reactions, ratings and reports", () => {
  const ITEM = "22222222-2222-4222-8222-222222222222";
  const reactionRow = (id: string, emoji = "👏") => ({
    new: {
      id,
      room_id: ROOM,
      participant_id: "p2",
      item_id: ITEM,
      emoji,
      created_at: "2026-12-24T20:00:00.123456+00:00",
    },
  });

  function withReactions() {
    const r = recorder();
    const reactions: Reaction[] = [];
    r.listener.onReaction = (x) => reactions.push(x);
    return { ...r, reactions };
  }

  function setupLogged(answer?: (fn: string, args: Record<string, unknown>) => Promise<RpcAnswer>) {
    const lines: string[] = [];
    let nonce = 0;
    const fake = fakeSupabase(
      answer ??
        (async (fn) => {
          if (fn === "get_membership") return ok([ME]);
          if (fn === "room_snapshot") return ok(snapshot(nonce++));
          if (fn === "add_to_queue") return ok([{ id: NEW_ITEM }]);
          return ok(null);
        }),
    );
    const env = fakeEnv();
    const client = createSupabaseRoomClient({
      supabase: fake.supabase,
      ensureSession: async () => ({ access_token: "t" }),
      environment: env.env,
      debounceMs: 0,
      pollIntervalMs: 0,
      log: (l) => lines.push(l),
    });
    return { ...fake, env, client, lines };
  }

  const missing = (fn: string): RpcAnswer => ({
    data: null,
    error: {
      code: "PGRST202",
      message: `Could not find the function public.${fn}(p_emoji, p_room_id) in the schema cache`,
      details: "Searched for the function public.send_reaction ...",
      hint: null,
    },
    status: 404,
  });

  it("with onReaction: a second channel for reactions INSERTs, built once the room channel is up", async () => {
    const t = setupLogged();
    const r = withReactions();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    expect(t.channels).toHaveLength(1);
    t.channels[0].status("SUBSCRIBED");
    await flush();
    expect(t.channels).toHaveLength(2);
    const rc = t.channels[1];
    expect(rc.bindings).toEqual([{ table: "reactions", filter: `room_id=eq.${ROOM}` }]);
    expect(rc.events).toEqual(["INSERT"]);
    expect(rc.topic).toMatch(/^encore:reactions:/);
    rc.status("SUBSCRIBED");

    const fetches = t.calls.filter((c) => c.fn === "room_snapshot").length;
    rc.emit("reactions", reactionRow("r1"));
    rc.emit("reactions", reactionRow("r1")); // a repeat: once
    rc.emit("reactions", reactionRow("r2", "💩")); // not in the set: ignored
    rc.emit("reactions", { new: { id: "r3" } }); // malformed: ignored
    rc.emit("reactions", undefined);
    rc.emit("reactions", reactionRow("r4", "🎉"));
    await flush();
    expect(r.reactions).toEqual([
      {
        id: "r1",
        participantId: "p2",
        emoji: "👏",
        itemId: ITEM,
        createdAt: "2026-12-24T20:00:00.123456+00:00",
      },
      {
        id: "r4",
        participantId: "p2",
        emoji: "🎉",
        itemId: ITEM,
        createdAt: "2026-12-24T20:00:00.123456+00:00",
      },
    ]);
    // A reaction never costs a snapshot.
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(fetches);
    expect(r.errors).toEqual([]);
    sub.close();
    expect(rc.removed).toBe(true);
  });

  it("without onReaction: no reactions channel at all", async () => {
    const t = setupLogged();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].status("SUBSCRIBED");
    await flush();
    expect(t.channels).toHaveLength(1);
    sub.close();
  });

  it("the reactions join failing: one log line, the room stays live, and it is retried on the next room resubscribe", async () => {
    const t = setupLogged();
    const r = withReactions();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    t.channels[0].status("SUBSCRIBED");
    await flush();
    t.channels[1].status(
      "CHANNEL_ERROR",
      new Error(
        'Unable to subscribe to changes with given parameters: relation "public.reactions" does not exist',
      ),
    );
    await flush();
    expect(t.channels[1].removed).toBe(true);
    expect(r.states).toEqual(["live"]);
    expect(r.errors).toEqual([]);
    expect(t.lines).toHaveLength(1);
    expect(t.lines[0]).toMatch(/reactions channel didn't join/);

    // The room channel drops and comes back: reactions are tried once more, and fail without a new warning.
    t.channels[0].status("CLOSED");
    await new Promise((res) => setTimeout(res, 1_400));
    await flush();
    const room2 = t.channels.find((c, i) => i > 1 && c.bindings[0].table === "rooms")!;
    room2.status("SUBSCRIBED");
    await flush();
    const again = t.channels.at(-1)!;
    expect(again.bindings[0].table).toBe("reactions");
    again.status("CHANNEL_ERROR", new Error("still missing"));
    await flush();
    expect(t.lines).toHaveLength(2); // said again: it is no longer an expected state
    expect(r.states.at(-1)).toBe("live");
    sub.close();
  });

  it("react: send_reaction with the room and emoji; no refetch; bad emoji never reaches the server", async () => {
    const t = setupLogged();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    const fetches = t.calls.filter((c) => c.fn === "room_snapshot").length;
    await sub.actions.react("🔥");
    await flush();
    expect(t.calls.at(-1)).toEqual({
      fn: "send_reaction",
      args: { p_room_id: ROOM, p_emoji: "🔥" },
    });
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(fetches);
    const n = t.calls.length;
    await expect(sub.actions.react("💩" as never)).rejects.toMatchObject({ code: "unknown" });
    expect(t.calls.length).toBe(n);
    sub.close();
  });

  it("refusals keep their codes: too_fast, rating_closed, too_many_reports; removed ends the subscription", async () => {
    const t = setupLogged(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "send_reaction") return raised("too_fast");
      if (fn === "report_song") return raised("too_many_reports");
      if (fn === "rate_song") return raised("rating_closed");
      return ok(null);
    });
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    await expect(sub.actions.react("👏")).rejects.toMatchObject({ code: "too_fast" });
    await expect(sub.actions.rateSong(ITEM, 3)).rejects.toMatchObject({ code: "rating_closed" });
    await expect(sub.actions.reportSong("dQw4w9WgXcQ", "advert")).rejects.toMatchObject({
      code: "too_many_reports",
    });
    expect(t.lines).toEqual([]);
    sub.close();

    const t2 = setupLogged(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      return raised("removed");
    });
    const r2 = recorder();
    const sub2 = t2.client.open("ABCD", r2.listener);
    await flush();
    await expect(sub2.actions.rateSong(ITEM, 3)).rejects.toMatchObject({ code: "removed" });
    expect(r2.errors.map((e) => e.code)).toEqual(["removed"]);
    sub2.close();
  });

  it("rateSong: rate_song, then a refetch (myRating); bad scores and non-uuid items never reach the server", async () => {
    const t = setupLogged();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    const fetches = t.calls.filter((c) => c.fn === "room_snapshot").length;
    await sub.actions.rateSong(ITEM, 4);
    await flush();
    expect(t.calls.find((c) => c.fn === "rate_song")).toEqual({
      fn: "rate_song",
      args: { p_item_id: ITEM, p_score: 4 },
    });
    expect(t.calls.filter((c) => c.fn === "room_snapshot").length).toBe(fetches + 1);
    const n = t.calls.length;
    for (const bad of [0, 6, 2.5, NaN]) {
      await expect(sub.actions.rateSong(ITEM, bad as never)).rejects.toMatchObject({
        code: "unknown",
      });
    }
    await expect(sub.actions.rateSong("q-mock-id", 3)).rejects.toMatchObject({
      code: "rating_closed",
    });
    expect(t.calls.length).toBe(n);
    sub.close();
  });

  it("reportSong: report_song, p_note only when given; bad reasons never reach the server", async () => {
    const t = setupLogged();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    await sub.actions.reportSong("dQw4w9WgXcQ", "advert");
    await sub.actions.reportSong("dQw4w9WgXcQ", "wrong_song", "It's a different song");
    const reports = t.calls.filter((c) => c.fn === "report_song");
    expect(reports.map((c) => c.args)).toEqual([
      { p_room_id: ROOM, p_video_id: "dQw4w9WgXcQ", p_reason: "advert" },
      {
        p_room_id: ROOM,
        p_video_id: "dQw4w9WgXcQ",
        p_reason: "wrong_song",
        p_note: "It's a different song",
      },
    ]);
    const n = t.calls.length;
    await expect(sub.actions.reportSong("dQw4w9WgXcQ", "boring" as never)).rejects.toMatchObject({
      code: "unknown",
    });
    expect(t.calls.length).toBe(n);
    sub.close();
  });

  it("send_reaction, rate_song, report_song missing: an error like any other (0012/0013 are applied)", async () => {
    const t = setupLogged(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      if (fn === "send_reaction" || fn === "rate_song" || fn === "report_song") return missing(fn);
      return ok([{ id: NEW_ITEM }]);
    });
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    await expect(sub.actions.react("👏")).rejects.toMatchObject({ code: "unknown" });
    await expect(sub.actions.react("👏")).rejects.toMatchObject({ code: "unknown" });
    await expect(sub.actions.rateSong(ITEM, 5)).rejects.toMatchObject({ code: "unknown" });
    await expect(sub.actions.reportSong("dQw4w9WgXcQ", "advert")).rejects.toMatchObject({
      code: "unknown",
    });
    expect(t.calls.filter((c) => c.fn === "send_reaction")).toHaveLength(2); // not switched off
    // Everything else carries on.
    await sub.actions.addToQueue("dQw4w9WgXcQ");
    expect(r.errors).toEqual([]);
    sub.close();
  });

  it("a 404 for a core RPC is an error", async () => {
    const t = setupLogged(async (fn) => {
      if (fn === "get_membership") return ok([ME]);
      if (fn === "room_snapshot") return ok(snapshot(0));
      return missing(fn);
    });
    const sub = t.client.open("ABCD", recorder().listener);
    await flush();
    await expect(sub.actions.addToQueue("dQw4w9WgXcQ")).rejects.toMatchObject({ code: "unknown" });
    sub.close();
  });
});

describe("getMedia (library songs)", () => {
  const ITEM = "33333333-3333-4333-8333-333333333333";
  const ticket = {
    audioUrl: "/api/media/file/abc?sig=1",
    cdgUrl: "/media/v1.file:abcdefghijklmnop.1795956118.sig/cdg",
    expiresAt: "2026-11-29T12:00:00.000Z",
  };

  it("posts {roomId, itemId} to /api/media/ticket with the token and parses the answer", async () => {
    const t = setup();
    t.fetchFn.mockResolvedValueOnce(Response.json({ ...ticket, extra: "ignored" }));
    const sub = t.client.open("ABCD", recorder().listener);
    await expect(sub.actions.getMedia(ITEM)).resolves.toEqual(ticket);
    const [url, init] = t.fetchFn.mock.calls[0];
    expect(url).toBe("http://app.test/api/media/ticket");
    expect(init?.method).toBe("POST");
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer token-1");
    expect(JSON.parse(init?.body as string)).toEqual({ roomId: ROOM, itemId: ITEM });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    sub.close();
  });

  it("maps the route's error codes", async () => {
    const t = setup();
    const sub = t.client.open("ABCD", recorder().listener);
    for (const [status, code] of [
      [403, "not_allowed"],
      [404, "song_not_found"],
      [503, "media_unavailable"],
    ] as const) {
      t.fetchFn.mockResolvedValueOnce(
        Response.json({ error: { code, message: code } }, { status }),
      );
      await expect(sub.actions.getMedia(ITEM)).rejects.toMatchObject({ code });
    }
    // No code in the body: by status.
    t.fetchFn.mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    t.fetchFn.mockResolvedValueOnce(new Response("bad gateway", { status: 502 }));
    await expect(sub.actions.getMedia(ITEM)).rejects.toMatchObject({ code: "network" });
    t.fetchFn.mockResolvedValueOnce(new Response("nope", { status: 500 }));
    await expect(sub.actions.getMedia(ITEM)).rejects.toMatchObject({ code: "unknown" });
    sub.close();
  });

  it("retries a dropped connection once", async () => {
    const t = setup();
    const sub = t.client.open("ABCD", recorder().listener);
    t.fetchFn.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    t.fetchFn.mockResolvedValueOnce(Response.json(ticket));
    await expect(sub.actions.getMedia(ITEM)).resolves.toEqual(ticket);
    expect(t.fetchFn).toHaveBeenCalledTimes(2);

    t.fetchFn.mockReset();
    t.fetchFn.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(sub.actions.getMedia(ITEM)).rejects.toMatchObject({ code: "network" });
    expect(t.fetchFn).toHaveBeenCalledTimes(2);
    sub.close();
  });

  it("refuses a malformed answer as unknown, naming the field", async () => {
    const t = setup();
    const sub = t.client.open("ABCD", recorder().listener);
    for (const bad of [
      { ...ticket, audioUrl: "javascript:alert(1)" },
      { ...ticket, cdgUrl: "//evil.example/cdg" },
      { ...ticket, cdgUrl: "https://media.example.test/cdg" },
      { ...ticket, audioUrl: "/\\evil.example/a" },
      { ...ticket, audioUrl: "media/relative" },
      { ...ticket, cdgUrl: "blob:http://app.test/x" },
      { ...ticket, expiresAt: "tomorrow" },
      { audioUrl: ticket.audioUrl, cdgUrl: ticket.cdgUrl },
      null,
    ]) {
      t.fetchFn.mockResolvedValueOnce(Response.json(bad));
      const err = await sub.actions.getMedia(ITEM).catch((e: RoomError) => e);
      expect(err).toMatchObject({ code: "unknown" });
      expect((err as RoomError).message).toMatch(/unexpected media ticket shape/);
    }
    sub.close();
  });

  it("an item id that is not a queue item id never reaches the network", async () => {
    const t = setup();
    const sub = t.client.open("ABCD", recorder().listener);
    await expect(sub.actions.getMedia("file:abcdefghijklmnop")).rejects.toMatchObject({
      code: "song_not_found",
    });
    expect(t.fetchFn).not.toHaveBeenCalled();
    sub.close();
  });

  it("removed: the subscription ends too", async () => {
    const t = setup();
    const r = recorder();
    const sub = t.client.open("ABCD", r.listener);
    await flush();
    t.fetchFn.mockResolvedValueOnce(
      Response.json({ error: { code: "removed", message: "removed" } }, { status: 403 }),
    );
    await expect(sub.actions.getMedia(ITEM)).rejects.toMatchObject({ code: "removed" });
    expect(r.errors.map((e) => e.code)).toEqual(["removed"]);
    sub.close();
  });
});

describe("library songs in the catalogue", () => {
  it("rows with source 'library' and a file: id parse", async () => {
    const row = {
      video_id: "file:abcdefghijklmnop",
      song: "Countdown Polka",
      artist: "The Fixture Trio",
      version_tags: null,
      raw_title: "The Fixture Trio - Countdown Polka",
      channel_id: null,
      channel_title: "My karaoke files",
      duration_seconds: 6,
      language: "en",
      thumbnail_url: null,
      source: "library",
      starred_channel: true,
    };
    const t = setup(async () => ok([row]));
    await expect(t.client.searchCatalogue("polka")).resolves.toEqual([
      expect.objectContaining({ videoId: "file:abcdefghijklmnop", source: "library" }),
    ]);
  });
});
