// @vitest-environment node
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bridge } from "./bridge";
import { LightingEngine } from "./engine";
import { createHaClient, HaError } from "./ha";
import { parseRoles, type Roles } from "./roles";
import { decideStartup } from "./startup";
import { FAKE_TOKEN, homeStates, startFakeHa, type FakeHa } from "./testing/fake-ha";
import { FakeRoomSource } from "./testing/fake-source";
import { exampleRoles, item, playing, ROOM_ID, snap } from "./testing/fixtures";

const T0 = new Date(2026, 11, 24, 20, 0, 0).getTime();
const LIGHTS = ["light.tv_backlight", "light.living_room", "light.tree", "light.garden"];

let ha: FakeHa;
let dir: string;
beforeEach(async () => {
  ha = await startFakeHa();
  dir = await mkdtemp(join(tmpdir(), "encore-bridge-"));
});
afterEach(async () => {
  await ha.close();
  await rm(dir, { recursive: true, force: true });
});

function setup(
  opts: {
    roles?: Roles;
    noFlash?: boolean;
    source?: FakeRoomSource;
    timeoutMs?: number;
    interstitialMs?: number;
    /** Real time (for the refresh throttle) instead of the virtual clock. */
    realTime?: boolean;
    minRefreshGapMs?: number;
    repickMs?: number;
  } = {},
) {
  const roles = opts.roles ?? exampleRoles();
  const logs: string[] = [];
  const log = (l: string) => logs.push(l);
  const clock = { now: T0 };
  const client = createHaClient({
    baseUrl: ha.url,
    token: FAKE_TOKEN,
    timeoutMs: opts.timeoutMs ?? 400,
  });
  const engine = new LightingEngine({
    roles,
    noFlash: opts.noFlash ?? true,
    sink: client,
    log,
    clock: () => clock.now,
  });
  const source = opts.source ?? new FakeRoomSource();
  const stateFile = join(dir, "state.json");
  const bridge = new Bridge({
    source,
    engine,
    roles,
    reader: client,
    noFlash: opts.noFlash ?? true,
    roomsMode: "trusted",
    interstitialMs: opts.interstitialMs ?? 8000,
    stateFile,
    log,
    ...(opts.realTime ? {} : { clock: () => clock.now }),
    ...(opts.minRefreshGapMs !== undefined ? { minRefreshGapMs: opts.minRefreshGapMs } : {}),
    ...(opts.repickMs !== undefined ? { repickMs: opts.repickMs } : {}),
  });
  const refresh = async (t: number) => {
    clock.now = t;
    await bridge.refresh(t);
    await engine.idle();
  };
  /** Run ticks up to `to`, following the bridge's own wake times. */
  const advance = async (to: number) => {
    while (clock.now < to) {
      const next = await bridge.tick(clock.now);
      await engine.idle();
      clock.now = Math.min(to, Math.max(clock.now + 10, next ?? to));
    }
    await bridge.tick(clock.now);
    await engine.idle();
  };
  return { roles, logs, clock, client, engine, source, bridge, stateFile, refresh, advance };
}

const initial = Object.fromEntries(homeStates().map((s) => [s.entity_id, structuredClone(s)]));
type Seen = Record<string, unknown> & { state: string };
const stateOf = (id: string): Seen => {
  const s = ha.states.get(id)!;
  return { ...s.attributes, state: s.state };
};
const originalOf = (id: string): Seen => ({ ...initial[id].attributes, state: initial[id].state });

describe("Bridge with a fake Home Assistant", () => {
  it("snapshots the lights before the first command, and puts them back when the night ends", async () => {
    const t = setup();
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    expect(ha.calls).toEqual([]); // a lobby is followed but left alone

    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
    const first = ha.calls.findIndex((c) => c.method === "POST");
    const gets = ha.calls.slice(0, first).map((c) => `${c.method} ${c.path}`);
    // First what each light switches (membership), then the "before" snapshot.
    expect(gets).toEqual([...LIGHTS, ...LIGHTS].map((e) => `GET /api/states/${e}`));
    expect(ha.calls.every((c) => c.auth === `Bearer ${FAKE_TOKEN}`)).toBe(true);
    expect(
      JSON.parse(await readFile(t.stateFile, "utf8")).states["light.tv_backlight"],
    ).toMatchObject({
      effect: "Video",
      brightness: 200,
    });
    // room_open changed every listed light.
    for (const e of LIGHTS) expect(ha.callsFor(e).length).toBe(1);
    expect(stateOf("light.living_room").rgb_color).toEqual([31, 138, 76]); // the palette's 2nd colour

    // A song, its end, the night's end.
    t.source.set(playing("a", T0 + 2000), {}, T0 + 2000);
    await t.refresh(T0 + 2000);
    await t.advance(T0 + 20_000);
    t.source.set(snap({ status: "ended" }), {}, T0 + 30_000);
    await t.refresh(T0 + 30_000);
    await t.advance(T0 + 40_000);

    for (const e of LIGHTS) {
      const want = originalOf(e);
      const got = stateOf(e);
      expect(got.state, e).toBe(want.state);
      if (want.state === "on") expect(got.brightness, e).toBe(want.brightness);
    }
    expect(stateOf("light.tv_backlight").effect).toBe("Video");
    expect(stateOf("light.living_room").color_temp_kelvin).toBe(2700);
    expect(existsSync(t.stateFile)).toBe(false);
    expect(t.logs).toContain("lights restored");
    expect(ha.callsFor("light.office_backlight")).toEqual([]);
    expect(ha.calls.some((c) => c.path.includes("office_backlight"))).toBe(false);
    expect(ha.callsFor("light.driveway")).toEqual([]);
  });

  it("a restart mid-party keeps the real 'before' and resumes the night's look", async () => {
    const a = setup();
    a.source.set(snap({ status: "lobby" }), {}, T0);
    await a.refresh(T0);
    a.source.set(playing("a", T0 - 60_000), {}, T0 + 1000);
    await a.refresh(T0 + 1000);
    expect(stateOf("light.living_room").brightness).not.toBe(150); // party colours now
    // The process dies (no shutdown). A new one starts with the same state file.
    const b = setup({ source: a.source });
    await b.refresh(T0 + 5000);
    expect(b.logs.some((l) => l.startsWith("using the light state saved"))).toBe(true);
    expect(b.logs).toContain("cue resume song_playing: 1 frame(s)");
    // It did not re-snapshot the party colours.
    // Run A: membership + snapshot; run B: membership only (the snapshot came from the file).
    expect(ha.calls.filter((c) => c.method === "GET").length).toBe(3 * LIGHTS.length);
    b.source.set(snap({ status: "ended" }), {}, T0 + 9000);
    await b.refresh(T0 + 9000);
    await b.advance(T0 + 20_000);
    expect(stateOf("light.living_room")).toMatchObject({
      brightness: 150,
      color_temp_kelvin: 2700,
    });
    expect(stateOf("light.tree").state).toBe("off");
  });

  it("a clean shutdown mid-party restores the lights", async () => {
    const t = setup();
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
    t.clock.now = T0 + 10_000;
    await t.bridge.shutdown(3000);
    expect(stateOf("light.garden")).toMatchObject({
      brightness: 90,
      rgb_color: [255, 120, 0],
    });
    expect(stateOf("light.tree").state).toBe("off");
    expect(existsSync(t.stateFile)).toBe(false);
    expect(t.logs.at(-1)).toBe("stopped; lights restored");
  });

  it("at start with no party, lights an earlier run never restored are put back", async () => {
    const a = setup();
    a.source.set(snap({ status: "lobby" }), {}, T0);
    await a.refresh(T0);
    a.source.set(snap(), {}, T0 + 1000);
    await a.refresh(T0 + 1000);
    // Crash; the room ends while the bridge is down.
    const b = setup();
    await b.refresh(T0 + 60_000);
    await b.advance(T0 + 70_000);
    expect(b.logs.some((l) => l.includes("never restored"))).toBe(true);
    expect(stateOf("light.living_room")).toMatchObject({
      brightness: 150,
      color_temp_kelvin: 2700,
    });
    expect(existsSync(b.stateFile)).toBe(false);
  });

  it("Home Assistant down at the start: no command without a snapshot, one log line, then catches up", async () => {
    const t = setup();
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    ha.mode = "down";
    t.source.set(playing("a", T0 + 1000), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
    await t.advance(T0 + 60_000);
    expect(ha.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.logs.filter((l) => l.includes("unreachable"))).toHaveLength(1);
    ha.mode = "ok";
    await t.advance(T0 + 130_000);
    expect(t.logs).toContain("Home Assistant is back");
    expect(t.logs.some((l) => l.startsWith("saved the lights' state"))).toBe(true);
    // The look for where the night is now: the song is playing, room dimmed.
    expect(stateOf("light.living_room").brightness).toBe(51);
    expect(t.bridge.following.ready).toBe(true);
  });

  it("slow, 500 and 401 mid-party: no crash, one line per change of state, the latest look once it's back", async () => {
    const t = setup({ timeoutMs: 200 });
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);

    ha.mode = "slow";
    ha.delayMs = 1000;
    t.source.set(playing("a", T0 + 2000), {}, T0 + 2000);
    await t.refresh(T0 + 2000);
    await t.advance(T0 + 30_000);
    ha.mode = "500";
    await t.advance(T0 + 60_000);
    expect(t.logs.filter((l) => l.includes("unreachable"))).toHaveLength(1);
    ha.mode = "401";
    await t.advance(T0 + 120_000);
    expect(t.logs.filter((l) => l.includes("refused the token"))).toHaveLength(1);
    const before401 = ha.calls.length;
    await t.advance(T0 + 200_000); // within the 5-minute backoff: no hammering
    expect(ha.calls.length - before401).toBeLessThanOrEqual(1);

    ha.mode = "ok";
    await t.advance(T0 + 500_000);
    expect(t.logs).toContain("Home Assistant is back");
    // Song is playing: everything caught up to the latest look, not a backlog.
    expect(stateOf("light.living_room").brightness).toBe(51);
    expect(stateOf("light.tv_backlight").effect).toBe("Video");
  });

  it("the database going away: lights hold, one log line, follows again when it's back", async () => {
    const t = setup();
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
    const posts = ha.serviceCalls().length;
    t.source.failing = true;
    for (let i = 2; i < 10; i++) await t.refresh(T0 + i * 5000);
    expect(t.logs.filter((l) => l.startsWith("database unreachable"))).toHaveLength(1);
    expect(ha.serviceCalls().length).toBe(posts); // no house lights: the party isn't over
    t.source.failing = false;
    t.source.set(playing("a", T0 + 60_000), {}, T0 + 60_000);
    await t.refresh(T0 + 60_000);
    expect(t.logs).toContain("database reachable again");
    expect(t.logs.some((l) => l.startsWith("cue singer_up"))).toBe(true);
  });

  it("follows the room on the trusted screen, not a stranger's newer one", async () => {
    const t = setup();
    const home = snap({}, [], "aaaaaaaa-0000-4000-8000-000000000001");
    const stranger = snap({ code: "ZZZZ" }, [], "bbbbbbbb-0000-4000-8000-000000000002");
    t.source.anyTrustedScreen = true;
    t.source.set(home, { tvTrusted: true, openedAt: T0 - 600_000 }, T0);
    t.source.set(stranger, { openedAt: T0 - 1000, tvTrusted: false }, T0);
    await t.refresh(T0);
    expect(t.bridge.following.roomId).toBe(home.room.id);
    expect(t.source.watched.at(-1)).toBe(home.room.id);
  });

  it("a backlight change still waiting for its rate limit never lands mid-song", async () => {
    const roles = parseRoles({
      lights: [
        {
          entity: "light.tv_backlight",
          role: "backlight",
          min_interval_seconds: 5,
          during_song: "hold",
        },
      ],
    });
    const t = setup({ roles, interstitialMs: 1000 });
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 100);
    await t.refresh(T0 + 100); // room_open: sent
    t.source.set(playing("a", T0 + 1000), {}, T0 + 1000);
    await t.refresh(T0 + 1000); // singer_up: waits for the 5 s interval
    expect(t.engine.gate.pendingFor("light.tv_backlight")).toBeDefined();
    await t.advance(T0 + 60_000); // song_playing at +1 s drops it
    expect(ha.callsFor("light.tv_backlight")).toHaveLength(1);
    expect(t.engine.gate.hasPending()).toBe(false);
  });

  it("an entity Home Assistant doesn't know is left alone for the night with one line; the rest work", async () => {
    const roles = parseRoles({
      lights: [
        { entity: "light.living_room", role: "room", max_per_minute: 60 },
        { entity: "light.gone", role: "accent" },
      ],
    });
    const t = setup({ roles });
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
    expect(t.logs).toContain(
      "leaving light.gone alone tonight: it was unavailable when the party started",
    );
    expect(ha.callsFor("light.gone")).toEqual([]); // not even tried
    expect(ha.callsFor("light.living_room")).toHaveLength(1);
    t.source.set(snap({}, [item("x")]), {}, T0 + 5000);
    await t.refresh(T0 + 5000);
  });
});

describe("Bridge: scenes and groups (membership)", () => {
  const BG = "light.living_room";
  const opened = async (t: ReturnType<typeof setup>) => {
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
  };

  it("a light group containing light.office_backlight is refused, with one line, and never called", async () => {
    ha.states.get(BG)!.attributes.entity_id = ["light.hue_1", "light.office_backlight"];
    const t = setup();
    await opened(t);
    t.source.set(playing("a", T0 + 2000), {}, T0 + 2000);
    await t.refresh(T0 + 2000);
    await t.advance(T0 + 30_000);
    expect(t.logs.filter((l) => l.startsWith(`refusing ${BG}`))).toEqual([
      `refusing ${BG}: it includes light.office_backlight (denied in lights.json)`,
    ]);
    expect(ha.callsFor(BG)).toEqual([]);
    expect(ha.callsFor("light.tv_backlight").length).toBeGreaterThan(0); // the rest work
  });

  it("a group of lamps listed as members is used, and each lamp's limit counts", async () => {
    ha.states.get(BG)!.attributes.entity_id = ["light.hue_1", "light.hue_2"];
    const roles = parseRoles({
      lights: [
        { entity: BG, role: "room", max_per_minute: 60 },
        { entity: "light.hue_1", role: "member", max_per_minute: 60 },
        { entity: "light.hue_2", role: "member", max_per_minute: 2 },
      ],
    });
    const t = setup({ roles });
    await opened(t); // room_open: 1 call
    t.source.set(playing("a", T0 + 2000), {}, T0 + 2000);
    await t.refresh(T0 + 2000); // singer_up: 2nd call; hue_2 is now at 2 a minute
    await t.advance(T0 + 30_000); // song_playing has to wait for hue_2's minute
    expect(ha.callsFor(BG)).toHaveLength(2);
    await t.advance(T0 + 70_000);
    expect(ha.callsFor(BG)).toHaveLength(3);
  });

  it("a scene with an unlisted member, or with no member list, is refused; its light gets colours", async () => {
    const roles = parseRoles({
      lights: [
        {
          entity: BG,
          role: "room",
          max_per_minute: 60,
          scenes: { room_open: "scene.everything", singer_up: "scene.living_room_bright" },
        },
      ],
    });
    ha.states.get("scene.everything")!.attributes.entity_id = [BG, "light.kitchen"];
    const t = setup({ roles });
    await opened(t);
    t.source.set(playing("a", T0 + 3000), {}, T0 + 3000);
    await t.refresh(T0 + 3000);
    expect(t.logs).toContain(
      "refusing scene.everything: it includes light.kitchen, which the roles file doesn't list",
    );
    expect(t.logs).toContain(
      "refusing scene.living_room_bright: it lists no lights, so what it switches can't be checked",
    );
    expect(ha.serviceCalls().some((c) => c.path.startsWith("/api/services/scene/"))).toBe(false);
    expect(ha.callsFor(BG).map((c) => c.path)).toEqual([
      "/api/services/light/turn_on",
      "/api/services/light/turn_on",
    ]);
  });

  it("membership changing after startup: re-read every 10 minutes, refused from then on", async () => {
    const roles = parseRoles({
      lights: [
        {
          entity: BG,
          role: "room",
          max_per_minute: 60,
          scenes: { song_playing: "scene.everything" },
        },
      ],
      deny: ["light.office_backlight"],
    });
    ha.states.get("scene.everything")!.attributes.entity_id = [BG];
    const t = setup({ roles });
    await opened(t);
    t.source.set(playing("a", T0 + 2000), {}, T0 + 2000);
    await t.refresh(T0 + 2000);
    await t.advance(T0 + 20_000);
    const scene = () => ha.serviceCalls().filter((c) => c.path === "/api/services/scene/turn_on");
    expect(scene()).toHaveLength(1); // song_playing used the scene
    // Someone adds the denied backlight to the scene in Home Assistant.
    ha.states.get("scene.everything")!.attributes.entity_id = [BG, "light.office_backlight"];
    await t.advance(T0 + 11 * 60_000);
    expect(t.logs).toContain(
      "refusing scene.everything: it includes light.office_backlight (denied in lights.json)",
    );
    const next = snap({ currentItemId: "b", playback: "playing" }, [
      item("b", { status: "playing", startedAt: T0 + 12 * 60_000 }),
      item("a", { status: "skipped" }),
    ]);
    t.source.set(next, {}, T0 + 12 * 60_000);
    await t.refresh(T0 + 12 * 60_000);
    await t.advance(T0 + 13 * 60_000);
    expect(scene()).toHaveLength(1); // not called again
    expect(ha.callsFor(BG).at(-1)!.body).toMatchObject({ brightness: 51 }); // colours instead
  });
});

describe("Bridge: robustness", () => {
  it("a light unavailable when the party starts is left alone all night, restore included", async () => {
    ha.states.get("light.tree")!.state = "unavailable";
    const t = setup();
    t.source.set(snap({ status: "lobby" }), {}, T0);
    await t.refresh(T0);
    t.source.set(snap(), {}, T0 + 1000);
    await t.refresh(T0 + 1000);
    ha.states.get("light.tree")!.state = "off"; // back mid-party
    t.source.set(playing("a", T0 + 2000), {}, T0 + 2000);
    await t.refresh(T0 + 2000);
    await t.advance(T0 + 20_000);
    t.source.set(snap({ status: "ended" }), {}, T0 + 30_000);
    await t.refresh(T0 + 30_000);
    await t.advance(T0 + 40_000);
    expect(ha.callsFor("light.tree")).toEqual([]);
    expect(t.logs.filter((l) => l.startsWith("leaving light.tree"))).toHaveLength(1);
    expect(t.logs).toContain("lights restored");
    // The next party includes it again.
    t.source.set(snap({ status: "lobby" }), {}, T0 + 50_000);
    await t.refresh(T0 + 50_000);
    t.source.set(snap(), {}, T0 + 51_000);
    await t.refresh(T0 + 51_000);
    expect(ha.callsFor("light.tree")).toHaveLength(1);
  });

  it("a saved state over 24 hours old is deleted, not restored", async () => {
    const t = setup();
    await writeFile(
      t.stateFile,
      JSON.stringify({
        version: 1,
        roomId: null,
        takenAt: new Date(T0 - 25 * 3600_000).toISOString(),
        states: {
          "light.living_room": {
            state: "off",
            brightness: null,
            colorMode: null,
            rgb: null,
            colorTempKelvin: null,
            effect: null,
          },
        },
      }),
    );
    await t.refresh(T0);
    await t.advance(T0 + 10_000);
    expect(t.logs.some((l) => /over 24 hours old; deleting it, not restoring it/.test(l))).toBe(
      true,
    );
    expect(ha.serviceCalls()).toEqual([]);
    expect(existsSync(t.stateFile)).toBe(false);
  });

  it("however many events arrive, refreshes are at least the minimum gap apart", async () => {
    const t = setup({ realTime: true, minRefreshGapMs: 300 });
    t.source.set(snap({ status: "lobby" }));
    await t.bridge.refresh(Date.now());
    const before = t.source.snapshotReads;
    const started = Date.now();
    const asked: Promise<void>[] = [];
    while (Date.now() - started < 900) {
      t.source.emit(); // a Realtime event
      asked.push(t.bridge.requestRefresh());
      await new Promise((r) => setTimeout(r, 15));
    }
    await Promise.all(asked);
    const refreshes = t.source.snapshotReads - before;
    expect(asked.length).toBeGreaterThan(30);
    expect(refreshes).toBeGreaterThanOrEqual(2);
    expect(refreshes).toBeLessThanOrEqual(5); // ~900 ms / 300 ms, plus the trailing one
  });

  it("once a room is followed, its events read only that room; re-picks are slow, or when it ends", async () => {
    const t = setup({ realTime: true, minRefreshGapMs: 0, repickMs: 1500 });
    t.source.set(snap());
    await t.bridge.refresh(Date.now());
    expect(t.source.watched.at(-1)).toBe(ROOM_ID); // the source filters to this room
    const picks = t.source.reads;
    // Each request waits out the 150 ms debounce: three take ~450 ms, inside the window.
    for (let i = 0; i < 3; i++) await t.bridge.requestRefresh();
    expect(t.source.reads).toBe(picks); // no re-pick on the followed room's events
    await new Promise((r) => setTimeout(r, 1100));
    await t.bridge.requestRefresh();
    expect(t.source.reads).toBe(picks + 1); // the slow periodic re-pick
    t.source.set(snap({ status: "ended" }));
    await t.bridge.requestRefresh(); // reads the room: ended
    await t.bridge.requestRefresh();
    expect(t.source.reads).toBeGreaterThanOrEqual(picks + 2); // re-picked at once
    expect(t.bridge.following.roomId).toBeNull();
  });
});

describe("Home Assistant client", () => {
  it("POSTs the service with the bearer token and entity_id; GETs states", async () => {
    const c = createHaClient({ baseUrl: `${ha.url}/`, token: FAKE_TOKEN });
    await c.call({
      entity: "light.living_room",
      target: "light.living_room",
      domain: "light",
      service: "turn_on",
      data: { rgb_color: [1, 2, 3], brightness: 10, transition: 2 },
    });
    expect(ha.calls[0]).toMatchObject({
      method: "POST",
      path: "/api/services/light/turn_on",
      auth: `Bearer ${FAKE_TOKEN}`,
      body: { entity_id: "light.living_room", rgb_color: [1, 2, 3], brightness: 10, transition: 2 },
    });
    expect((await c.getState("light.living_room"))?.state).toBe("on");
    expect(await c.getState("light.nope")).toBeNull();
    expect((await c.listStates()).length).toBe(homeStates().length);
  });

  it("classifies failures, and never puts the token in an error", async () => {
    const c = createHaClient({ baseUrl: ha.url, token: FAKE_TOKEN, timeoutMs: 150 });
    const kind = async () => {
      try {
        await c.ping();
        return "ok";
      } catch (e) {
        expect(String((e as Error).message)).not.toContain(FAKE_TOKEN);
        return (e as HaError).kind;
      }
    };
    expect(await kind()).toBe("ok");
    ha.mode = "slow";
    ha.delayMs = 600;
    expect(await kind()).toBe("timeout");
    ha.mode = "down";
    expect(await kind()).toBe("network");
    ha.mode = "401";
    expect(await kind()).toBe("unauthorized");
    ha.mode = "500";
    expect(await kind()).toBe("server");
    const wrong = createHaClient({ baseUrl: ha.url, token: "x".repeat(40) });
    ha.mode = "ok";
    await expect(wrong.ping()).rejects.toMatchObject({ kind: "unauthorized" });
    const nowhere = createHaClient({
      baseUrl: "http://127.0.0.1:9",
      token: FAKE_TOKEN,
      timeoutMs: 500,
    });
    await expect(nowhere.ping()).rejects.toMatchObject({ kind: "network" });
  });
});

describe("decideStartup", () => {
  const roles = exampleRoles();
  const base = {
    haToken: FAKE_TOKEN,
    dryRun: false,
    supabaseConfigured: true,
    lightsFile: "/x/lights.json",
    roles,
  };

  it("no token: idle with one clear line (unless a dry run)", () => {
    const s = decideStartup({ ...base, haToken: null });
    expect(s).toEqual({ run: false, reason: expect.stringMatching(/^ENCORE_HA_TOKEN is not set/) });
    expect(decideStartup({ ...base, haToken: null, dryRun: true })).toEqual({ run: true });
  });

  it("no roles file, a bad one, or one with no active light: idle and say why", () => {
    expect(decideStartup({ ...base, roles: null })).toMatchObject({
      run: false,
      reason: expect.stringMatching(/copy bridge\/lights.example.json/),
    });
    expect(decideStartup({ ...base, roles: new Error("roles file is invalid: x") })).toMatchObject({
      run: false,
    });
    expect(decideStartup({ ...base, roles: parseRoles({ lights: [] }) })).toMatchObject({
      run: false,
    });
    expect(decideStartup({ ...base, supabaseConfigured: false })).toMatchObject({
      run: false,
      reason: expect.stringMatching(/no rooms to follow/),
    });
    expect(decideStartup(base)).toEqual({ run: true });
  });
});

void ROOM_ID;
