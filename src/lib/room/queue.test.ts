import { describe, expect, it } from "vitest";
import {
  CHANGEOVER_SECONDS,
  DEFAULT_SONG_SECONDS,
  estimateWaits,
  formatDuration,
  formatWait,
  formatFinishedAt,
  formatWaitShort,
  isMySong,
  myTurn,
  singerFor,
  singerIdOf,
  singsHere,
} from "./queue";
import { parseYouTubeId, similarity } from "./search";
import type { QueueItem, RoomSnapshot } from "./types";

function item(
  id: string,
  status: QueueItem["status"],
  duration: number | null,
  participantId = "p1",
): QueueItem {
  return {
    id,
    roomId: "r",
    participantId,
    singerName: "x",
    crowdScore: null,
    ratingCount: 0,
    myRating: null,
    finishedAt: null,
    ratingOpen: false,
    singerParticipantId: null,
    special: null,
    position: 1,
    status,
    createdAt: "",
    startedAt: null,
    song: {
      videoId: "aaaaaaaaaaa",
      song: "s",
      artist: null,
      versionTags: [],
      rawTitle: "s",
      channelId: null,
      channelTitle: null,
      durationSeconds: duration,
      language: "en",
      thumbnailUrl: null,
      source: "sync",
      starredChannel: true,
    },
  };
}

describe("estimateWaits", () => {
  it("counts half the current song when progress is unknown", () => {
    const waits = estimateWaits([
      item("a", "playing", 200),
      item("b", "queued", 100),
      item("c", "queued", 300),
    ]);
    expect(waits.map((w) => w.place)).toEqual([0, 1, 2]);
    expect(waits[0].seconds).toBe(0);
    expect(waits[1].seconds).toBe(100 + CHANGEOVER_SECONDS);
    expect(waits[2].seconds).toBe(100 + CHANGEOVER_SECONDS + 100 + CHANGEOVER_SECONDS);
  });

  it("uses startedAt on phones, clamped to the song", () => {
    const playing = { ...item("a", "playing", 200), startedAt: "2026-12-24T20:00:00Z" };
    const now = new Date("2026-12-24T20:02:30Z"); // 150 s in
    expect(estimateWaits([playing, item("b", "queued", 100)], undefined, now)[1].seconds).toBe(
      50 + CHANGEOVER_SECONDS,
    );
    const late = new Date("2026-12-24T20:10:00Z"); // past the end: next is about due
    expect(estimateWaits([playing, item("b", "queued", 100)], undefined, late)[1].seconds).toBe(
      CHANGEOVER_SECONDS,
    );
  });

  it("uses elapsed time when the TV knows it", () => {
    const waits = estimateWaits([item("a", "playing", 200), item("b", "queued", 100)], 150);
    expect(waits[1].seconds).toBe(50 + CHANGEOVER_SECONDS);
  });

  it("uses a default length when duration is missing, and handles no current song", () => {
    const waits = estimateWaits([item("a", "queued", null), item("b", "queued", 100)]);
    expect(waits.map((w) => w.place)).toEqual([1, 2]);
    expect(waits[0].seconds).toBe(0);
    expect(waits[1].seconds).toBe(DEFAULT_SONG_SECONDS + CHANGEOVER_SECONDS);
  });

  it("formats waits for people", () => {
    expect(formatWait({ itemId: "a", seconds: 0, place: 0 })).toBe("Singing now");
    expect(formatWait({ itemId: "a", seconds: 90, place: 1 })).toBe("Up next");
    expect(formatWait({ itemId: "a", seconds: 20, place: 2 })).toBe("About 1 min");
    expect(formatWait({ itemId: "a", seconds: 610, place: 3 })).toBe("About 10 min");
    expect(formatWait({ itemId: "a", seconds: 3600 + 600, place: 9 })).toBe("About 1 hr 10 min");
  });

  it("formats short waits for the TV rail", () => {
    expect(formatWaitShort({ itemId: "a", seconds: 90, place: 1 })).toBe("Next");
    expect(formatWaitShort({ itemId: "a", seconds: 610, place: 3 })).toBe("10 min");
  });

  it("formats durations", () => {
    expect(formatDuration(65)).toBe("1:05");
    expect(formatDuration(null)).toBeNull();
  });
});

describe("myTurn", () => {
  const snap = (queue: QueueItem[]): RoomSnapshot =>
    ({
      me: { id: "me" },
      queue,
      participants: [],
      history: [],
      room: {},
    }) as unknown as RoomSnapshot;
  it("is now when my song is playing, next when mine is first in line", () => {
    expect(myTurn(snap([item("a", "playing", 1, "me")]))?.kind).toBe("now");
    expect(myTurn(snap([item("a", "playing", 1, "x"), item("b", "queued", 1, "me")]))?.kind).toBe(
      "next",
    );
    expect(
      myTurn(
        snap([
          item("a", "playing", 1, "x"),
          item("b", "queued", 1, "y"),
          item("c", "queued", 1, "me"),
        ]),
      ),
    ).toBeNull();
    expect(myTurn(snap([item("b", "queued", 1, "me")]))?.kind).toBe("next");
  });
});

describe("myTurn with a singer participant", () => {
  const snap = (queue: QueueItem[]): RoomSnapshot =>
    ({
      me: { id: "me", displayName: "Grandma" },
      queue,
      participants: [],
      history: [],
      room: {},
    }) as unknown as RoomSnapshot;
  const forMe = (id: string, status: QueueItem["status"]) => ({
    ...item(id, status, 1, "host"),
    singerParticipantId: "me",
  });
  const forNok = (id: string, status: QueueItem["status"]) => ({
    ...item(id, status, 1, "me"),
    singerParticipantId: "nok",
  });

  it("is the singer's turn when the host queued the song for them", () => {
    expect(myTurn(snap([forMe("a", "playing")]))?.kind).toBe("now");
    expect(myTurn(snap([item("a", "playing", 1, "x"), forMe("b", "queued")]))?.kind).toBe("next");
  });

  it("isn't the adder's turn when the song is for someone else in the room", () => {
    expect(myTurn(snap([forNok("a", "playing")]))).toBeNull();
    expect(myTurn(snap([item("a", "playing", 1, "x"), forNok("b", "queued")]))).toBeNull();
  });

  it("is still the adder's turn for a typed name (no singer participant)", () => {
    // The host typed "Grandma" for someone without a phone: the host fetches her.
    expect(myTurn(snap([item("a", "playing", 1, "me")]))?.kind).toBe("now");
  });
});

describe("singer helpers", () => {
  const typed = item("a", "queued", 1, "host");
  const forNok = { ...item("b", "queued", 1, "host"), singerParticipantId: "nok" };
  const people = {
    participants: [
      { id: "host", displayName: "Ploy" },
      { id: "nok", displayName: "Nok" },
    ],
  } as unknown as RoomSnapshot;

  it("singerIdOf and singerFor follow singerParticipantId, else the adder", () => {
    expect(singerIdOf(typed)).toBe("host");
    expect(singerIdOf(forNok)).toBe("nok");
    expect(singerFor(people, forNok)?.displayName).toBe("Nok");
    expect(singerFor(people, typed)?.displayName).toBe("Ploy");
  });

  it("isMySong is the adder or the singer", () => {
    expect(isMySong(forNok, "host")).toBe(true);
    expect(isMySong(forNok, "nok")).toBe(true);
    expect(isMySong(forNok, "mai")).toBe(false);
    expect(isMySong(typed, "nok")).toBe(false);
  });

  it("singsHere: queued for me, or added here under my own name", () => {
    const me = (id: string, displayName: string) =>
      ({ me: { id, displayName } }) as unknown as RoomSnapshot;
    expect(singsHere(me("nok", "Nok"), forNok)).toBe(true);
    expect(singsHere(me("host", "Ploy"), forNok)).toBe(false);
    expect(singsHere(me("host", "Ploy"), { ...typed, singerName: " ploy " })).toBe(true);
    expect(singsHere(me("host", "Ploy"), { ...typed, singerName: "Grandma" })).toBe(false);
  });
});

describe("formatFinishedAt", () => {
  it("is the clock time a song finished, or null", () => {
    const at = { finishedAt: "2026-12-24T21:42:10.000Z" };
    expect(formatFinishedAt(at, { locale: "en-GB", timeZone: "UTC" })).toBe("21:42");
    expect(formatFinishedAt(at, { locale: "en-US", timeZone: "UTC" })).toBe("9:42 PM");
    expect(formatFinishedAt({ finishedAt: null })).toBeNull();
    expect(formatFinishedAt({ finishedAt: "not a time" })).toBeNull();
  });
});

describe("parseYouTubeId", () => {
  it.each([
    ["dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10", "dQw4w9WgXcQ"],
    ["youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ?si=xyz", "dQw4w9WgXcQ"],
    ["https://m.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/embed/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://example.com/watch?v=dQw4w9WgXcQ", null],
    ["not a link", null],
  ])("%s", (input, expected) => {
    expect(parseYouTubeId(input)).toBe(expected);
  });

  it("similarity is 1 for equal words and low for unrelated ones", () => {
    expect(similarity("queen", "queen")).toBe(1);
    expect(similarity("rhapsody", "rhapsdoy")).toBeGreaterThan(0.5);
    expect(similarity("abba", "zzzz")).toBe(0);
  });
});

describe("carols and the midnight song", () => {
  const snap = (queue: QueueItem[]): RoomSnapshot =>
    ({
      me: { id: "host", displayName: "Sam" },
      queue,
      participants: [],
      history: [],
      room: {},
    }) as unknown as RoomSnapshot;
  const special = (i: QueueItem, s: QueueItem["special"]) => ({ ...i, special: s });

  it("a carol the host queued is nobody's turn: not 'now' while it plays, not 'next' while it waits", () => {
    for (const s of ["everyone", "closing_carol"] as const) {
      expect(myTurn(snap([special(item("c", "playing", 100, "host"), s)]))).toBeNull();
      expect(
        myTurn(
          snap([item("a", "playing", 100, "x"), special(item("c", "queued", 100, "host"), s)]),
        ),
      ).toBeNull();
    }
    // The host's own song after a carol isn't "next" either: the carol is.
    expect(
      myTurn(
        snap([
          item("a", "playing", 100, "x"),
          special(item("c", "queued", 100, "host"), "everyone"),
          item("b", "queued", 100, "host"),
        ]),
      ),
    ).toBeNull();
  });

  it("a midnight song kept back isn't next: the song after it is, and it doesn't count in waits", () => {
    const queue = [
      item("a", "playing", 200, "x"),
      special(item("m", "queued", 300, "y"), "midnight"),
      item("b", "queued", 100, "host"),
    ];
    const kept = { midnightWaits: true };
    expect(myTurn(snap(queue), kept)).toMatchObject({ kind: "next", item: { id: "b" } });
    expect(myTurn(snap(queue))).toBeNull(); // not kept back (after the hold): m is next
    const waits = estimateWaits(queue, 100, undefined, kept);
    expect(waits[1]).toMatchObject({ itemId: "m", atMidnight: true });
    expect(formatWait(waits[1])).toBe("At midnight");
    expect(formatWaitShort(waits[1])).toBe("Midnight");
    expect(waits[2]).toMatchObject({ itemId: "b", place: 1, seconds: 100 + CHANGEOVER_SECONDS });
    expect(formatWait(waits[2])).toBe("Up next");
  });
});
