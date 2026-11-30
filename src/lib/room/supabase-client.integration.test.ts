// @vitest-environment node
/**
 * The Supabase RoomClient against the REAL Encore project: real Auth,
 * PostgREST, RLS and Realtime. Run with `pnpm test:integration` (loads
 * .env.local). Skipped when SUPABASE_SECRET_KEY is absent.
 *
 * Devices are real signed-in users running the production client code
 * (createSupabaseRoomClient + createEncoreSupabaseClient), with the Supabase
 * client and session injected so it runs in node:
 *   - default: users minted with the admin API, signed in with a password
 *     (anonymous sign-ins may be disabled in the project);
 *   - ENCORE_IT_ANON=1: every device signs in anonymously through
 *     createSessionKeeper, exactly as a browser does.
 *
 * Side effects, all cleaned up in afterAll even when a test fails: test users,
 * their rooms (ended with end_room, then deleted with the secret key, which
 * cascades to participants, queue items and the host key), their failure
 * reports, code-miss records and per-user quota rows. The catalogue is only
 * read. The YouTube route test spends at most ONE live search, only when the
 * query is not already cached and ENCORE_IT_YOUTUBE_SEARCH=1 is set; a
 * cached query is free.
 */
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEncoreSupabaseClient, createSessionKeeper } from "../supabase/browser";
import { createSupabaseRoomClient, type RoomEnvironment } from "./supabase-client";
import type {
  ConnectionState,
  JoinProfile,
  RoomClient,
  RoomError,
  RoomSnapshot,
  RoomSubscription,
} from "./types";

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const PUBLISHABLE = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "";
const SECRET = process.env.SUPABASE_SECRET_KEY ?? "";
const APP_URL = process.env.ENCORE_IT_APP_URL ?? "http://127.0.0.1:4001";
const USE_ANON = process.env.ENCORE_IT_ANON === "1";
const ALLOW_YOUTUBE_SEARCH = process.env.ENCORE_IT_YOUTUBE_SEARCH === "1";
const ENABLED = Boolean(SUPABASE_URL && PUBLISHABLE && SECRET);

const RUN = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const PASSWORD = `It-${randomUUID()}`;
/** A code no room can have: I is not in the room-code alphabet. Always a miss. */
const NO_SUCH_CODE = "IIII";
/** The YouTube fallback query used by the route test (cached after the first paid run). */
const YT_QUERY = "encore integration check ฟุ้งซ่าน";

// ---------------------------------------------------------------------------
// Harness

const admin: SupabaseClient | null = ENABLED
  ? createClient(SUPABASE_URL, SECRET, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    })
  : null;

const cleanup = {
  users: new Set<string>(),
  subs: [] as RoomSubscription[],
  clients: [] as SupabaseClient[],
};
const report: Record<string, unknown> = {
  run: RUN,
  signIn: USE_ANON ? "anonymous" : "password (admin-minted users)",
};
const logs: string[] = [];

type Env = RoomEnvironment & { fire(event: "online" | "offline" | "visible"): void };

function nodeEnv(): Env {
  const handlers = {
    online: new Set<() => void>(),
    offline: new Set<() => void>(),
    visible: new Set<() => void>(),
  };
  return {
    isOnline: () => true,
    isVisible: () => true,
    on(event, fn) {
      handlers[event].add(fn);
      return () => handlers[event].delete(fn);
    },
    fire(event) {
      handlers[event].forEach((f) => f());
    },
  };
}

interface Device {
  label: string;
  userId: string;
  supabase: SupabaseClient;
  client: RoomClient;
  env: Env;
  rpcCalls(fn: string): number;
  token(): Promise<string>;
}

async function device(label: string, opts: { anon?: boolean } = {}): Promise<Device> {
  const supabase = createEncoreSupabaseClient(SUPABASE_URL, PUBLISHABLE, {
    persistSession: false,
    autoRefreshToken: false,
  });
  cleanup.clients.push(supabase);
  let ensureSession: () => Promise<{ access_token: string }>;
  let userId: string;
  if (opts.anon ?? USE_ANON) {
    const keeper = createSessionKeeper(supabase);
    const session = await keeper();
    userId = session.user.id;
    cleanup.users.add(userId);
    ensureSession = keeper;
  } else {
    const email = `encore-it-${RUN}-${label}@example.test`;
    const created = await admin!.auth.admin.createUser({
      email,
      password: PASSWORD,
      email_confirm: true,
      user_metadata: { encore_integration_test: RUN },
    });
    if (created.error) throw created.error;
    userId = created.data.user.id;
    cleanup.users.add(userId);
    const signedIn = await supabase.auth.signInWithPassword({ email, password: PASSWORD });
    if (signedIn.error) throw signedIn.error;
    ensureSession = async () => {
      const { data } = await supabase.auth.getSession();
      if (!data.session) throw new Error("no session");
      return data.session;
    };
  }
  // Count RPCs per function (coalescing metrics) without changing behaviour.
  const counts = new Map<string, number>();
  const rpc = supabase.rpc.bind(supabase);
  (supabase as unknown as { rpc: typeof rpc }).rpc = ((fn: string, ...rest: unknown[]) => {
    counts.set(fn, (counts.get(fn) ?? 0) + 1);
    return (rpc as unknown as (...a: unknown[]) => unknown)(fn, ...rest);
  }) as typeof rpc;
  const env = nodeEnv();
  const client = createSupabaseRoomClient({
    supabase,
    ensureSession,
    apiBaseUrl: APP_URL,
    environment: env,
    pollIntervalMs: 0, // every delivery below must come from Realtime, not a poll
    log: (line) => logs.push(`${label}: ${line}`),
  });
  return {
    label,
    userId,
    supabase,
    client,
    env,
    rpcCalls: (fn) => counts.get(fn) ?? 0,
    token: async () => (await ensureSession()).access_token,
  };
}

interface Watch {
  sub: RoomSubscription;
  snapshots: { at: number; s: RoomSnapshot }[];
  states: { at: number; s: ConnectionState }[];
  errors: RoomError[];
  latest(): RoomSnapshot;
  state(): ConnectionState;
}

function watch(d: Device, code: string): Watch {
  const w = {
    snapshots: [] as { at: number; s: RoomSnapshot }[],
    states: [] as { at: number; s: ConnectionState }[],
    errors: [] as RoomError[],
  } as Watch;
  w.sub = d.client.open(code, {
    onSnapshot: (s) => w.snapshots.push({ at: performance.now(), s }),
    onConnection: (s) => w.states.push({ at: performance.now(), s }),
    onError: (e) => w.errors.push(e),
  });
  w.latest = () => {
    const s = w.snapshots.at(-1)?.s;
    if (!s) throw new Error(`${d.label}: no snapshot yet`);
    return s;
  };
  w.state = () => w.states.at(-1)?.s ?? "connecting";
  cleanup.subs.push(w.sub);
  return w;
}

async function until<T>(
  probe: () => T | null | undefined | false,
  what: string,
  ms = 10_000,
): Promise<T> {
  const start = performance.now();
  for (;;) {
    let value: T | null | undefined | false;
    try {
      value = probe();
    } catch {
      value = undefined;
    }
    if (value) return value;
    if (performance.now() - start > ms)
      throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

type RawEvent = {
  at: number;
  table: string;
  type: string;
  row: Record<string, unknown>;
  old: Record<string, unknown>;
};

/** A plain Realtime channel (not the room client), for raw event timing and isolation checks. */
async function rawEvents(supabase: SupabaseClient, bindings: { table: string; filter?: string }[]) {
  const events: RawEvent[] = [];
  await supabase.realtime.setAuth();
  let channel = supabase.channel(`it-raw-${randomUUID()}`, {
    config: { postgres_changes_options: { wait: true } },
  });
  for (const b of bindings) {
    channel = channel.on(
      "postgres_changes",
      { event: "*", schema: "public", table: b.table, ...(b.filter ? { filter: b.filter } : {}) },
      (p) =>
        events.push({
          at: performance.now(),
          table: p.table,
          type: p.eventType,
          row: p.new as Record<string, unknown>,
          old: p.old as Record<string, unknown>,
        }),
    );
  }
  await new Promise<void>((resolve, reject) => {
    channel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") resolve();
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT")
        reject(err ?? new Error(`raw channel ${status}`));
    });
  });
  return { events, channel };
}

async function rejectsWith(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ name: "RoomError", code });
}

const stats = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const r = (n: number) => Math.round(n);
  return {
    n: s.length,
    min: r(s[0]),
    median: r(s[Math.floor(s.length / 2)]),
    max: r(s[s.length - 1]),
  };
};

const profile = (name: string, colour = "#ff8800"): JoinProfile => ({
  displayName: name,
  avatar: "star",
  colour,
});
const queuedIds = (s: RoomSnapshot) =>
  s.queue.filter((q) => q.status === "queued").map((q) => q.song.videoId);
const roomOf = (w: Watch) => w.latest().room.id;

// ---------------------------------------------------------------------------

describe.skipIf(!ENABLED)("Supabase room client against the real project", () => {
  let tv: Device, host: Device, guest: Device, outsider: Device;
  let tvW: Watch, hostW: Watch, guestW: Watch, outsiderW: Watch;
  let code = "";
  let hostKey = "";
  let outsiderCode = "";
  let videos: { videoId: string; song: string; artist: string | null; language: string | null }[] =
    [];
  let pool: string[] = [];
  const take = () => {
    const v = pool.shift();
    if (!v) throw new Error("ran out of test videos");
    return v;
  };
  let tvRaw: Awaited<ReturnType<typeof rawEvents>>;
  let outsiderRawFiltered: Awaited<ReturnType<typeof rawEvents>>;
  let outsiderRawAll: Awaited<ReturnType<typeof rawEvents>>;

  beforeAll(async () => {
    const { data, error } = await admin!
      .from("songs")
      .select("video_id, song, artist, language, duration_seconds")
      .gte("duration_seconds", 60)
      .lte("duration_seconds", 900)
      .limit(60);
    if (error) throw error;
    videos = data.map((r) => ({
      videoId: r.video_id,
      song: r.song,
      artist: r.artist,
      language: r.language,
    }));
    pool = videos.map((v) => v.videoId);
    expect(pool.length).toBeGreaterThanOrEqual(30);
    [tv, host, guest, outsider] = await Promise.all([
      device("tv"),
      device("host"),
      device("guest"),
      device("outsider"),
    ]);
  });

  afterAll(async () => {
    for (const s of cleanup.subs) s.close();
    for (const c of cleanup.clients) await c.removeAllChannels().catch(() => {});
    if (!admin) return;
    const users = [...cleanup.users];
    const failures: string[] = [];
    const note = (what: string, e: { message: string } | null) =>
      e && failures.push(`${what}: ${e.message}`);
    if (users.length) {
      const rooms = await admin.from("rooms").select("id, status").in("created_by", users);
      note("list rooms", rooms.error);
      const roomIds = (rooms.data ?? []).map((r) => r.id as string);
      // end_room first (through a member device where we still have one), as the app would.
      for (const d of [tv, outsider].filter(Boolean)) {
        for (const id of roomIds) await d.supabase.rpc("end_room", { p_room_id: id });
      }
      if (roomIds.length) {
        note(
          "failure reports",
          (await admin.from("video_failure_reports").delete().in("room_id", roomIds)).error,
        );
        note("rooms", (await admin.from("rooms").delete().in("id", roomIds)).error);
      }
      note(
        "code misses",
        (await admin.from("room_code_misses").delete().in("user_id", users)).error,
      );
      note("user quota", (await admin.from("api_user_usage").delete().in("user_id", users)).error);
      for (const id of users) note(`user ${id}`, (await admin.auth.admin.deleteUser(id)).error);
      report.cleanup = { users: users.length, rooms: roomIds.length, failures };
    }
    if (logs.length) report.clientLogs = logs.slice(0, 30);
    console.log(`\n=== Encore integration report ===\n${JSON.stringify(report, null, 2)}\n`);
  });

  it("anonymous sign-in: works, or fails as not_configured while disabled in the project", async () => {
    const sb = createEncoreSupabaseClient(SUPABASE_URL, PUBLISHABLE, {
      persistSession: false,
      autoRefreshToken: false,
    });
    cleanup.clients.push(sb);
    const keeper = createSessionKeeper(sb);
    try {
      const [a, b] = await Promise.all([keeper(), keeper()]);
      cleanup.users.add(a.user.id);
      expect(a.user.id).toBe(b.user.id);
      expect(a.user.is_anonymous).toBe(true);
      expect((await keeper()).user.id).toBe(a.user.id);
      report.anonymousSignIn = "enabled: one sign-in, deduped, reused";
    } catch (e) {
      expect(e).toMatchObject({ name: "RoomError", code: "not_configured" });
      report.anonymousSignIn = "DISABLED in the project -> RoomError(not_configured)";
    }
  });

  it("create -> peek -> join -> claim host -> add songs: same snapshot, same order on all three", async () => {
    const created = await tv.client.createRoom("christmas");
    code = created.code;
    hostKey = created.hostKey;
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ]{4}$/);
    expect(hostKey).toMatch(/^[0-9a-f]{64}$/);

    await expect(guest.client.peekRoom(code.toLowerCase())).resolves.toEqual({
      code,
      themeId: "christmas",
      status: "lobby",
      locked: false,
    });
    await expect(guest.client.getMembership(code)).resolves.toBeNull();
    await guest.client.joinRoom(code, profile("Guest IT"));
    await guest.client.joinRoom(code, profile("Guest IT", "#00aaff")); // idempotent: profile update
    await host.client.claimHost(code, hostKey, profile("Host IT", "#aa00ff"));

    expect((await tv.client.getMembership(code))?.role).toBe("tv");
    expect((await host.client.getMembership(code))?.role).toBe("host");
    const g = await guest.client.getMembership(code);
    expect(g).toMatchObject({ role: "guest", displayName: "Guest IT", colour: "#00aaff" });

    // The outsider has a room of its own, and listens as hard as it can to everything.
    outsiderCode = (await outsider.client.createRoom("new-year")).code;
    outsiderW = watch(outsider, outsiderCode);
    outsiderRawAll = await rawEvents(outsider.supabase, [
      { table: "rooms" },
      { table: "queue_items" },
      { table: "participants" },
    ]);

    const t0 = performance.now();
    tvW = watch(tv, code);
    hostW = watch(host, code);
    guestW = watch(guest, code);
    await until(() => [tvW, hostW, guestW].every((w) => w.state() === "live"), "all three live");
    report.openToLiveMs = Math.round(performance.now() - t0);
    outsiderRawFiltered = await rawEvents(outsider.supabase, [
      { table: "rooms", filter: `id=eq.${roomOf(tvW)}` },
      { table: "queue_items", filter: `room_id=eq.${roomOf(tvW)}` },
      { table: "participants", filter: `room_id=eq.${roomOf(tvW)}` },
    ]);
    tvRaw = await rawEvents(tv.supabase, [
      { table: "queue_items", filter: `room_id=eq.${roomOf(tvW)}` },
    ]);

    const added = [take(), take(), take(), take()];
    await guestW.sub.actions.addToQueue(added[0]);
    await guestW.sub.actions.addToQueue(added[1]);
    await hostW.sub.actions.addToQueue(added[2]);
    await tvW.sub.actions.addToQueue(added[3]);

    for (const w of [tvW, hostW, guestW]) {
      await until(() => queuedIds(w.latest()).length === 4, "4 queued songs");
      expect(queuedIds(w.latest())).toEqual(added);
    }
    const s = tvW.latest();
    expect(s.room).toMatchObject({
      code,
      status: "lobby",
      playback: "idle",
      currentItemId: null,
      locked: false,
    });
    expect(s.participants.map((p) => p.role).sort()).toEqual(["guest", "host", "tv"]);
    expect(s.queue.map((q) => q.singerName)).toEqual(["Guest IT", "Guest IT", "Host IT", "TV"]);
    expect(s.queue.every((q) => q.startedAt === null && q.song.song.length > 0)).toBe(true);
    const positions = s.queue.map((q) => q.position);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(tvW.latest().me.role).toBe("tv");
    expect(hostW.latest().me.role).toBe("host");
    expect(guestW.latest().me.role).toBe("guest");
    // Same queue everywhere (ids, not just videos).
    const ids = (w: Watch) => w.latest().queue.map((q) => q.id);
    expect(ids(hostW)).toEqual(ids(tvW));
    expect(ids(guestW)).toEqual(ids(tvW));
  });

  it("Realtime under RLS: a guest's add reaches the TV (latency measured)", async () => {
    const rpcMs: number[] = [];
    const eventMs: number[] = [];
    const snapshotMs: number[] = [];
    const tvFetchesPerAdd: number[] = [];
    for (let i = 0; i < 5; i++) {
      const v = take();
      const fetchesBefore = tv.rpcCalls("room_snapshot");
      const t0 = performance.now();
      await guestW.sub.actions.addToQueue(v);
      const t1 = performance.now();
      const ev = await until(
        () => tvRaw.events.find((e) => e.type === "INSERT" && e.row.video_id === v),
        "raw INSERT on the TV",
      );
      const snap = await until(
        () => tvW.snapshots.find((x) => x.at >= t0 && queuedIds(x.s).includes(v)),
        "TV snapshot with the new song",
      );
      rpcMs.push(t1 - t0);
      eventMs.push(ev.at - t0);
      snapshotMs.push(snap.at - t0);
      await new Promise((r) => setTimeout(r, 300)); // let trailing events (room touch) settle
      tvFetchesPerAdd.push(tv.rpcCalls("room_snapshot") - fetchesBefore);
    }
    report.latency = {
      note: "ms from the guest's add_to_queue call starting",
      addRpcRoundTrip: stats(rpcMs),
      rawEventAtTv: stats(eventMs),
      snapshotDeliveredToTvListener: stats(snapshotMs),
      tvSnapshotFetchesPerAdd: tvFetchesPerAdd,
    };
    expect(Math.max(...snapshotMs)).toBeLessThan(5_000);
  });

  it("a removal (a status update now) reaches the others", async () => {
    const mine = guestW.latest().queue.filter((q) => q.participantId === guestW.latest().me.id);
    const victim = mine.at(-1)!;
    const t0 = performance.now();
    await guestW.sub.actions.removeFromQueue(victim.id);
    for (const w of [tvW, hostW]) {
      await until(
        () => !w.latest().queue.some((q) => q.id === victim.id),
        `${w === tvW ? "tv" : "host"} sees removal`,
      );
    }
    const ev = await until(
      () =>
        tvRaw.events.find(
          (e) => e.type === "UPDATE" && e.row.id === victim.id && e.row.status === "removed",
        ),
      "raw UPDATE status=removed",
    );
    report.removalEventMs = Math.round(ev.at - t0);
    expect(tvW.latest().history.some((h) => h.id === victim.id)).toBe(false); // removed songs appear nowhere
    await guestW.sub.actions.removeFromQueue(victim.id); // already removed: no-op
  });

  it("the TV can't advance in the lobby; host opens; host pause and skip reach the TV", async () => {
    await rejectsWith(tvW.sub.actions.advanceQueue(null, "done"), "not_allowed");
    await hostW.sub.actions.openRoom();
    await until(() => tvW.latest().room.status === "open", "open on the TV");
    await rejectsWith(hostW.sub.actions.advanceQueue(null, "done"), "not_allowed"); // tv only

    const first = tvW.latest().queue[0];
    await tvW.sub.actions.advanceQueue(null, "done");
    await until(() => hostW.latest().room.currentItemId === first.id, "host sees playing");
    expect(tvW.latest().queue[0]).toMatchObject({ id: first.id, status: "playing" });
    expect(tvW.latest().queue[0].startedAt).not.toBeNull();

    let t0 = performance.now();
    await hostW.sub.actions.setPlayback("paused");
    const paused = await until(
      () => tvW.snapshots.find((x) => x.at >= t0 && x.s.room.playback === "paused"),
      "TV sees pause",
    );
    const pauseMs = paused.at - t0;
    await hostW.sub.actions.setPlayback("playing");
    await until(() => tvW.latest().room.playback === "playing", "TV sees resume");

    const nonce = tvW.latest().room.restartNonce;
    await hostW.sub.actions.restartSong();
    await until(() => tvW.latest().room.restartNonce === nonce + 1, "TV sees restart");

    const next = tvW.latest().queue[1];
    t0 = performance.now();
    await hostW.sub.actions.skipSong(first.id);
    const skipped = await until(
      () => tvW.snapshots.find((x) => x.at >= t0 && x.s.room.currentItemId === next.id),
      "TV sees skip",
    );
    report.hostToTvMs = { pause: Math.round(pauseMs), skip: Math.round(skipped.at - t0) };
    expect(tvW.latest().history[0]).toMatchObject({ id: first.id, status: "skipped" });
    await hostW.sub.actions.skipSong(first.id); // stale expected item: no-op
    await new Promise((r) => setTimeout(r, 300));
    expect(tvW.latest().room.currentItemId).toBe(next.id);
  });

  it("advance twice for the same song advances once", async () => {
    const before = tvW.latest();
    const current = before.room.currentItemId!;
    const after = before.queue[1];
    await Promise.all([
      tvW.sub.actions.advanceQueue(current, "done"),
      tvW.sub.actions.advanceQueue(current, "done"),
    ]);
    await until(() => tvW.latest().room.currentItemId === after.id, "one advance");
    await new Promise((r) => setTimeout(r, 300));
    const s = tvW.latest();
    expect(s.room.currentItemId).toBe(after.id);
    expect(s.history.filter((h) => h.id === current)).toHaveLength(1);
    expect(s.history[0]).toMatchObject({ id: current, status: "done" });
    expect(s.queue.length).toBe(before.queue.length - 1);
  });

  it("a failed song is refused for the rest of the room's life", async () => {
    const s = tvW.latest();
    const current = s.queue[0];
    await tvW.sub.actions.advanceQueue(current.id, "failed");
    await until(() => tvW.latest().history[0]?.id === current.id, "failed in history");
    expect(tvW.latest().history[0].status).toBe("failed");
    await rejectsWith(guestW.sub.actions.addToQueue(current.song.videoId), "not_embeddable");
    await rejectsWith(hostW.sub.actions.addToQueue(current.song.videoId), "not_embeddable");
    // Don't leave the report for the catalogue worker to spend quota re-checking.
    const del = await admin!.from("video_failure_reports").delete().eq("room_id", s.room.id);
    expect(del.error).toBeNull();
  });

  it("a locked room refuses guests, not the host or the TV", async () => {
    await hostW.sub.actions.setLocked(true);
    await until(() => guestW.latest().room.locked, "guest sees locked");
    await rejectsWith(guestW.sub.actions.addToQueue(take()), "room_locked");
    await hostW.sub.actions.addToQueue(take());
    await tvW.sub.actions.addToQueue(take());
    await hostW.sub.actions.setLocked(false);
    await until(() => !guestW.latest().room.locked, "guest sees unlocked");
  });

  it("error codes: queue_full at 10, already_queued, song_not_found, not_allowed, profile, host key, unknown code", async () => {
    const me = () => guestW.latest().me.id;
    const mineQueued = () =>
      guestW.latest().queue.filter((q) => q.participantId === me() && q.status === "queued").length;
    // Wait for each add to show in the guest's own snapshot before counting again.
    const addAndSee = async (v: string) => {
      await guestW.sub.actions.addToQueue(v);
      await until(() => queuedIds(guestW.latest()).includes(v), "guest sees its add");
    };
    const first = take();
    await addAndSee(first);
    await rejectsWith(guestW.sub.actions.addToQueue(first), "already_queued");
    while (mineQueued() < 10) await addAndSee(take());
    await rejectsWith(guestW.sub.actions.addToQueue(take()), "queue_full");
    await hostW.sub.actions.addToQueue(take()); // hosts aren't held to the per-guest cap
    await rejectsWith(guestW.sub.actions.addToQueue("zzzzzzzzzzz"), "song_not_found");

    await rejectsWith(guestW.sub.actions.setPlayback("paused"), "not_allowed");
    await rejectsWith(guestW.sub.actions.skipSong(), "not_allowed");
    await rejectsWith(guestW.sub.actions.setLocked(true), "not_allowed");
    await rejectsWith(guestW.sub.actions.endRoom(), "not_allowed");
    await rejectsWith(guestW.sub.actions.advanceQueue(null, "done"), "not_allowed");
    const hostsItem = guestW
      .latest()
      .queue.find((q) => q.status === "queued" && q.participantId !== me())!;
    await rejectsWith(guestW.sub.actions.removeFromQueue(hostsItem.id), "not_allowed");
    await rejectsWith(guestW.sub.actions.moveInQueue(hostsItem.id, null), "not_allowed");
    await rejectsWith(hostW.sub.actions.setTheme("Not A Theme"), "unknown");

    await rejectsWith(guest.client.joinRoom(code, profile("   ")), "invalid_name");
    await rejectsWith(guest.client.joinRoom(code, profile("x".repeat(31))), "invalid_name");
    await rejectsWith(
      guest.client.joinRoom(code, { displayName: "Ok", avatar: "!!", colour: "#fff" }),
      "invalid_profile",
    );
    await rejectsWith(
      guest.client.joinRoom(code, { displayName: "Ok", avatar: "star", colour: "url(x)" }),
      "invalid_profile",
    );
    await rejectsWith(
      guest.client.claimHost(code, "0".repeat(64), profile("Guest IT")),
      "bad_host_key",
    );
    await rejectsWith(guest.client.claimTv(code, "nope"), "bad_host_key");
    await rejectsWith(guest.client.joinRoom(NO_SUCH_CODE, profile("Guest IT")), "room_not_found");
    await expect(guest.client.peekRoom(NO_SUCH_CODE)).resolves.toBeNull();
    expect(guestW.latest().me.role).toBe("guest"); // none of that changed the guest

    // A host reorders: move the last waiting song to the front of the waiting list.
    const waiting = hostW.latest().queue.filter((q) => q.status === "queued");
    await hostW.sub.actions.moveInQueue(waiting.at(-1)!.id, waiting[0].id);
    await until(
      () => hostW.latest().queue.filter((q) => q.status === "queued")[0]?.id === waiting.at(-1)!.id,
      "reordered",
    );
    await until(
      () => tvW.latest().queue.filter((q) => q.status === "queued")[0]?.id === waiting.at(-1)!.id,
      "TV reordered",
    );
  });

  it("searchCatalogue finds a real Thai song from the synced catalogue (timed)", async () => {
    const thai = videos.find((v) => v.language === "th" && /[฀-๿]/.test(v.song));
    expect(thai, "a Thai song in the test sample").toBeTruthy();
    const timings: Record<string, number> = {};
    const run = async (label: string, q: string, opts?: { language?: "th" | "any" }) => {
      const t0 = performance.now();
      const songs = await guest.client.searchCatalogue(q, opts);
      timings[label] = Math.round(performance.now() - t0);
      return songs;
    };
    const bySong = await run(`song "${thai!.song}"`, thai!.song);
    expect(bySong.map((s) => s.videoId)).toContain(thai!.videoId);
    if (thai!.artist) {
      const both = await run(`song + artist, th`, `${thai!.song} ${thai!.artist}`, {
        language: "th",
      });
      expect(both.map((s) => s.videoId)).toContain(thai!.videoId);
    }
    const typo = thai!.song.length > 4 ? thai!.song.slice(0, -1) : thai!.song;
    await run("prefix", typo);
    await run("empty (default list)", "");
    await run("broad 'ka'", "ka");
    const songs = await guest.client.getSongs([thai!.videoId, "zzzzzzzzzzz", thai!.videoId]);
    expect(songs.map((s) => s.videoId)).toEqual([thai!.videoId]);
    report.searchCatalogueMs = timings;
  });

  it("reconnect: a dropped channel is rebuilt, the client refetches, catches up, returns to live", async () => {
    const before = tv.rpcCalls("room_snapshot");
    const channel = tv.supabase.getChannels().find((c) => c.topic.includes("encore:room:"));
    expect(channel).toBeTruthy();
    const t0 = performance.now();
    await channel!.unsubscribe(); // CLOSED under the client
    await until(() => tvW.states.some((x) => x.at >= t0 && x.s === "reconnecting"), "reconnecting");
    const missed = take();
    await hostW.sub.actions.addToQueue(missed); // while the TV's channel is down
    await until(() => tvW.states.some((x) => x.at >= t0 && x.s === "live"), "live again", 20_000);
    await until(() => queuedIds(tvW.latest()).includes(missed), "TV caught up");
    expect(tv.rpcCalls("room_snapshot")).toBeGreaterThan(before);
    const channelRebuildMs = Math.round(
      tvW.states.find((x) => x.at >= t0 && x.s === "live")!.at - t0,
    );

    // The whole socket, not just the channel: realtime-js reconnects and rejoins.
    const socket = (
      tv.supabase.realtime as unknown as {
        socketAdapter?: { socket?: { conn?: { close(code?: number): void } } };
      }
    ).socketAdapter?.socket?.conn;
    let socketDropMs: number | string = "socket handle not reachable in this realtime-js version";
    if (socket) {
      const t1 = performance.now();
      socket.close(4000);
      await until(
        () => tvW.states.some((x) => x.at >= t1 && x.s !== "live"),
        "not live after socket drop",
        10_000,
      ).catch(() => null);
      await until(() => tvW.state() === "live", "live after socket drop", 30_000);
      const v = take();
      await guestW.sub.actions.addToQueue(v).catch(async (e: RoomError) => {
        if (e.code !== "queue_full") throw e;
        await hostW.sub.actions.addToQueue(v);
      });
      await until(() => queuedIds(tvW.latest()).includes(v), "TV hears after socket drop");
      socketDropMs = Math.round(performance.now() - t1);
    }
    // Coming back online also refetches.
    const n = tv.rpcCalls("room_snapshot");
    tv.env.fire("online");
    await until(() => tv.rpcCalls("room_snapshot") > n, "refetch on online");
    report.reconnect = { channelDropToLiveMs: channelRebuildMs, socketDropToEventMs: socketDropMs };
  });

  it("the YouTube routes accept a real token, refuse none, and treat an idle room as not live", async () => {
    let reachable = true;
    try {
      await fetch(`${APP_URL}/api/songs/resolve`, {
        method: "POST",
        signal: AbortSignal.timeout(5_000),
      });
    } catch {
      reachable = false;
    }
    if (!reachable) {
      report.routes = `dev server not reachable at ${APP_URL}: skipped`;
      return;
    }
    const routes: Record<string, unknown> = {};
    const noToken = await fetch(`${APP_URL}/api/songs/resolve`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: videos[0].videoId }),
    });
    routes.noToken = `${noToken.status} ${(await noToken.json()).error?.code}`;
    expect(noToken.status).toBe(401);

    const known = videos[0].videoId;
    let t0 = performance.now();
    const song = await guest.client.resolveLink(`https://www.youtube.com/watch?v=${known}`);
    routes.resolveKnownMs = Math.round(performance.now() - t0);
    expect(song.videoId).toBe(known);

    // Live search: free when cached; otherwise at most one paid search, and only when allowed.
    const norm = YT_QUERY.toLowerCase().replace(/\s+/g, " ").trim();
    const cached = await admin!
      .from("search_fallbacks")
      .select("query_norm")
      .eq("query_norm", norm)
      .limit(1);
    if ((cached.data ?? []).length > 0 || ALLOW_YOUTUBE_SEARCH) {
      t0 = performance.now();
      const results = await guest.client.searchYouTube(YT_QUERY, { limit: 5 });
      routes.searchYouTube = {
        paid: (cached.data ?? []).length === 0,
        ms: Math.round(performance.now() - t0),
        results: results.length,
      };
      expect(Array.isArray(results)).toBe(true);
    } else {
      routes.searchYouTube = "not run: not cached and ENCORE_IT_YOUTUBE_SEARCH is not 1";
    }

    // Idle rule: the outsider's room, untouched for 13 hours, no longer counts as live.
    await outsider.client.resolveLink(known); // live now: allowed
    const idleRoom = outsiderW.latest().room.id;
    const aged = await admin!
      .from("rooms")
      .update({ last_activity_at: new Date(Date.now() - 13 * 3600_000).toISOString() })
      .eq("id", idleRoom);
    expect(aged.error).toBeNull();
    await rejectsWith(outsider.client.resolveLink(known), "not_joined");
    routes.idleRoomRefused = true;
    report.routes = routes;
  });

  it("isolation: a device in another room heard nothing from this room and can read nothing of it", async () => {
    const target = roomOf(tvW);
    const leaked = [...outsiderRawAll.events, ...outsiderRawFiltered.events].filter(
      (e) => e.row?.room_id === target || e.row?.id === target || e.old?.room_id === target,
    );
    report.isolation = {
      outsiderEventsTotal: outsiderRawAll.events.length + outsiderRawFiltered.events.length,
      fromTargetRoom: leaked.length,
      tvRawEventsForComparison: tvRaw.events.length,
    };
    expect(tvRaw.events.length).toBeGreaterThan(10); // the room was busy
    expect(leaked).toEqual([]);
    expect(outsiderRawFiltered.events).toEqual([]);
    expect(outsiderW.snapshots.every((x) => x.s.room.id !== target)).toBe(true);

    const rows = await Promise.all([
      outsider.supabase.from("rooms").select("id").eq("id", target),
      outsider.supabase.from("queue_items").select("id").eq("room_id", target),
      outsider.supabase.from("participants").select("id").eq("room_id", target),
    ]);
    for (const r of rows) {
      expect(r.error).toBeNull();
      expect(r.data).toEqual([]);
    }
    const secret = await outsider.supabase.from("room_secrets").select("host_key").limit(1);
    expect(secret.data ?? []).toEqual([]);
    const catalogue = await outsider.supabase.from("catalogue_videos").select("video_id").limit(1);
    expect(catalogue.data ?? []).toEqual([]);
    const write = await outsider.supabase
      .from("queue_items")
      .update({ status: "removed" })
      .eq("room_id", target);
    expect(write.error).not.toBeNull();

    const w = watch(outsider, code);
    await until(() => w.errors.length > 0, "outsider open() error");
    expect(w.errors[0].code).toBe("not_joined");
    expect(w.snapshots).toEqual([]);
  });

  it("rate limit: 10 misses, then too_many_attempts even for a right code", async () => {
    const t = await device("attempts");
    for (let i = 0; i < 10; i++) await expect(t.client.peekRoom(NO_SUCH_CODE)).resolves.toBeNull();
    await rejectsWith(t.client.peekRoom(NO_SUCH_CODE), "too_many_attempts");
    await rejectsWith(t.client.peekRoom(code), "too_many_attempts");
    await rejectsWith(t.client.joinRoom(code, profile("Late")), "too_many_attempts");
    await rejectsWith(t.client.claimHost(code, hostKey, profile("Late")), "too_many_attempts");
    await rejectsWith(t.client.claimTv(code, hostKey), "too_many_attempts");
    expect((await tv.client.getMembership(code))?.role).toBe("tv"); // claim_tv didn't move the TV
  });

  it("Prefer: tx=rollback does not erase a recorded miss", async () => {
    const t = await device("rollback");
    const token = await t.token();
    const answers: unknown[] = [];
    for (const prefer of ["tx=rollback", "tx=rollback", "tx=rollback, return=minimal"]) {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/peek_room`, {
        method: "POST",
        headers: {
          apikey: PUBLISHABLE,
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          prefer,
        },
        body: JSON.stringify({ p_code: NO_SUCH_CODE }),
      });
      answers.push({
        prefer,
        status: res.status,
        preferenceApplied: res.headers.get("preference-applied"),
        body: await res.text(),
      });
    }
    const misses = await admin!
      .from("room_code_misses")
      .select("user_id", { count: "exact", head: true })
      .eq("user_id", t.userId);
    report.txRollback = { requests: answers, missesRecorded: misses.count };
    expect(misses.error).toBeNull();
    expect(misses.count).toBe(3);
  });

  it("too_many_rooms after 20 rooms in a day; a device with no live room is not_joined for search", async () => {
    const t = await device("rooms");
    await rejectsWith(t.client.searchCatalogue("love"), "not_joined");
    await rejectsWith(t.client.getSongs([videos[0].videoId]), "not_joined");
    let last = "";
    for (let i = 0; i < 20; i++) last = (await t.client.createRoom("christmas")).code;
    await rejectsWith(t.client.createRoom("christmas"), "too_many_rooms");
    // A new room ended the device's earlier ones: only the last is live.
    const { data } = await admin!.from("rooms").select("code, status").eq("created_by", t.userId);
    expect(data!.filter((r) => r.status !== "ended").map((r) => r.code)).toEqual([last]);
    // A malformed theme id is a client bug: unknown (checked before the cap).
    await rejectsWith(t.client.createRoom("Bad Theme"), "unknown");
  });

  it("end room: the ended snapshot reaches everyone (not an error), then every action is room_ended", async () => {
    const t0 = performance.now();
    await hostW.sub.actions.endRoom();
    for (const w of [tvW, hostW, guestW]) {
      await until(() => w.latest().room.status === "ended", "ended snapshot");
      expect(w.errors).toEqual([]);
    }
    report.endToAllMs = Math.round(
      Math.max(...[tvW, hostW, guestW].map((w) => w.snapshots.at(-1)!.at)) - t0,
    );
    const ended = tvW.latest();
    expect(ended.room).toMatchObject({
      status: "ended",
      currentItemId: null,
      playback: "idle",
      locked: true,
    });
    expect(ended.history.length).toBeGreaterThan(3);

    await hostW.sub.actions.endRoom(); // ending twice: no-op
    const queued = ended.queue.find((q) => q.status === "queued");
    const a = guestW.sub.actions;
    const h = hostW.sub.actions;
    const v = tvW.sub.actions;
    await rejectsWith(a.addToQueue(take()), "room_ended");
    if (queued) await rejectsWith(a.removeFromQueue(queued.id), "room_ended");
    if (queued) await rejectsWith(h.moveInQueue(queued.id, null), "room_ended");
    await rejectsWith(h.setPlayback("playing"), "room_ended");
    await rejectsWith(h.restartSong(), "room_ended");
    await rejectsWith(h.skipSong(), "room_ended");
    await rejectsWith(h.setLocked(false), "room_ended");
    await rejectsWith(h.setTheme("new-year"), "room_ended");
    await rejectsWith(h.openRoom(), "room_ended");
    await rejectsWith(v.advanceQueue(null, "done"), "room_ended");
    await rejectsWith(guest.client.joinRoom(code, profile("Guest IT")), "room_ended");
    await expect(guest.client.peekRoom(code)).resolves.toBeNull();
    // The recap still opens: membership and a fresh open() both work.
    expect((await guest.client.getMembership(code))?.role).toBe("guest");
    const recap = watch(guest, code);
    await until(() => recap.snapshots.length > 0, "recap snapshot");
    expect(recap.latest().room.status).toBe("ended");
    expect(recap.errors).toEqual([]);
    // The guest's only room has ended: search is closed to it.
    await rejectsWith(guest.client.searchCatalogue("love"), "not_joined");
  });
});
