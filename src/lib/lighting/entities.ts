/**
 * Entities the bridge must never command, whatever else the roles file says: the
 * file's own `deny` list (bridge/lights.json), for example a light that shows up in
 * the same Home Assistant but isn't yours to drive. Checked by the roles-file parser
 * (a denied light with any role but leave_alone makes the file invalid) and again by
 * the safety gate before every call (./gate.ts), and a scene or group that includes
 * a denied light is refused (./membership.ts), so a bug in one still can't reach them.
 */
export function isDenied(entityId: string, denied: ReadonlySet<string>): boolean {
  return denied.has(entityId.trim().toLowerCase());
}

/** How logs and refusals say why. */
export const DENIED_WHY = "denied in lights.json";

export const LIGHT_ENTITY = /^light\.[a-z0-9_]+$/;
export const SCENE_ENTITY = /^scene\.[a-z0-9_]+$/;
