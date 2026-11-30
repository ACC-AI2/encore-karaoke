// @vitest-environment node
import { describe, expect, it } from "vitest";
import { THEMES, getTheme } from "@/themes";
import { parseColour, toHaBrightness } from "./colour";
import type { Cue } from "./cues";
import { FLASH_PERIOD_MS, planCue, planRestore, scoreLevel, type PlanContext } from "./plan";
import { parseRoles } from "./roles";
import { toSavedState, type SavedStates } from "./snapshot";
import { exampleRoles } from "./testing/fixtures";
import { homeStates } from "./testing/fake-ha";
import type { PlannedFrame } from "./types";

const roles = exampleRoles();
const saved: SavedStates = {
  version: 1,
  roomId: "r",
  takenAt: "2026-12-24T12:00:00.000Z",
  states: Object.fromEntries(
    homeStates()
      .filter((s) => roles.active.some((e) => e.entity === s.entity_id))
      .map((s) => [s.entity_id, toSavedState(s)!]),
  ),
};

const ctx = (themeId: string, noFlash: boolean, over: Partial<PlanContext> = {}): PlanContext => ({
  theme: getTheme(themeId),
  roles,
  noFlash,
  saved,
  ...over,
});

const ALL_CUES: Cue[] = [
  { kind: "room_open" },
  { kind: "singer_up", itemId: "a", singerName: "Anna", singerColour: "#FF7AA2" },
  { kind: "singer_up", itemId: "b", singerName: "Grandma", singerColour: null },
  { kind: "song_playing", itemId: "a" },
  { kind: "song_ends", itemId: "a", score: 4.6, ratingCount: 5 },
  { kind: "song_ends", itemId: "a", score: null, ratingCount: 0 },
  { kind: "idle" },
  { kind: "countdown", secondsLeft: 10, first: true },
  { kind: "countdown", secondsLeft: 9, first: false },
  { kind: "midnight" },
  { kind: "house_lights", restore: true },
  { kind: "house_lights", restore: false },
  { kind: "resume", look: "song_playing", singerColour: null },
  { kind: "resume", look: "singer_up", singerColour: "#FF7AA2" },
];

const cmdsFor = (frames: PlannedFrame[], entity: string) =>
  frames.flatMap((f) => f.commands.filter((c) => c.entity === entity).map((c) => ({ ...c, f })));

const DV = "light.tv_backlight";
const HUE = "light.living_room";
const TREE = "light.tree";
const PERM = "light.garden";

describe("planCue, every cue for every theme", () => {
  for (const theme of THEMES)
    for (const noFlash of [true, false])
      it(`${theme.id}, no-flash ${noFlash ? "on" : "off"}: only listed lights, flashes only where allowed`, () => {
        for (const cue of ALL_CUES) {
          const frames = planCue(cue, ctx(theme.id, noFlash));
          for (const f of frames) {
            for (const c of f.commands) {
              expect(roles.allowedTargets.has(c.target), `${cue.kind} -> ${c.target}`).toBe(true);
              expect(c.target).not.toBe("light.office_backlight");
              expect(c.target).not.toBe("light.driveway");
              if (c.data.brightness !== undefined) {
                expect(c.data.brightness).toBeGreaterThanOrEqual(0);
                expect(c.data.brightness).toBeLessThanOrEqual(255);
              }
            }
            if (f.flash) {
              expect(noFlash, `${cue.kind} flashed in no-flash`).toBe(false);
              // Only the flashing accent (60 a minute, not steady_only) ever flashes.
              expect(f.commands.map((c) => c.entity)).toEqual([PERM]);
            }
          }
          // Flash frames: at most 2 "on" frames in any second (well under 3).
          const ons = frames.filter((f) => f.flash?.phase === "on").map((f) => f.offsetMs);
          for (const t of ons)
            expect(ons.filter((u) => u >= t && u < t + 1000).length).toBeLessThanOrEqual(2);
          // The backlight: at most one command per cue.
          expect(cmdsFor(frames, DV).length, `${cue.kind} backlight`).toBeLessThanOrEqual(1);
        }
      });
});

describe("planCue, by role", () => {
  it("room_open: theme palette dealt round the lights, 4 s fade", () => {
    const frames = planCue({ kind: "room_open" }, ctx("christmas", true));
    expect(frames).toHaveLength(1);
    const step = getTheme("christmas").lights.room_open;
    expect(frames[0].commands.map((c) => [c.entity, c.data])).toEqual(
      [DV, HUE, TREE, PERM].map((e, i) => [
        e,
        {
          rgb_color: parseColour(step.colours[i % step.colours.length]),
          brightness: toHaBrightness(step.brightness),
          transition: 4,
        },
      ]),
    );
  });

  it("singer_up: accents flash the singer's colour, room rises in the theme colour, backlight takes the singer's colour", () => {
    const anna: Cue = {
      kind: "singer_up",
      itemId: "a",
      singerName: "Anna",
      singerColour: "#FF7AA2",
    };
    const frames = planCue(anna, ctx("classic", false));
    const pink = [255, 122, 162];
    expect(cmdsFor(frames, DV).map((c) => c.data.rgb_color)).toEqual([pink]);
    expect(cmdsFor(frames, TREE).map((c) => c.data.rgb_color)).toEqual([pink]); // steady_only
    expect(cmdsFor(frames, HUE).map((c) => c.data)).toEqual([
      { rgb_color: parseColour("#FFB23F"), brightness: toHaBrightness(80), transition: 1 },
    ]);
    const perm = cmdsFor(frames, PERM);
    expect(
      perm.map((c) => [c.f.offsetMs, c.f.flash?.phase ?? "steady", c.data.brightness]),
    ).toEqual([
      [0, "on", 255],
      [250, "off", toHaBrightness(25)],
      [500, "on", 255],
      [750, "off", toHaBrightness(25)],
      [1000, "steady", toHaBrightness(80)],
    ]);
    expect(perm.every((c) => c.data.rgb_color?.join() === pink.join())).toBe(true);
    // No-flash: the accent gets one steady change instead.
    const calm = planCue(anna, ctx("classic", true));
    expect(calm.some((f) => f.flash)).toBe(false);
    expect(cmdsFor(calm, PERM)).toHaveLength(1);
  });

  it("singer_up for someone without a readable colour falls back to the theme's", () => {
    const frames = planCue(
      { kind: "singer_up", itemId: "b", singerName: "Ben", singerColour: "rebeccapurple" },
      ctx("christmas", true),
    );
    expect(cmdsFor(frames, DV)[0].data.rgb_color).toEqual(parseColour("#F7C65B"));
  });

  it("song_playing: room dims to 20 %, accents hold the theme colour, backlight goes back to its video mode", () => {
    const frames = planCue({ kind: "song_playing", itemId: "a" }, ctx("christmas", true));
    expect(cmdsFor(frames, HUE)[0].data.brightness).toBe(toHaBrightness(20));
    expect(cmdsFor(frames, TREE)[0].data.brightness).toBe(toHaBrightness(70));
    expect(cmdsFor(frames, DV)[0]).toMatchObject({
      service: "turn_on",
      data: { effect: "Video", brightness: 200, transition: 2 },
    });
    // during_song "hold": no backlight command at all; "off": turned off.
    for (const [during, expected] of [
      ["hold", []],
      ["off", ["turn_off"]],
    ] as const) {
      const r = parseRoles({ lights: [{ entity: DV, role: "backlight", during_song: during }] });
      const f = planCue(
        { kind: "song_playing", itemId: "a" },
        ctx("christmas", true, { roles: r }),
      );
      expect(cmdsFor(f, DV).map((c) => c.service)).toEqual(expected);
    }
  });

  it("song_ends: bigger for a higher crowd score", () => {
    const level = (score: number | null) => {
      const frames = planCue(
        { kind: "song_ends", itemId: "a", score, ratingCount: 3 },
        ctx("new-year", false),
      );
      return {
        flashes: frames.filter((f) => f.flash?.phase === "on").length,
        lift: cmdsFor(frames, HUE)[0].data.brightness,
        last: frames.at(-1)!.offsetMs,
      };
    };
    expect(level(5)).toEqual({ flashes: 3, lift: toHaBrightness(95), last: 4000 });
    expect(level(1)).toEqual({ flashes: 1, lift: toHaBrightness(57), last: 4000 });
    expect(level(null).flashes).toBe(2);
    expect(level(3).flashes).toBe(2);
    expect(scoreLevel(9)).toBe(1);
    // Settles back on the palette; the backlight doesn't spend a second command.
    const frames = planCue(
      { kind: "song_ends", itemId: "a", score: 5, ratingCount: 3 },
      ctx("new-year", false),
    );
    expect(cmdsFor(frames, HUE).map((c) => c.f.offsetMs)).toEqual([0, 4000]);
    expect(
      cmdsFor(frames, PERM)
        .filter((c) => !c.f.flash)
        .map((c) => c.f.offsetMs),
    ).toEqual([3 * FLASH_PERIOD_MS]);
    expect(cmdsFor(frames, DV)).toHaveLength(1);
  });

  it("countdown: the first second hushes the room, then the accent pulses; no-flash makes it one steady change", () => {
    const first = planCue(
      { kind: "countdown", secondsLeft: 10, first: true },
      ctx("new-year", false),
    );
    expect(cmdsFor(first, HUE)[0].data.brightness).toBe(toHaBrightness(50));
    expect(first.filter((f) => f.flash?.phase === "on")).toHaveLength(1);
    const later = planCue(
      { kind: "countdown", secondsLeft: 4, first: false },
      ctx("new-year", false),
    );
    expect(later.flatMap((f) => f.commands.map((c) => c.entity))).toEqual([PERM, PERM]);
    expect(
      planCue({ kind: "countdown", secondsLeft: 4, first: false }, ctx("new-year", true)),
    ).toEqual([]);
    expect(
      planCue({ kind: "countdown", secondsLeft: 10, first: true }, ctx("new-year", true)).flatMap(
        (f) => f.commands,
      ),
    ).toHaveLength(4);
  });

  it("midnight: every light, gold; three bursts on the flashing accent", () => {
    const frames = planCue({ kind: "midnight" }, ctx("new-year", false));
    const gold = parseColour("#E4BC5E");
    for (const e of [DV, HUE, TREE]) expect(cmdsFor(frames, e)[0].data.rgb_color).toEqual(gold);
    expect(frames.filter((f) => f.flash?.phase === "on")).toHaveLength(3);
    expect(cmdsFor(frames, PERM).at(-1)!.data.rgb_color).toEqual(gold);
  });

  it("house_lights with restore: each light back as it was; without a saved state, the house step", () => {
    const frames = planCue({ kind: "house_lights", restore: true }, ctx("christmas", true));
    const by = Object.fromEntries(frames[0].commands.map((c) => [c.entity, [c.service, c.data]]));
    expect(by).toEqual({
      [DV]: ["turn_on", { transition: 2, brightness: 200, effect: "Video" }],
      [HUE]: ["turn_on", { transition: 2, brightness: 150, color_temp_kelvin: 2700 }],
      [TREE]: ["turn_off", { transition: 2 }],
      [PERM]: ["turn_on", { transition: 2, brightness: 90, rgb_color: [255, 120, 0] }],
    });
    const none = planCue(
      { kind: "house_lights", restore: true },
      ctx("christmas", true, { saved: null }),
    );
    expect(none[0].commands.every((c) => c.data.brightness === toHaBrightness(80))).toBe(true);
    expect(planRestore(ctx("christmas", true))[0].commands).toHaveLength(4);
    expect(planRestore(ctx("christmas", true, { saved: null }))).toEqual([]);
  });

  it("a scene named for a cue replaces that light's colours, and never flashes", () => {
    const r = parseRoles({
      lights: [
        { entity: HUE, role: "room", scenes: { house_lights: "scene.living_room_bright" } },
        {
          entity: PERM,
          role: "accent",
          max_per_minute: 60,
          scenes: { singer_up: "scene.porch_party" },
        },
      ],
    });
    const house = planCue(
      { kind: "house_lights", restore: false },
      ctx("christmas", false, { roles: r }),
    );
    expect(house[0].commands[0]).toMatchObject({
      domain: "scene",
      service: "turn_on",
      target: "scene.living_room_bright",
      entity: HUE,
    });
    const up = planCue(
      { kind: "singer_up", itemId: "a", singerName: "Anna", singerColour: "#FF7AA2" },
      ctx("christmas", false, { roles: r }),
    );
    expect(up.some((f) => f.flash)).toBe(false);
    expect(cmdsFor(up, PERM).map((c) => c.target)).toEqual(["scene.porch_party"]);
  });
});
