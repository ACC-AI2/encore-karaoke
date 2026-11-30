/** Test fixtures for the lighting bridge: rooms, snapshots, roles. Tests only. */
import { readFileSync } from "node:fs";
import { parseRolesText, type Roles } from "../roles";
import type { LightingSnapshot } from "../types";

export const ROOM_ID = "11111111-1111-4111-8111-111111111111";

/** The light the test roles deny: the fake Home Assistant has it (./fake-ha.ts), and
 * the party must never touch it. */
export const DENIED_LIGHT = "light.office_backlight";

/** The committed example roles file, plus a deny entry for DENIED_LIGHT. */
export function exampleRoles(): Roles {
  const file = JSON.parse(
    readFileSync(new URL("../../../../bridge/lights.example.json", import.meta.url), "utf8"),
  ) as { deny?: string[] };
  return parseRolesText(JSON.stringify({ ...file, deny: [...(file.deny ?? []), DENIED_LIGHT] }));
}

export type Item = LightingSnapshot["items"][number];

export const people: LightingSnapshot["participants"] = [
  { id: "p-tv", displayName: "TV", colour: "#FFFFFF", role: "tv" },
  { id: "p-host", displayName: "Sam", colour: "#7DF9E0", role: "host" },
  { id: "p-anna", displayName: "Anna", colour: "#FF7AA2", role: "guest" },
  { id: "p-ben", displayName: "Ben", colour: "rebeccapurple", role: "guest" },
];

export function item(id: string, over: Partial<Item> = {}): Item {
  return {
    id,
    status: "queued",
    participantId: "p-anna",
    singerName: "Anna",
    startedAt: null,
    crowdScore: null,
    ratingCount: 0,
    singerParticipantId: null,
    special: null,
    ...over,
  };
}

export function snap(
  over: Partial<LightingSnapshot["room"]> = {},
  items: Item[] = [],
  roomId = ROOM_ID,
): LightingSnapshot {
  return {
    room: {
      id: roomId,
      code: "KXRT",
      themeId: "christmas",
      status: "open",
      currentItemId: null,
      playback: "idle",
      ...over,
    },
    participants: people,
    items,
  };
}

/** A snapshot with `id` playing since `startedAt`. */
export function playing(
  id: string,
  startedAt: number,
  over: Partial<Item> = {},
  history: Item[] = [],
) {
  return snap({ currentItemId: id, playback: "playing" }, [
    item(id, { status: "playing", startedAt, ...over }),
    ...history,
  ]);
}
