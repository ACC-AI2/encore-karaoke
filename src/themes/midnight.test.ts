import { describe, expect, it } from "vitest";
import type { Participant, QueueItem, RoomSnapshot } from "@/lib/room/types";
import {
  decideMidnight,
  isMidnightSong,
  isNewYearsDay,
  singerLabel,
  midnightPhase,
  midnightSongAllowed,
  newYearMidnight,
  NO_MEMORY,
  savedForMidnight,
  unmarkMidnightName,
  type MidnightMemory,
} from "./midnight";

/** Local time on New Year's Eve 2026 (the TV runs on local time). */
const at = (h: number, m: number, s = 0) => new Date(2026, 11, 31, h, m, s).getTime();
const MIDNIGHT = new Date(2027, 0, 1).getTime();

const people = [
  { id: "p-host", role: "host" },
  { id: "p-tv", role: "tv" },
  { id: "p-guest", role: "guest" },
] as Participant[];

function song(
  id: string,
  status: QueueItem["status"],
  seconds: number | null = 200,
  singerName = "Nok",
  participantId = "p-guest",
  special: QueueItem["special"] = null,
): QueueItem {
  return {
    id,
    status,
    singerName,
    participantId,
    special,
    song: { videoId: id, song: `Song ${id}`, durationSeconds: seconds },
  } as unknown as QueueItem;
}

function room(
  items: QueueItem[],
  playback: "playing" | "paused" | "idle" = "playing",
): RoomSnapshot {
  const current = items.find((i) => i.status === "playing") ?? null;
  return {
    room: {
      status: "open",
      currentItemId: current?.id ?? null,
      playback: current ? playback : "idle",
    },
    queue: items,
    participants: people,
    history: [],
  } as unknown as RoomSnapshot;
}

/** Run the decision over a series of (time, snapshot) ticks, carrying memory. */
function run(ticks: [number, RoomSnapshot][]) {
  let memory: MidnightMemory = NO_MEMORY;
  return ticks.map(([now, snapshot]) => {
    const d = decideMidnight({ now, snapshot, interstitialMs: 8000, memory });
    memory = d.memory;
    return d;
  });
}

describe("the clock", () => {
  it("phases: none, hold (T-3 min), countdown (T-60 s), moment (30 s), none", () => {
    expect(midnightPhase(at(23, 56, 59)).kind).toBe("none");
    expect(midnightPhase(at(23, 57)).kind).toBe("hold"); // from exactly 3 min
    expect(midnightPhase(at(23, 58, 59)).kind).toBe("hold");
    expect(midnightPhase(at(23, 59, 1))).toEqual({
      kind: "countdown",
      midnight: MIDNIGHT,
      seconds: 59,
    });
    expect(midnightPhase(MIDNIGHT).kind).toBe("moment");
    expect(midnightPhase(MIDNIGHT + 29_999).kind).toBe("moment");
    expect(midnightPhase(MIDNIGHT + 30_000).kind).toBe("none");
    expect(midnightPhase(new Date(2026, 11, 30, 23, 59).getTime()).kind).toBe("none");
  });

  it("1 January is New Year's day (a greeting, not 365 days to go)", () => {
    expect(isNewYearsDay(new Date(2027, 0, 1, 15, 0).getTime())).toBe(true);
    expect(newYearMidnight(new Date(2027, 0, 1, 15, 0).getTime())).toBe(MIDNIGHT);
    expect(isNewYearsDay(at(12, 0))).toBe(false);
  });

  it("shows '(midnight)' from the flag, never from the name", () => {
    expect(singerLabel(song("m", "queued", 200, "Nok", "p-host", "midnight"))).toBe(
      "Nok (midnight)",
    );
    expect(singerLabel(song("m", "queued", 200, "Nok"))).toBe("Nok");
    // An old room's baked-in name, read back plain.
    expect(unmarkMidnightName("Nok (midnight)")).toBe("Nok");
  });
});

describe("the hold", () => {
  it("a song that would run past the countdown is held when it becomes current; one that fits plays", () => {
    const [before, held] = run([
      [at(23, 57, 30), room([song("a", "playing", 100), song("b", "queued", 300)])],
      [at(23, 57, 40), room([song("a", "done", 100), song("b", "playing", 300)])],
    ]);
    expect(before.commands).toEqual([]);
    expect(held.commands).toEqual([{ kind: "pause" }]);
    expect(held.screen).toBe("hold");
    expect(held.nextAfterMidnight?.id).toBe("b");

    const [, fits] = run([
      [at(23, 57, 0), room([song("a", "playing"), song("c", "queued", 30)])],
      [at(23, 57, 5), room([song("a", "done"), song("c", "playing", 30)])],
    ]);
    expect(fits.commands).toEqual([]);
    expect(fits.screen).toBe("none");
  });

  it("a song with no known length is held", () => {
    const [, d] = run([
      [at(23, 57, 30), room([])],
      [at(23, 57, 40), room([song("x", "playing", null)])],
    ]);
    expect(d.commands).toEqual([{ kind: "pause" }]);
  });

  it("after a TV reload inside the window, a paused song is treated as held and resumed later", () => {
    const ticks = run([
      [at(23, 58, 0), room([song("b", "playing", 300)], "paused")],
      [MIDNIGHT + 31_000, room([song("b", "playing", 300)], "paused")],
    ]);
    expect(ticks[0].screen).toBe("hold");
    expect(ticks[1].commands).toEqual([{ kind: "resume" }]);
  });

  it("a held song stays paused if someone presses resume", () => {
    const [, , again] = run([
      [at(23, 57, 30), room([])],
      [at(23, 57, 40), room([song("b", "playing", 300)])],
      [at(23, 58, 0), room([song("b", "playing", 300)], "playing")],
    ]);
    expect(again.commands).toEqual([{ kind: "pause" }]);
  });
});

describe("the countdown and after", () => {
  it("a long song still playing at T-60 s is paused, and resumed after the moment", () => {
    const long = () => song("long", "playing", 600);
    const ticks = run([
      [at(23, 55), room([long()])],
      [at(23, 58), room([long()])],
      [at(23, 59, 30), room([long()])],
      [MIDNIGHT + 10_000, room([long()], "paused")],
      [MIDNIGHT + 31_000, room([long()], "paused")],
    ]);
    expect(ticks.map((t) => t.screen)).toEqual(["none", "none", "countdown", "moment", "none"]);
    expect(ticks[1].commands).toEqual([]);
    expect(ticks[2].commands).toEqual([{ kind: "pause" }]);
    expect(ticks[3].commands).toEqual([]);
    expect(ticks[4].commands).toEqual([{ kind: "resume" }]);
    // The TV keeps resuming until it sees the song playing; then it lets go.
    expect(ticks[4].memory).toEqual({ ...NO_MEMORY, resumeId: "long", lastCurrent: "long" });
  });

  it("resends the resume until the room shows it playing; then never fights a deliberate pause", () => {
    const long = () => song("long", "playing", 600);
    const ticks = run([
      [at(23, 59, 30), room([long()])],
      [MIDNIGHT + 31_000, room([long()], "paused")],
      [MIDNIGHT + 34_000, room([long()], "paused")], // the resume failed: again
      [MIDNIGHT + 37_000, room([long()], "playing")], // seen playing: done
      [MIDNIGHT + 60_000, room([long()], "paused")], // the host paused it on purpose
    ]);
    expect(ticks.map((t) => t.commands)).toEqual([
      [{ kind: "pause" }],
      [{ kind: "resume" }],
      [{ kind: "resume" }],
      [],
      [],
    ]);
    expect(ticks[3].memory.resumeId).toBeNull();
  });

  it("stops resuming when another song is current (the host skipped it)", () => {
    const ticks = run([
      [at(23, 59, 30), room([song("long", "playing", 600)])],
      [MIDNIGHT + 31_000, room([song("long", "playing", 600)], "paused")],
      [MIDNIGHT + 33_000, room([song("long", "skipped"), song("next", "playing")], "paused")],
    ]);
    expect(ticks[2].commands).toEqual([]);
    expect(ticks[2].memory.resumeId).toBeNull();
  });

  it("a memory restored after a reload past 00:00:30 still resumes the paused song", () => {
    const restored: MidnightMemory = { ...NO_MEMORY, midnight: MIDNIGHT, pausedId: "long" };
    const d = decideMidnight({
      now: MIDNIGHT + 5 * 60_000,
      snapshot: room([song("long", "playing", 600)], "paused"),
      interstitialMs: 8000,
      memory: restored,
    });
    expect(d.commands).toEqual([{ kind: "resume" }]);
    expect(d.memory.resumeId).toBe("long");
  });

  it("a host changing the theme away during the hold releases it: the held song resumes", () => {
    let memory: MidnightMemory = NO_MEMORY;
    const tick = (now: number, snapshot: RoomSnapshot, newYearTheme: boolean) => {
      const d = decideMidnight({ now, snapshot, interstitialMs: 8000, memory, newYearTheme });
      memory = d.memory;
      return d;
    };
    tick(at(23, 57, 30), room([]), true);
    const held = tick(at(23, 57, 40), room([song("b", "playing", 300)]), true);
    expect(held.screen).toBe("hold");
    const away = tick(at(23, 57, 50), room([song("b", "playing", 300)], "paused"), false);
    expect(away.commands).toEqual([{ kind: "resume" }]);
    expect(away.screen).toBe("none");
    expect(away.allowMidnightSong).toBe(true);
    expect(away.memory).toMatchObject({ midnight: null, heldId: null, resumeId: "b" });
    // Nothing more once it is playing, and no countdown on the other theme.
    const later = tick(at(23, 59, 30), room([song("b", "playing", 300)]), false);
    expect(later.commands).toEqual([]);
    expect(later.screen).toBe("none");
  });

  it("the held song resumes after the moment (not before)", () => {
    const ticks = run([
      [at(23, 57, 30), room([])],
      [at(23, 57, 40), room([song("b", "playing", 300)])],
      [MIDNIGHT + 5_000, room([song("b", "playing", 300)], "paused")],
      [MIDNIGHT + 30_500, room([song("b", "playing", 300)], "paused")],
    ]);
    expect(ticks[2].commands).toEqual([]);
    expect(ticks[3].commands).toEqual([{ kind: "resume" }]);
  });
});

describe("the midnight song", () => {
  // The server's stamp: the singer name stays the singer's own.
  const mid = (status: QueueItem["status"], who = "p-host") =>
    song("m", status, 200, "Nok", who, "midnight");
  // A name that looks like the old marker, without the stamp.
  const lookAlike = (status: QueueItem["status"], who: string) =>
    song("m", status, 200, "Nok (midnight)", who, null);

  it("before the hold the TV leaves it to the server: no moves, the flag off", () => {
    // Two cases found in review: alone, and first with another waiting.
    for (const queue of [
      [song("a", "playing"), mid("queued")],
      [song("a", "playing"), mid("queued"), song("b", "queued")],
      [mid("queued")],
    ]) {
      const [d] = run([[at(21, 30), room(queue)]]);
      expect(d.commands).toEqual([]);
      expect(d.allowMidnightSong).toBe(false);
      expect(d.holdAutoStart).toBe(false);
      expect(d.screen).toBe("none");
    }
  });

  it("is allowed from the hold on New Year's Eve, and any time it isn't New Year's Eve or the theme", () => {
    expect(midnightSongAllowed(at(18, 0), true)).toBe(false);
    expect(midnightSongAllowed(at(23, 56, 59), true)).toBe(false);
    expect(midnightSongAllowed(at(23, 57), true)).toBe(true);
    expect(midnightSongAllowed(MIDNIGHT + 1, true)).toBe(true);
    // A room opened after midnight, or still open the next evening.
    expect(midnightSongAllowed(new Date(2027, 0, 1, 19, 0).getTime(), true)).toBe(true);
    // Another day, another theme: never stranded.
    expect(midnightSongAllowed(new Date(2026, 11, 30, 21, 0).getTime(), true)).toBe(true);
    expect(midnightSongAllowed(at(21, 0), false)).toBe(true);
  });

  it("idle with only midnight songs waiting reads 'Saved for midnight'", () => {
    expect(savedForMidnight(room([mid("queued")]))?.id).toBe("m");
    expect(savedForMidnight(room([mid("queued"), song("b", "queued")]))).toBeNull();
    expect(savedForMidnight(room([song("a", "playing"), mid("queued")]))).toBeNull();
    expect(savedForMidnight(room([]))).toBeNull();
  });

  it("several midnight songs: the first goes to the front at the hold", () => {
    const m2 = song("m2", "queued", 200, "Ploy", "p-host", "midnight");
    const [d] = run([
      [at(23, 57, 1), room([song("a", "playing"), song("b", "queued"), mid("queued"), m2])],
    ]);
    expect(d.commands).toEqual([{ kind: "move", itemId: "m", beforeItemId: "b" }]);
    expect(d.nextAfterMidnight?.id).toBe("m");
  });

  it("a midnight song current in the window is always held, even when the TV first looks with it playing", () => {
    const [d] = run([[at(23, 58), room([mid("playing")], "playing")]]);
    expect(d.commands).toEqual([{ kind: "pause" }]);
    expect(d.screen).toBe("hold");
  });

  it("after a move, the TV waits up to five seconds for it to land before starting from idle", () => {
    const ticks = run([
      [at(23, 57, 0), room([song("b", "queued"), mid("queued")])],
      [at(23, 57, 4), room([song("b", "queued"), mid("queued")])],
      [at(23, 57, 6), room([song("b", "queued"), mid("queued")])], // the move never landed
    ]);
    expect(ticks.map((t) => t.holdAutoStart)).toEqual([true, true, false]);
    expect(ticks[0].commands).toEqual([{ kind: "move", itemId: "m", beforeItemId: "b" }]);
    expect(ticks[2].commands).toEqual([]);
  });

  it("goes to the front when the hold begins, once, and is held when it starts", () => {
    const ticks = run([
      [at(23, 57, 5), room([song("a", "playing"), song("b", "queued"), mid("queued")])],
      [at(23, 57, 6), room([song("a", "playing"), song("b", "queued"), mid("queued")])],
      [at(23, 58, 0), room([song("a", "done"), mid("playing"), song("b", "queued")])],
    ]);
    expect(ticks[0].commands).toEqual([{ kind: "move", itemId: "m", beforeItemId: "b" }]);
    expect(ticks[0].holdAutoStart).toBe(true); // nothing starts from idle until it has moved
    expect(ticks[1].commands).toEqual([]);
    expect(ticks[2].commands).toEqual([{ kind: "pause" }]);
    expect(ticks[2].nextAfterMidnight?.id).toBe("m");
  });

  for (const who of ["p-guest", "p-host", "p-tv"]) {
    it(`a look-alike '(midnight)' name without the stamp is ordinary, queued by ${who} (security)`, () => {
      expect(isMidnightSong(lookAlike("queued", who))).toBe(false);
      expect(savedForMidnight(room([lookAlike("queued", who)]))).toBeNull();
      const ticks = run([
        [
          at(23, 57, 5),
          room([song("a", "playing"), song("b", "queued"), lookAlike("queued", who)]),
        ],
      ]);
      expect(ticks[0].commands).toEqual([]);
    });
  }
});
