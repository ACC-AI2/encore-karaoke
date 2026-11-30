/**
 * The lights before the party, and how to put them back.
 *
 * Taken (GET /api/states/<entity>) when the followed room opens, before the
 * first command, and saved to the state file (ENCORE_LIGHTS_STATE_FILE,
 * default bridge/state.json, outside git) so a restart mid-party restores the
 * real "before", not the party colours. Deleted once a restore has been sent.
 * If the bridge stops before then, the next start restores from it.
 */
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { Rgb } from "./colour";
import type { Command } from "./types";

const rgb = z.tuple([z.number(), z.number(), z.number()]);

/** What restore needs from a Home Assistant light state. */
const savedStateSchema = z.object({
  state: z.enum(["on", "off"]),
  brightness: z.number().int().min(0).max(255).nullable(),
  colorMode: z.string().nullable(),
  rgb: rgb.nullable(),
  colorTempKelvin: z.number().nullable(),
  effect: z.string().nullable(),
});
export type SavedState = z.infer<typeof savedStateSchema>;

const savedStatesSchema = z.object({
  version: z.literal(1),
  /** The room this was taken for. */
  roomId: z.string().nullable(),
  takenAt: z.string(),
  states: z.record(z.string(), savedStateSchema),
});
export type SavedStates = z.infer<typeof savedStatesSchema>;

/** A Home Assistant state object, as GET /api/states returns it. */
export interface HaState {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A light's state worth restoring, or null (unavailable, unknown, not a light). */
export function toSavedState(s: HaState): SavedState | null {
  if (s.state !== "on" && s.state !== "off") return null;
  const a = s.attributes ?? {};
  const rgbAttr = Array.isArray(a.rgb_color) && a.rgb_color.length === 3 ? a.rgb_color : null;
  const effectList = Array.isArray(a.effect_list) ? a.effect_list : [];
  const effect =
    typeof a.effect === "string" &&
    a.effect !== "None" &&
    a.effect !== "off" &&
    effectList.includes(a.effect)
      ? a.effect
      : null;
  const b = num(a.brightness);
  return {
    state: s.state,
    brightness: b === null ? null : Math.max(0, Math.min(255, Math.round(b))),
    colorMode: typeof a.color_mode === "string" ? a.color_mode : null,
    rgb: rgbAttr && rgbAttr.every((x) => typeof x === "number") ? (rgbAttr as Rgb) : null,
    colorTempKelvin: num(a.color_temp_kelvin),
    effect,
  };
}

const RGB_MODES = new Set(["rgb", "hs", "xy", "rgbw", "rgbww"]);

/** The command that puts one light back. Steady, 2 s transition. */
export function restoreCommand(entity: string, s: SavedState): Command {
  const base = { entity, target: entity, domain: "light" as const };
  if (s.state === "off") return { ...base, service: "turn_off", data: { transition: 2 } };
  const data: Command["data"] = { transition: 2 };
  if (s.brightness !== null) data.brightness = s.brightness;
  if (s.effect) data.effect = s.effect;
  else if (s.colorMode === "color_temp" && s.colorTempKelvin !== null)
    data.color_temp_kelvin = s.colorTempKelvin;
  else if (s.colorMode && RGB_MODES.has(s.colorMode) && s.rgb) data.rgb_color = s.rgb;
  return { ...base, service: "turn_on", data };
}

export function emptySaved(roomId: string | null, now: number): SavedStates {
  return { version: 1, roomId, takenAt: new Date(now).toISOString(), states: {} };
}

/** Read the state file: null when there is none; a broken file is reported and treated as none. */
export async function loadSaved(
  path: string,
  log: (line: string) => void,
): Promise<SavedStates | null> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    log(`state file ${path} unreadable (${(e as Error).message}); ignoring it`);
    return null;
  }
  try {
    return savedStatesSchema.parse(JSON.parse(text));
  } catch {
    log(`state file ${path} is not a saved light state; ignoring it`);
    return null;
  }
}

/** Write atomically (temp file, then rename), mode 0600. */
export async function writeSaved(path: string, saved: SavedStates): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(saved, null, 2) + "\n", { mode: 0o600 });
  await rename(tmp, path);
}

export async function deleteSaved(path: string): Promise<void> {
  await rm(path, { force: true });
}
