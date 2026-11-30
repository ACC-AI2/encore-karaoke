/**
 * Cues to Home Assistant commands, by role (docs/ARCHITECTURE.md, "Lighting";
 * colours, brightness and effect per cue come from the theme's `lights`).
 * Pure. Every frame still goes through ./gate.ts, which enforces the limits;
 * this only avoids planning what the gate would drop.
 *
 * Colours: a step's colours are dealt round the lights of a role in file order,
 * so two room lamps show red and green, not both red.
 *
 *                 backlight                 room                     accent
 *   room_open     palette, 4 s fade         palette, 4 s fade        palette, 4 s fade
 *   singer_up     singer's colour           rise to the step         flash the singer's colour twice,
 *                                                                    then hold it
 *   song_playing  during_song: restore      dim to the step (20 %)   hold the theme colour (song_playing
 *                 (its video mode), hold                             colours at room_open brightness)
 *                 or off
 *   song_ends     one steady change         lift for applause, then  1-3 bursts by crowd score, then
 *                 (brighter for a higher    settle on the palette    the palette
 *                 score)                    (if nobody is up next)
 *   idle/resume   the look, steady          the look, steady         the look, steady
 *   countdown     first second: one         first second: dims to    a pulse each second
 *                 steady change             half the step
 *   midnight      one steady change         one steady change        three bursts, then hold
 *   house_lights  restore (else the house   restore (else the house  restore (else the house
 *                 step)                     step)                    step)
 *
 * With no-flash, or on a steady_only light, every flash becomes one steady change.
 * A scene the roles file names for a cue replaces that light's commands for it.
 */
import type { Theme } from "@/themes/schema";
import { parseColour, toHaBrightness, type Rgb } from "./colour";
import type { Cue, Look } from "./cues";
import type { RoleEntry, Roles, SceneCue } from "./roles";
import type { SavedStates } from "./snapshot";
import { restoreCommand } from "./snapshot";
import type { Command, PlannedFrame } from "./types";

type Step = Theme["lights"]["room_open"];

export interface PlanContext {
  theme: Theme;
  roles: Roles;
  noFlash: boolean;
  /** The lights before the party, for restore and the backlight's during_song. */
  saved: SavedStates | null;
  /**
   * May this light or scene be called (the gate's view: membership, left alone
   * tonight)? A light that may not is left out; a scene that may not falls back to
   * colours. Default: everything.
   */
  usable?: (target: string) => boolean;
}

/** The context with only usable lights, and only usable scenes. */
function narrow(ctx: PlanContext): PlanContext {
  const ok = ctx.usable;
  if (!ok) return ctx;
  const active = ctx.roles.active
    .filter((e) => ok(e.entity))
    .map((e) => ({
      ...e,
      scenes: Object.fromEntries(Object.entries(e.scenes).filter(([, id]) => id && ok(id))),
    }));
  return { ...ctx, roles: { ...ctx.roles, active }, usable: undefined };
}

/** A flash: on, then back down 250 ms later; flashes 500 ms apart (2 a second). */
export const FLASH_ON_MS = 250;
export const FLASH_PERIOD_MS = 500;
/** When a lift (song_ends on steady lights) settles back on the palette. */
export const SETTLE_MS = 4000;

const TRANSITION: Record<Step["effect"], number> = {
  fade: 4,
  hold: 1,
  flash: 1,
  pulse: 1,
  burst: 1,
  off: 1,
};

function rgbOf(hex: string): Rgb {
  return parseColour(hex) ?? [255, 255, 255];
}

function on(entry: RoleEntry, rgb: Rgb, percent: number, transition: number): Command {
  if (percent <= 0) return off(entry, transition);
  return {
    entity: entry.entity,
    target: entry.entity,
    domain: "light",
    service: "turn_on",
    data: { rgb_color: rgb, brightness: toHaBrightness(percent), transition },
  };
}

function off(entry: RoleEntry, transition: number): Command {
  return {
    entity: entry.entity,
    target: entry.entity,
    domain: "light",
    service: "turn_off",
    data: { transition },
  };
}

function scene(entry: RoleEntry, cue: SceneCue): Command | null {
  const id = entry.scenes[cue];
  if (!id) return null;
  return { entity: entry.entity, target: id, domain: "scene", service: "turn_on", data: {} };
}

/** May this light flash for this cue? */
function canFlash(entry: RoleEntry, ctx: PlanContext): boolean {
  return entry.role === "accent" && !entry.steadyOnly && !ctx.noFlash;
}

const isFlashy = (step: Step) =>
  step.effect === "flash" || step.effect === "pulse" || step.effect === "burst";

/** One steady frame: each light gets `make(entry, colour index)`. */
function steady(
  entries: readonly RoleEntry[],
  make: (e: RoleEntry, i: number) => Command | null,
  offsetMs: number,
  label: string,
): PlannedFrame[] {
  const commands = entries.map(make).filter((c): c is Command => c !== null);
  return commands.length ? [{ offsetMs, commands, label }] : [];
}

/** The steady look for a cue name, every active light (indices across all of them). */
function lookFrame(
  look: Look | "house_lights",
  ctx: PlanContext,
  offsetMs: number,
  transition: number,
  label: string,
  singer: Rgb | null = null,
): PlannedFrame[] {
  const { lights } = ctx.theme;
  const sceneCue: SceneCue = look === "room_open" ? "room_open" : look;
  return steady(
    ctx.roles.active,
    (e, i) => {
      const sc = scene(e, sceneCue);
      if (sc) return sc;
      if (look === "song_playing") {
        if (e.role === "backlight") return duringSong(e, ctx);
        const step = lights.song_playing;
        const pct = e.role === "accent" ? lights.room_open.brightness : step.brightness;
        return on(e, rgbOf(step.colours[i % step.colours.length]), pct, transition);
      }
      const step = lights[look];
      const colour =
        look === "singer_up" && singer && e.role !== "room"
          ? singer
          : rgbOf(step.colours[i % step.colours.length]);
      return step.effect === "off"
        ? off(e, transition)
        : on(e, colour, step.brightness, transition);
    },
    offsetMs,
    label,
  );
}

function duringSong(e: RoleEntry, ctx: PlanContext): Command | null {
  if (e.duringSong === "hold") return null;
  if (e.duringSong === "off") return off(e, 1);
  const s = ctx.saved?.states[e.entity];
  return s ? restoreCommand(e.entity, s) : null;
}

/** Flash frames for the flashing lights: `count` on/off pairs, then optionally a settle. */
function flashes(
  entries: readonly RoleEntry[],
  colours: readonly Rgb[],
  percent: number,
  count: number,
  id: string,
  label: string,
  offPercent: number,
): PlannedFrame[] {
  const frames: PlannedFrame[] = [];
  for (let k = 0; k < count; k++) {
    const rgb = colours[k % colours.length];
    const fid = `${id}#${k}`;
    frames.push({
      offsetMs: k * FLASH_PERIOD_MS,
      commands: entries.map((e) => on(e, rgb, percent, 0)),
      flash: { id: fid, phase: "on" },
      label: `${label} flash ${k + 1}/${count}`,
    });
    frames.push({
      offsetMs: k * FLASH_PERIOD_MS + FLASH_ON_MS,
      commands: entries.map((e) => on(e, rgb, offPercent, 0)),
      flash: { id: fid, phase: "off" },
      label: `${label} flash ${k + 1}/${count} down`,
    });
  }
  return entries.length ? frames : [];
}

/** Crowd score 1-5 to 0..1; no score yet counts as middling. */
export function scoreLevel(score: number | null): number {
  if (score === null || !Number.isFinite(score)) return 0.5;
  return Math.max(0, Math.min(1, (score - 1) / 4));
}

let seq = 0;

export function planCue(cue: Cue, full: PlanContext): PlannedFrame[] {
  const ctx = narrow(full);
  const { lights } = ctx.theme;
  const active = ctx.roles.active;
  const flashing = active.filter((e) => canFlash(e, ctx) && !e.scenes[sceneCueOf(cue)]);
  const notFlashing = active.filter((e) => !flashing.includes(e));
  const id = `${cue.kind}-${++seq}`;

  switch (cue.kind) {
    case "room_open":
      return lookFrame("room_open", ctx, 0, TRANSITION[lights.room_open.effect], "room_open");
    case "idle":
      return lookFrame("room_open", ctx, 0, 2, "idle");
    case "resume":
      return lookFrame(cue.look, ctx, 0, 2, `resume ${cue.look}`, parseColour(cue.singerColour));
    case "song_playing":
      return lookFrame("song_playing", ctx, 0, 3, "song_playing");

    case "singer_up": {
      const step = lights.singer_up;
      const singer = parseColour(cue.singerColour) ?? rgbOf(step.colours[0]);
      const label = `singer_up ${cue.singerName}`;
      if (!isFlashy(step) || flashing.length === 0)
        return lookFrame("singer_up", ctx, 0, TRANSITION[step.effect], label, singer);
      const steadyPart = lookFrame("singer_up", ctx, 0, 1, label, singer).map((f) => ({
        ...f,
        commands: f.commands.filter((c) => !flashing.some((e) => e.entity === c.entity)),
      }));
      return [
        ...steadyPart.filter((f) => f.commands.length),
        ...flashes(flashing, [singer], 100, 2, id, label, 25),
        ...steady(
          flashing,
          (e) => on(e, singer, step.brightness, 0.5),
          2 * FLASH_PERIOD_MS,
          `${label} hold`,
        ),
      ];
    }

    case "song_ends": {
      const step = lights.song_ends;
      const level = scoreLevel(cue.score);
      const pct = Math.round(step.brightness * (0.6 + 0.4 * level));
      const count = 1 + Math.round(level * 2);
      const colours = step.colours.map(rgbOf);
      const label = `song_ends score=${cue.score ?? "none"}`;
      const lift = steady(
        notFlashing,
        (e, i) =>
          scene(e, "song_ends") ??
          (step.effect === "off" ? off(e, 1) : on(e, colours[i % colours.length], pct, 1)),
        0,
        `${label} lift`,
      );
      const settleSteady = lookFrame("room_open", ctx, SETTLE_MS, 3, "song_ends settle").map(
        (f) => ({
          ...f,
          commands: f.commands.filter(
            (c) => notFlashing.some((e) => e.entity === c.entity) && !isBacklight(ctx, c.entity),
          ),
        }),
      );
      if (!isFlashy(step) || flashing.length === 0)
        return [...lift, ...settleSteady.filter((f) => f.commands.length)];
      const burst = flashes(flashing, colours, pct, count, id, label, Math.round(pct * 0.25));
      const settleFlash = lookFrame(
        "room_open",
        ctx,
        count * FLASH_PERIOD_MS,
        1,
        "song_ends settle accents",
      ).map((f) => ({
        ...f,
        commands: f.commands.filter((c) => flashing.some((e) => e.entity === c.entity)),
      }));
      return [
        ...lift,
        ...burst,
        ...settleFlash.filter((f) => f.commands.length),
        ...settleSteady.filter((f) => f.commands.length),
      ];
    }

    case "countdown": {
      const step = lights.countdown;
      const colours = step.colours.map(rgbOf);
      const label = `countdown ${cue.secondsLeft}`;
      const hush = cue.first
        ? steady(
            notFlashing,
            (e, i) =>
              scene(e, "countdown") ??
              on(
                e,
                colours[i % colours.length],
                e.role === "room" ? Math.round(step.brightness / 2) : step.brightness,
                1,
              ),
            0,
            `${label} hush`,
          )
        : [];
      if (!isFlashy(step) || flashing.length === 0) return hush;
      const rgb = colours[cue.secondsLeft % colours.length];
      return [...hush, ...flashes(flashing, [rgb], step.brightness, 1, id, label, 30)];
    }

    case "midnight": {
      const step = lights.countdown;
      const colours = step.colours.map(rgbOf);
      const gold = colours[1 % colours.length];
      const all = steady(
        notFlashing,
        (e) => scene(e, "countdown") ?? on(e, gold, step.brightness, 1),
        0,
        "midnight",
      );
      if (flashing.length === 0) return all;
      return [
        ...all,
        ...flashes(flashing, colours, 100, 3, id, "midnight", 30),
        ...steady(
          flashing,
          (e) => on(e, gold, step.brightness, 1),
          3 * FLASH_PERIOD_MS,
          "midnight hold",
        ),
      ];
    }

    case "house_lights": {
      const step = lights.house_lights;
      return steady(
        active,
        (e, i) => {
          const saved = cue.restore ? ctx.saved?.states[e.entity] : undefined;
          if (saved) return restoreCommand(e.entity, saved);
          return (
            scene(e, "house_lights") ??
            (step.effect === "off"
              ? off(e, 3)
              : on(e, rgbOf(step.colours[i % step.colours.length]), step.brightness, 3))
          );
        },
        0,
        cue.restore ? "house_lights (restore)" : "house_lights",
      );
    }
  }
}

function isBacklight(ctx: PlanContext, entity: string): boolean {
  return ctx.roles.active.some((e) => e.entity === entity && e.role === "backlight");
}

function sceneCueOf(cue: Cue): SceneCue {
  switch (cue.kind) {
    case "resume":
      return cue.look;
    case "midnight":
      return "countdown";
    default:
      return cue.kind;
  }
}

/** Restore every saved light (the CLI's `restore`, and shutdown). */
export function planRestore(full: PlanContext): PlannedFrame[] {
  const ctx = narrow(full);
  if (!ctx.saved) return [];
  return steady(
    ctx.roles.active,
    (e) => {
      const s = ctx.saved?.states[e.entity];
      return s ? restoreCommand(e.entity, s) : null;
    },
    0,
    "restore",
  );
}
