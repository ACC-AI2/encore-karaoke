/**
 * What a call really touches. A scene, or a `light.*` that is a group (a Hue room,
 * an HA light group), switches every light in it, so a roles file that names only
 * the group could still reach a light it never listed, even a denied one.
 *
 * Home Assistant lists a scene's or a group's lights in `attributes.entity_id`.
 * Read for every scene the roles file names and every light it gives a role, at
 * startup, before the first command of a party, and every 10 minutes:
 *
 *   - a scene or group with a denied light in it: refused
 *   - one with a light the roles file doesn't list (as anything but leave_alone;
 *     a group's lamps can be listed as `member`): refused
 *   - a scene that lists no lights at all: refused (its lights can't be checked;
 *     Hue bridge scenes are usually like this)
 *   - a plain light (no `entity_id` attribute): fine
 *
 * The gate (./gate.ts) refuses every call to a refused target, and charges a scene
 * or group call to the rate limits of every light in it.
 */
import { DENIED_WHY, isDenied } from "./entities";
import type { HaReader } from "./ha";
import { namedScenes, type Roles } from "./roles";
import type { HaState } from "./snapshot";

export interface Membership {
  /** Scene or group -> the lights it switches (besides itself). */
  members: Map<string, string[]>;
  /** Target -> why it is refused. */
  refused: Map<string, string>;
}

export const MEMBERSHIP_EVERY_MS = 10 * 60_000;

function membersOf(s: HaState | null | undefined): string[] | null {
  const v = s?.attributes?.entity_id;
  if (!Array.isArray(v)) return null;
  return v.filter((m): m is string => typeof m === "string").map((m) => m.trim().toLowerCase());
}

/** Pure: the membership from the states read (null: not in Home Assistant). */
export function checkMembership(
  roles: Roles,
  states: ReadonlyMap<string, HaState | null>,
): Membership {
  const listed = new Set(
    roles.entries.filter((e) => e.role !== "leave_alone").map((e) => e.entity),
  );
  const members = new Map<string, string[]>();
  const refused = new Map<string, string>();
  const judge = (target: string, list: string[]) => {
    const others = list.filter((m) => m !== target);
    const denied = others.find((m) => isDenied(m, roles.denied));
    if (denied) return refused.set(target, `it includes ${denied} (${DENIED_WHY})`);
    const unlisted = others.find((m) => !listed.has(m));
    if (unlisted)
      return refused.set(target, `it includes ${unlisted}, which the roles file doesn't list`);
    if (others.length) members.set(target, others);
  };

  for (const e of roles.active) {
    const list = membersOf(states.get(e.entity));
    if (list) judge(e.entity, list);
  }
  for (const scene of namedScenes(roles)) {
    const s = states.get(scene);
    if (!s) {
      refused.set(scene, "it is not in Home Assistant");
      continue;
    }
    const list = membersOf(s);
    if (!list || list.length === 0) {
      refused.set(scene, "it lists no lights, so what it switches can't be checked");
      continue;
    }
    judge(scene, list);
  }
  return { members, refused };
}

/** Read the states it needs. Throws HaError when Home Assistant can't be reached. */
export async function readMembership(reader: HaReader, roles: Roles): Promise<Membership> {
  const ids = [...roles.active.map((e) => e.entity), ...namedScenes(roles)];
  const states = new Map<string, HaState | null>();
  for (const id of ids) states.set(id, await reader.getState(id));
  return checkMembership(roles, states);
}

/** With nothing to read (a dry run with no token): no scene can be checked. */
export function unverifiedMembership(roles: Roles): Membership {
  return checkMembership(roles, new Map(namedScenes(roles).map((s) => [s, null])));
}

/** Log lines for what changed between two readings. */
export function describeChange(before: Membership | null, after: Membership): string[] {
  const lines: string[] = [];
  for (const [t, why] of after.refused)
    if (before?.refused.get(t) !== why) lines.push(`refusing ${t}: ${why}`);
  if (before)
    for (const t of before.refused.keys())
      if (!after.refused.has(t)) lines.push(`${t} checks out now; using it again`);
  return lines;
}
