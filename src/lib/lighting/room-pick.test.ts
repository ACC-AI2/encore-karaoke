// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  LIVE_WINDOW_MS,
  NO_TRUSTED_SCREEN,
  pickRoom,
  type RoomCandidate,
  type RoomsMode,
} from "./room-pick";

const NOW = Date.UTC(2026, 11, 24, 20, 0);
const MIN = 60_000;

function room(id: string, over: Partial<RoomCandidate> = {}): RoomCandidate {
  return {
    id,
    code: id.toUpperCase().padEnd(4, "X").slice(0, 4),
    themeId: "christmas",
    status: "open",
    createdAt: NOW - 60 * MIN,
    openedAt: NOW - 50 * MIN,
    lastActivityAt: NOW - MIN,
    tvTrusted: true,
    ...over,
  };
}

const pick = (rooms: RoomCandidate[], anyTrustedScreen = true, mode: RoomsMode = "trusted") =>
  pickRoom(rooms, { now: NOW, mode, anyTrustedScreen }).room?.id ?? null;

describe("pickRoom", () => {
  it("no trusted screen in the household: nothing, with a line saying how to allow one", () => {
    const r = pickRoom([room("a", { tvTrusted: false })], {
      now: NOW,
      mode: "trusted",
      anyTrustedScreen: false,
    });
    expect(r).toEqual({ room: null, reason: NO_TRUSTED_SCREEN });
    expect(r.reason).toMatch(/Admin -> Files.*Allow this screen/);
  });

  it("a stranger's room never gets the lights, however new", () => {
    const home = room("home", { openedAt: NOW - 120 * MIN });
    const strangers = Array.from({ length: 200 }, (_, i) =>
      room(`s${i}`, { tvTrusted: false, openedAt: NOW - i * 1000, createdAt: NOW - i * 1000 }),
    );
    expect(pick([...strangers, home])).toBe("home");
    expect(pick(strangers)).toBeNull();
    expect(pickRoom(strangers, { now: NOW, mode: "trusted", anyTrustedScreen: true }).reason).toBe(
      "no live room on a trusted screen",
    );
  });

  it("ignores ended rooms and rooms idle for 12 hours", () => {
    expect(pick([room("a", { status: "ended" })])).toBeNull();
    expect(pick([room("a", { lastActivityAt: NOW - LIVE_WINDOW_MS })])).toBeNull();
    expect(pick([room("a", { lastActivityAt: NOW - LIVE_WINDOW_MS + 1000 })])).toBe("a");
  });

  it("the most recently opened open room on a trusted screen", () => {
    const rooms = [
      room("old", { openedAt: NOW - 120 * MIN }),
      room("new", { openedAt: NOW - 5 * MIN }),
      room("mid", { openedAt: NOW - 30 * MIN }),
    ];
    expect(pick(rooms)).toBe("new");
  });

  it("any (testing only) ignores trust, even with no trusted screen", () => {
    const rooms = [
      room("a", { openedAt: NOW - MIN, tvTrusted: false }),
      room("b", { openedAt: NOW - 9 * MIN }),
    ];
    expect(pick(rooms, false, "any")).toBe("a");
    expect(pickRoom(rooms, { now: NOW, mode: "any", anyTrustedScreen: false }).reason).toMatch(
      /testing/,
    );
  });

  it("an open party beats a newer lobby; a lobby is followed when nothing is open", () => {
    const party = room("party", { openedAt: NOW - 90 * MIN });
    const lobby = room("lobby", { status: "lobby", openedAt: null, createdAt: NOW - MIN });
    expect(pick([lobby, party])).toBe("party");
    expect(pick([lobby])).toBe("lobby");
  });

  it("ties break by id, so the pick never flaps", () => {
    const t = NOW - 10 * MIN;
    expect(pick([room("b", { openedAt: t }), room("a", { openedAt: t })])).toBe("a");
    expect(pick([room("a", { openedAt: t }), room("b", { openedAt: t })])).toBe("a");
  });
});
