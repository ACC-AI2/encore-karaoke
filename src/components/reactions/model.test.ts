import { describe, expect, it } from "vitest";
import type { Participant, QueueItem, Reaction, RoomSnapshot } from "@/lib/room/types";
import {
  admit,
  crowdFavourite,
  LANE_DEFAULTS,
  possessive,
  ratingPrompt,
  ReactionTally,
  reactionTotal,
  scoreText,
  topReactions,
  votesText,
} from "./model";

function item(id: string, over: Partial<QueueItem> = {}): QueueItem {
  return {
    id,
    roomId: "r",
    song: {
      videoId: "aaaaaaaaaaa",
      song: `Song ${id}`,
      artist: null,
      versionTags: [],
      rawTitle: "",
      channelId: null,
      channelTitle: null,
      durationSeconds: 200,
      language: "en",
      thumbnailUrl: null,
      source: "sync",
      starredChannel: false,
    },
    participantId: "other",
    singerName: "Nok",
    position: 1,
    status: "done",
    createdAt: "",
    startedAt: null,
    crowdScore: null,
    ratingCount: 0,
    myRating: null,
    finishedAt: null,
    ratingOpen: false,
    singerParticipantId: null,
    special: null,
    ...over,
  };
}

const me: Participant = {
  id: "me",
  roomId: "r",
  userId: "u",
  displayName: "Ploy",
  avatar: "mic",
  colour: "#ffffff",
  role: "guest",
};

function snap(
  queue: QueueItem[],
  history: QueueItem[],
  over: Partial<RoomSnapshot> = {},
): RoomSnapshot {
  const playing = queue.find((q) => q.status === "playing");
  return {
    room: {
      id: "r",
      code: "ABCD",
      themeId: "classic",
      status: "open",
      locked: false,
      currentItemId: playing?.id ?? null,
      playback: "playing",
      restartNonce: 0,
      hostKeyRotatedAt: null,
    },
    me,
    participants: [me],
    queue,
    history,
    ...over,
  };
}

const reaction = (id: string, participantId = "p1", emoji: Reaction["emoji"] = "👏"): Reaction => ({
  id,
  participantId,
  emoji,
  itemId: "i1",
  createdAt: "",
});

describe("score text", () => {
  it("always shows one decimal and counts votes", () => {
    expect(scoreText(4)).toBe("4.0");
    expect(scoreText(4.56)).toBe("4.6");
    expect(votesText(1)).toBe("1 vote");
    expect(votesText(7)).toBe("7 votes");
  });
  it("possessive", () => {
    expect(possessive("Nok")).toBe("Nok’s");
    expect(possessive("James")).toBe("James’");
  });
});

describe("crowdFavourite", () => {
  it("needs two ratings and a sung song", () => {
    expect(
      crowdFavourite([
        item("a", { crowdScore: 5, ratingCount: 1 }),
        item("b", { crowdScore: 4.9, ratingCount: 3, status: "skipped" }),
      ]),
    ).toBeNull();
  });
  it("picks the highest score, then more votes, then the earlier song", () => {
    // history is most recent first: c was sung first.
    const h = [
      item("a", { crowdScore: 4.5, ratingCount: 9 }),
      item("b", { crowdScore: 4.8, ratingCount: 3 }),
      item("c", { crowdScore: 4.8, ratingCount: 3 }),
      item("d", { crowdScore: 4.8, ratingCount: 2 }),
    ];
    expect(crowdFavourite(h)?.id).toBe("c");
    h[1] = item("b", { crowdScore: 4.8, ratingCount: 4 });
    expect(crowdFavourite(h)?.id).toBe("b");
  });
});

describe("ReactionTally", () => {
  it("counts per song and ranks the top ones", () => {
    const t = new ReactionTally();
    for (const e of ["🔥", "👏", "🔥", "😂", "👏", "🔥"] as const)
      t.add({ itemId: "i1", emoji: e });
    t.add({ itemId: "i2", emoji: "🎉" });
    t.add({ itemId: null, emoji: "🎉" });
    expect(t.top("i1", 2)).toEqual([
      { emoji: "🔥", count: 3 },
      { emoji: "👏", count: 2 },
    ]);
    expect(t.total("i1")).toBe(6);
    expect(t.top("nope")).toEqual([]);
  });
});

describe("lane admission", () => {
  it("joins quick repeats from one phone into one bubble", () => {
    let live = admit([], [reaction("r1"), reaction("r2")], 0);
    expect(live).toHaveLength(1);
    expect(live[0].count).toBe(2);
    live = admit(live, [reaction("r3")], LANE_DEFAULTS.joinWithin + 1);
    expect(live).toHaveLength(2);
  });

  it("never holds more than the cap, however many phones spam", () => {
    let live: ReturnType<typeof admit> = [];
    for (let t = 0; t < 50; t++) {
      const batch = Array.from({ length: 30 }, (_, p) =>
        reaction(`r${t}-${p}`, `p${p}`, p % 2 ? "🔥" : "👏"),
      );
      live = admit(live, batch, t * 100);
      expect(live.length).toBeLessThanOrEqual(LANE_DEFAULTS.cap);
    }
    expect(live.reduce((n, b) => n + b.count, 0)).toBeGreaterThan(LANE_DEFAULTS.cap);
  });

  it("lets bubbles expire", () => {
    const live = admit([], [reaction("r1")], 0);
    expect(admit(live, [], LANE_DEFAULTS.lifetime)).toHaveLength(0);
  });

  it("gives a bubble a stable lane position from its id", () => {
    const a = admit([], [reaction("r1")], 0)[0];
    const b = admit([], [reaction("r1")], 5)[0];
    expect(a.x).toBe(b.x);
    expect(a.x).toBeGreaterThanOrEqual(0);
    expect(a.x).toBeLessThan(1);
  });
});

describe("ratingPrompt", () => {
  // The server says per device whether an item may be rated (ratingOpen).
  const playing = (over: Partial<QueueItem> = {}) =>
    item("now", { status: "playing", ratingOpen: true, ...over });
  const last = (over: Partial<QueueItem> = {}) => item("last", { ratingOpen: true, ...over });

  it("offers the playing song when the server says it's open to this phone", () => {
    expect(ratingPrompt(snap([playing()], []), [])?.rate).toEqual({
      item: playing(),
      when: "now",
    });
    expect(ratingPrompt(snap([playing({ ratingOpen: false })], []), [])).toBeNull();
  });

  it("never offers stars for a carol for everyone (reactions only)", () => {
    for (const special of ["everyone", "closing_carol"] as const) {
      expect(ratingPrompt(snap([playing({ special })], []), [])).toBeNull();
      expect(ratingPrompt(snap([], [last({ special })]), [])).toBeNull();
    }
    // The midnight song is one person's song: rated as usual.
    expect(ratingPrompt(snap([playing({ special: "midnight" })], []), [])?.rate?.when).toBe("now");
  });

  it("trusts ratingOpen over who added it: no client-side rule", () => {
    // Closed although someone else added it (e.g. it was queued for this phone).
    expect(
      ratingPrompt(snap([playing({ singerParticipantId: "me", ratingOpen: false })], []), []),
    ).toBeNull();
    // Open is open, whoever the server counts.
    expect(ratingPrompt(snap([playing({ participantId: "me" })], []), [])?.rate?.item.id).toBe(
      "now",
    );
  });

  it("offers the song that just ended first while you haven't rated it", () => {
    expect(ratingPrompt(snap([playing()], [last()]), [])?.rate?.item.id).toBe("last");
    const rated = last({ myRating: 4 });
    expect(ratingPrompt(snap([playing()], [rated]), [])?.rate?.item.id).toBe("now");
    // Closed (the song after it has finished, or it's this phone's): the playing one instead.
    expect(ratingPrompt(snap([playing()], [last({ ratingOpen: false })]), [])?.rate?.item.id).toBe(
      "now",
    );
  });

  it("respects dismissals and never prompts in the lobby, an ended room or on the tv", () => {
    expect(ratingPrompt(snap([playing()], []), ["now"])).toBeNull();
    expect(ratingPrompt(snap([playing()], [last()]), ["last"])?.rate?.item.id).toBe("now");
    const s = snap([playing()], []);
    expect(ratingPrompt({ ...s, room: { ...s.room, status: "lobby" } }, [])).toBeNull();
    expect(ratingPrompt({ ...s, room: { ...s.room, status: "ended" } }, [])).toBeNull();
    expect(ratingPrompt({ ...s, me: { ...me, role: "tv" } }, [])).toBeNull();
  });

  it("shows the adder their score once it has votes, beside stars for the next song", () => {
    const mine = item("mine", { participantId: "me" });
    expect(ratingPrompt(snap([playing()], [mine]), [])?.result).toBeNull();
    const scored = item("mine", { participantId: "me", crowdScore: 4.6, ratingCount: 7 });
    const p = ratingPrompt(snap([playing()], [scored]), []);
    expect(p?.result?.id).toBe("mine");
    expect(p?.rate?.item.id).toBe("now");
  });

  it("shows the singer their score when the host queued the song for them", () => {
    const forMe = item("for-me", {
      participantId: "host",
      singerParticipantId: "me",
      crowdScore: 4.2,
      ratingCount: 3,
    });
    expect(ratingPrompt(snap([], [forMe]), [])?.result?.id).toBe("for-me");
    // Someone else's song, sung by someone else: no verdict here.
    const theirs = item("theirs", {
      participantId: "host",
      singerParticipantId: "nok",
      crowdScore: 4.2,
      ratingCount: 3,
    });
    expect(ratingPrompt(snap([], [theirs]), [])).toBeNull();
    // Dismissed: hidden.
    expect(ratingPrompt(snap([], [forMe]), ["for-me"])).toBeNull();
  });

  it("skipped songs aren't rated", () => {
    expect(
      ratingPrompt(snap([], [item("s", { status: "skipped", ratingOpen: true })]), []),
    ).toBeNull();
  });
});

describe("topReactions and reactionTotal (the server's per-song counts)", () => {
  const counts = (over: Partial<Record<Reaction["emoji"], number>>) => ({
    "👏": 0,
    "🔥": 0,
    "😍": 0,
    "😂": 0,
    "🎉": 0,
    "🙌": 0,
    ...over,
  });

  it("ranks the counts biggest first, ties in the bar's order, zeros left out", () => {
    const it = item("a", { reactionCounts: counts({ "🔥": 5, "👏": 5, "🎉": 9, "😂": 1 }) });
    expect(topReactions(it, 3)).toEqual([
      { emoji: "🎉", count: 9 },
      { emoji: "👏", count: 5 },
      { emoji: "🔥", count: 5 },
    ]);
    expect(reactionTotal(it)).toBe(20);
  });

  it("is null when the item has no counts (not finished, or an older server)", () => {
    expect(topReactions(item("a"))).toBeNull();
    expect(reactionTotal(item("a"))).toBeNull();
  });

  it("is empty, not null, for a finished song nobody reacted to", () => {
    const quiet = item("a", { reactionCounts: counts({}) });
    expect(topReactions(quiet)).toEqual([]);
    expect(reactionTotal(quiet)).toBe(0);
  });
});
