// @vitest-environment node
/**
 * A whole New Year's Eve party, from recorded snapshots, through the real bridge
 * against the fake Home Assistant: open -> three songs with crowd scores -> the
 * midnight countdown -> the night ends. Checks the call log is sensible and
 * rate-limited. LIGHTING_PARTY_LOG=1 prints the call log.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bridge } from "./bridge";
import { LightingEngine } from "./engine";
import { createHaClient } from "./ha";
import { FAKE_TOKEN, homeStates, startFakeHa, type FakeHa } from "./testing/fake-ha";
import { FakeRoomSource } from "./testing/fake-source";
import { exampleRoles, item, snap, type Item } from "./testing/fixtures";
import type { LightingSnapshot } from "./types";

const at = (h: number, m: number, s = 0, day = 31) =>
  h < 12 ? new Date(2027, 0, 1, h, m, s).getTime() : new Date(2026, 11, day, h, m, s).getTime();
const MIDNIGHT = new Date(2027, 0, 1, 0, 0, 0).getTime();
const NY = { themeId: "new-year" };

const song = (id: string, who: Partial<Item>, start: number, over: Partial<Item> = {}): Item =>
  item(id, { startedAt: start, ...who, ...over });
const anna = { participantId: "p-anna", singerName: "Anna" };
const ben = { participantId: "p-ben", singerName: "Ben" };
const gran = { participantId: "p-host", singerName: "Grandma" };

/** The recorded snapshots: what the bridge read from the database, and when. */
function recording(): { at: number; snap: LightingSnapshot; what: string }[] {
  const s1 = at(23, 32);
  const s2 = at(23, 35, 30);
  const s3 = at(23, 39);
  const done = (i: Item, score: number, n: number): Item => ({
    ...i,
    status: "done",
    crowdScore: score,
    ratingCount: n,
  });
  const one = song("s1", anna, s1);
  const two = song("s2", ben, s2);
  const three = song("s3", gran, s3);
  const cur = (i: Item, ...history: Item[]) =>
    snap({ ...NY, currentItemId: i.id, playback: "playing" }, [
      { ...i, status: "playing" },
      ...history,
    ]);
  return [
    { at: at(23, 30), snap: snap({ ...NY, status: "lobby" }), what: "TV creates the room" },
    { at: at(23, 31), snap: snap(NY), what: "host starts the party" },
    { at: s1, snap: cur(one), what: "Anna up" },
    {
      at: s1 + 90_000,
      snap: cur({ ...one, crowdScore: 4.5, ratingCount: 3 }),
      what: "votes during the song",
    },
    { at: s2, snap: cur(two, done(one, 4.6, 5)), what: "Anna done, Ben up" },
    { at: s2 + 1500, snap: cur(two, done(one, 4.8, 6)), what: "a late vote for Anna" },
    {
      at: s3,
      snap: cur(three, done(two, 2.1, 4), done(one, 4.8, 6)),
      what: "Ben done, Grandma up",
    },
    {
      at: at(23, 43),
      snap: snap(NY, [done(three, 3.5, 5), done(two, 2.1, 4), done(one, 4.8, 6)]),
      what: "Grandma done, queue empty",
    },
    { at: at(23, 59, 45), snap: snap(NY, [done(three, 3.5, 5)]), what: "waiting for midnight" },
    { at: at(0, 5), snap: snap({ ...NY, status: "ended" }), what: "host ends the night" },
  ];
}

let ha: FakeHa;
let dir: string;
beforeEach(async () => {
  ha = await startFakeHa();
  dir = await mkdtemp(join(tmpdir(), "encore-party-"));
});
afterEach(async () => {
  await ha.close();
  await rm(dir, { recursive: true, force: true });
});

async function party(noFlash: boolean) {
  const roles = exampleRoles();
  const logs: string[] = [];
  const clock = { now: at(23, 30) };
  const client = createHaClient({ baseUrl: ha.url, token: FAKE_TOKEN, timeoutMs: 1000 });
  const engine = new LightingEngine({
    roles,
    noFlash,
    sink: client,
    log: (l) => logs.push(l),
    clock: () => clock.now,
  });
  const source = new FakeRoomSource();
  const bridge = new Bridge({
    source,
    engine,
    roles,
    reader: client,
    noFlash,
    roomsMode: "trusted",
    interstitialMs: 8000,
    stateFile: join(dir, `state-${noFlash}.json`),
    log: (l) => logs.push(`${new Date(clock.now).toTimeString().slice(0, 8)} ${l}`),
    clock: () => clock.now,
  });
  const steps = recording();
  const end = at(0, 6);
  let i = 0;
  while (clock.now < end) {
    if (i < steps.length && steps[i].at <= clock.now) {
      source.set(steps[i].snap, {}, steps[i].at);
      await bridge.refresh(clock.now);
      await engine.idle();
      i++;
      continue;
    }
    const next = await bridge.tick(clock.now);
    await engine.idle();
    const nextStep = steps[i]?.at ?? end;
    clock.now = Math.min(nextStep, end, Math.max(clock.now + 10, next ?? nextStep));
  }
  await bridge.tick(clock.now);
  await engine.idle();
  return { logs, engine, roles };
}

const DV = "light.tv_backlight";

describe("a New Year's Eve party, end to end", () => {
  for (const noFlash of [true, false])
    it(`no-flash ${noFlash ? "on (default)" : "off"}: the right cues, rate-limited, lights back at the end`, async () => {
      const { logs, engine } = await party(noFlash);
      const sent = engine.sent;
      if (process.env.LIGHTING_PARTY_LOG) {
        console.log(logs.join("\n"));
        for (const s of sent)
          console.log(
            `${new Date(s.at).toTimeString().slice(0, 8)}.${String(s.at % 1000).padStart(3, "0")} ${s.cmd.service} ${s.cmd.target} ${JSON.stringify(s.cmd.data)} [${s.label}${s.flash ? ` ${s.flash}` : ""}]`,
          );
      }

      // Every command reached Home Assistant and succeeded.
      expect(ha.serviceCalls()).toHaveLength(sent.length);
      expect(logs.some((l) => /unreachable|refused/i.test(l))).toBe(false);

      // The cues, in order.
      const cues = logs
        .filter((l) => / cue /.test(l))
        .map((l) => l.slice(9).replace(/: \d+ frame\(s\)$/, ""));
      expect(cues).toEqual([
        "cue room_open",
        "cue singer_up (Anna, #FF7AA2)",
        "cue song_playing",
        "cue song_ends (score 4.8 from 6)",
        "cue singer_up (Ben, rebeccapurple)",
        "cue song_playing",
        "cue song_ends (score 2.1 from 4)",
        "cue singer_up (Grandma)", // a name the host typed: the theme palette, not the host's colour
        "cue song_playing",
        "cue song_ends (score 3.5 from 5)",
        ...Array.from({ length: 10 }, (_, k) => `cue countdown ${10 - k}`),
        "cue midnight",
        "cue resume room_open",
        "cue house_lights: the night is over; restoring the lights",
      ]);

      // Never: the denied backlight, or a leave_alone light.
      expect(ha.callsFor("light.office_backlight")).toEqual([]);
      expect(ha.calls.some((c) => c.path.includes("office_backlight"))).toBe(false);
      expect(ha.callsFor("light.driveway")).toEqual([]);

      // The TV backlight: at most 10 a rolling minute, 3 s apart, and nothing while a song plays
      // except handing it back to its video mode as the song starts.
      const dv = sent.filter((s) => s.cmd.entity === DV);
      for (const s of dv)
        expect(dv.filter((x) => x.at > s.at - 60_000 && x.at <= s.at).length).toBeLessThanOrEqual(
          10,
        );
      for (let k = 1; k < dv.length; k++)
        expect(dv[k].at - dv[k - 1].at).toBeGreaterThanOrEqual(3000);
      const songs = [
        [at(23, 32) + 8000, at(23, 35, 30)],
        [at(23, 35, 30) + 8000, at(23, 39)],
        [at(23, 39) + 8000, at(23, 43)],
      ];
      for (const [from, to] of songs) {
        const during = dv.filter((s) => s.at >= from && s.at < to);
        expect(during.map((s) => s.cmd.data.effect)).toEqual(["Video"]);
      }

      // Flashes: none with no-flash; otherwise never more than 3 a second.
      const ons = [...new Set(sent.filter((s) => s.flash === "on").map((s) => s.at))];
      if (noFlash) expect(sent.some((s) => s.flash)).toBe(false);
      else {
        expect(ons.length).toBeGreaterThan(10);
        for (const t of ons)
          expect(ons.filter((u) => u >= t && u < t + 1000).length).toBeLessThanOrEqual(3);
      }
      // Global: never more than 10 commands in any second.
      for (const s of sent)
        expect(sent.filter((x) => x.at >= s.at && x.at < s.at + 1000).length).toBeLessThanOrEqual(
          10,
        );
      // Sensible volume for a 35-minute party.
      expect(sent.length).toBeLessThan(noFlash ? 90 : 160);

      // The countdown ran in the last 10 seconds and the burst came at midnight.
      const mid = sent.filter((s) => s.label.startsWith("midnight"));
      expect(Math.min(...mid.map((s) => s.at))).toBe(MIDNIGHT);
      expect(
        sent
          .filter((s) => s.label.startsWith("countdown"))
          .every((s) => s.at >= MIDNIGHT - 10_000 && s.at < MIDNIGHT),
      ).toBe(true);

      // The end: every light exactly as before the party.
      for (const s of homeStates().filter((x) => x.entity_id.startsWith("light."))) {
        const now = ha.states.get(s.entity_id)!;
        expect(now.state, s.entity_id).toBe(s.state);
        if (s.state === "on")
          expect(now.attributes.brightness, s.entity_id).toBe(s.attributes.brightness);
      }
      expect(logs.at(-1)).toMatch(/lights restored$/);
    });
});
