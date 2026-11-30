/**
 * Which room the lights follow: the household's active party, one room at a time.
 *
 * The app sits on a public URL and anyone can create a room, so a stranger's room
 * must never take (or knock out) the lights in the household's living room. The rule:
 *
 *   1. Only rooms whose TV is a trusted screen (Admin -> Files -> Allow this
 *      screen, on the TV; table trusted_tv_devices, not revoked). The database
 *      query already selects by trusted TV (./room-source.ts), so any number of
 *      stranger rooms can't push the household's party out of view; this checks
 *      again. ENCORE_LIGHTS_ROOMS=any lifts the rule, for testing only.
 *   2. Only live rooms: status lobby or open, and active in the last 12 hours
 *      (the app's own rule: an idle room counts as ended, private.room_is_live).
 *   3. Of those: open rooms before lobby rooms; then the most recently opened
 *      (opened_at, or created_at for a lobby); ties by id. A newer party wins, and
 *      a brand-new lobby room never takes the lights from a running party until
 *      its host starts it.
 *
 * Lights only change while the followed room is open; a lobby room is followed
 * but left dark.
 */
export const LIVE_WINDOW_MS = 12 * 3600_000;

export type RoomsMode = "trusted" | "any";

export interface RoomCandidate {
  id: string;
  code: string;
  themeId: string;
  status: "lobby" | "open" | "ended";
  /** ms since epoch */
  createdAt: number;
  openedAt: number | null;
  lastActivityAt: number;
  /** The room's tv participant is a trusted screen (not revoked). */
  tvTrusted: boolean;
}

export interface RoomPick {
  room: RoomCandidate | null;
  /** One line for the log. */
  reason: string;
}

export const NO_TRUSTED_SCREEN =
  "no trusted screen in the household, so the lights stay as they are. On the TV, open Admin -> Files and press 'Allow this screen'";

export function isLive(c: RoomCandidate, now: number): boolean {
  return c.status !== "ended" && c.lastActivityAt > now - LIVE_WINDOW_MS;
}

export function pickRoom(
  candidates: readonly RoomCandidate[],
  opts: { now: number; mode: RoomsMode; anyTrustedScreen: boolean },
): RoomPick {
  const strict = opts.mode !== "any";
  if (strict && !opts.anyTrustedScreen) return { room: null, reason: NO_TRUSTED_SCREEN };
  const live = candidates.filter((c) => isLive(c, opts.now));
  const eligible = strict ? live.filter((c) => c.tvTrusted) : live;
  if (eligible.length === 0) return { room: null, reason: "no live room on a trusted screen" };
  const ranked = [...eligible].sort((a, b) => {
    const openA = a.status === "open" ? 0 : 1;
    const openB = b.status === "open" ? 0 : 1;
    if (openA !== openB) return openA - openB;
    const ta = a.openedAt ?? a.createdAt;
    const tb = b.openedAt ?? b.createdAt;
    if (ta !== tb) return tb - ta;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const room = ranked[0];
  const tier = strict ? "trusted screen" : room.tvTrusted ? "trusted screen" : "ANY ROOM (testing)";
  return {
    room,
    reason: `room ${room.code} (${room.status}, ${tier}${eligible.length > 1 ? `, newest of ${eligible.length}` : ""})`,
  };
}
