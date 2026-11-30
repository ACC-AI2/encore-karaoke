/**
 * The roles file (bridge/lights.json, outside git; bridge/lights.example.json is
 * the committed template). Lights are grouped by role, not brand: scenes target
 * roles, so a new light joins by picking one.
 *
 *   backlight    the TV backlight: one steady change per cue, between songs only
 *   room         the room's main lights: rise between songs, dim for the song
 *   accent       decorative lights: flash and pulse (unless no-flash or steady_only)
 *   member       a lamp inside a group or scene listed here (e.g. one of a Hue
 *                room's lamps): never commanded on its own, but a group or scene
 *                may switch it, and its rate limit counts (./membership.ts)
 *   leave_alone  listed for the record; never commanded, not even through a group
 *
 * Only entities listed here with an active role (backlight, room, accent), and the
 * scenes they name, can ever be called: ./gate.ts checks every command against
 * `allowedTargets`. The optional `deny` list names lights that must never be
 * commanded (./entities.ts): a denied light with any role but leave_alone makes the
 * whole file invalid, and a scene or group that includes one is refused.
 */
import { z } from "zod";
import { lightCues } from "@/themes/schema";
import { DENIED_WHY, isDenied, LIGHT_ENTITY, SCENE_ENTITY } from "./entities";

export const ROLES = ["backlight", "room", "accent", "member", "leave_alone"] as const;
export type Role = (typeof ROLES)[number];
export type ActiveRole = Exclude<Role, "leave_alone" | "member">;

/** Cues a roles entry may hand to a Home Assistant scene instead of colours. */
export const SCENE_CUES = [...lightCues, "idle"] as const;
export type SceneCue = (typeof SCENE_CUES)[number];

const entryInput = z
  .object({
    entity: z.string().trim().toLowerCase().regex(LIGHT_ENTITY, "a light.* entity id"),
    role: z.enum(ROLES),
    name: z.string().max(120).optional(),
    /** Commands this light may take per rolling minute. Cloud-only lights: about 10. */
    max_per_minute: z.number().int().min(1).max(120).default(10),
    /** Least time between two steady changes of this light. */
    min_interval_seconds: z.number().min(1).max(60).default(1),
    /**
     * Never flash or pulse this light (one steady change per cue). Default: on for
     * the backlight and for anything allowed 20 commands a minute or fewer, since a
     * flash costs two commands.
     */
    steady_only: z.boolean().optional(),
    /**
     * The backlight while a song plays: "restore" hands it back to how it was before
     * the party (e.g. a sync box's own video-sync mode), "hold" leaves it as it
     * is, "off" turns it off. Other roles ignore it.
     */
    during_song: z.enum(["restore", "hold", "off"]).default("restore"),
    /** Per cue, a Home Assistant scene to turn on instead of colours (steady only). */
    scenes: z
      .partialRecord(
        z.enum(SCENE_CUES),
        z.string().trim().toLowerCase().regex(SCENE_ENTITY, "a scene.* entity id"),
      )
      .default({}),
  })
  .strict();

export interface RoleEntry {
  entity: string;
  role: Role;
  name: string | null;
  maxPerMinute: number;
  minIntervalMs: number;
  steadyOnly: boolean;
  duringSong: "restore" | "hold" | "off";
  scenes: Partial<Record<SceneCue, string>>;
}

const fileSchema = z
  .object({
    $comment: z.union([z.string(), z.array(z.string())]).optional(),
    lights: z.array(entryInput).max(50),
    /** Lights never to command, whatever else this file says (./entities.ts). */
    deny: z
      .array(z.string().trim().toLowerCase().regex(LIGHT_ENTITY, "a light.* entity id"))
      .max(50)
      .default([]),
  })
  .strict()
  .superRefine((file, ctx) => {
    const seen = new Set<string>();
    const denied = new Set(file.deny);
    file.lights.forEach((l, i) => {
      if (seen.has(l.entity))
        ctx.addIssue({ code: "custom", path: ["lights", i, "entity"], message: "listed twice" });
      seen.add(l.entity);
      if (isDenied(l.entity, denied) && l.role !== "leave_alone")
        ctx.addIssue({
          code: "custom",
          path: ["lights", i, "entity"],
          message: `${l.entity} is ${DENIED_WHY}; it can only be leave_alone`,
        });
    });
  });

export interface Roles {
  entries: RoleEntry[];
  /** Entries the bridge commands, in file order. */
  active: RoleEntry[];
  /** Every entity id or scene id a command may target. */
  allowedTargets: ReadonlySet<string>;
  /** The file's `deny` list: lights never commanded, alone or in a scene or group. */
  denied: ReadonlySet<string>;
}

export class RolesFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RolesFileError";
  }
}

export function parseRoles(value: unknown): Roles {
  const r = fileSchema.safeParse(value);
  if (!r.success) {
    const where = r.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new RolesFileError(`roles file is invalid: ${where}`);
  }
  const entries: RoleEntry[] = r.data.lights.map((l) => ({
    entity: l.entity,
    role: l.role,
    name: l.name ?? null,
    maxPerMinute: l.max_per_minute,
    minIntervalMs: Math.round(l.min_interval_seconds * 1000),
    steadyOnly: l.steady_only ?? (l.role === "backlight" || l.max_per_minute <= 20),
    duringSong: l.during_song,
    scenes: l.scenes,
  }));
  const denied = new Set(r.data.deny);
  const active = entries.filter(
    (e) => e.role !== "leave_alone" && e.role !== "member" && !isDenied(e.entity, denied),
  );
  const allowed = new Set<string>();
  for (const e of active) {
    allowed.add(e.entity);
    for (const s of Object.values(e.scenes)) if (s) allowed.add(s);
  }
  return { entries, active, allowedTargets: allowed, denied };
}

/** Parse the file's text (JSON). */
export function parseRolesText(text: string): Roles {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    throw new RolesFileError(`roles file is not JSON: ${e instanceof Error ? e.message : e}`);
  }
  return parseRoles(json);
}

export function entriesWithRole(roles: Roles, role: ActiveRole): RoleEntry[] {
  return roles.active.filter((e) => e.role === role);
}

/** Every scene the roles file names. */
export function namedScenes(roles: Roles): string[] {
  return [
    ...new Set(
      roles.active.flatMap((e) => Object.values(e.scenes).filter((s): s is string => !!s)),
    ),
  ];
}
