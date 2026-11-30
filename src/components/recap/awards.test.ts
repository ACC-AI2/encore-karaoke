import { describe, expect, it } from "vitest";
import type { QueueItem } from "@/lib/room/types";
import {
  awardIsMine,
  computeAwards,
  isMine,
  joinNames,
  nameKey,
  recapSummary,
  type AwardId,
} from "./awards";

let seq = 0;
/** A sung song. Pass items oldest first to `night()`. */
function sang(
  singerName: string,
  over: Partial<QueueItem> & { artist?: string | null } = {},
): QueueItem {
  const { artist = null, ...rest } = over;
  seq += 1;
  return {
    id: `i${seq}`,
    roomId: "r",
    song: {
      videoId: `v${seq}`,
      song: `Song ${seq}`,
      artist,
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
    participantId: `p-${nameKey(singerName)}`,
    singerName,
    position: seq,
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
    ...rest,
  };
}

/** The snapshot's history is most recent first; tests read better oldest first. */
const night = (...items: QueueItem[]) => ({ history: [...items].reverse() });

const award = (items: QueueItem[], id: AwardId) =>
  computeAwards(night(...items)).find((a) => a.id === id);

describe("names", () => {
  it("groups trimmed and case-insensitive", () => {
    expect(nameKey("  Nok  ")).toBe(nameKey("nok"));
    expect(nameKey("Grand  Ma")).toBe("grand ma");
    // Thai marks tell names apart: never folded away when grouping.
    expect(nameKey("นิ้ง")).not.toBe(nameKey("นิง"));
  });

  it("joins up to three names and counts the rest", () => {
    expect(joinNames(["Nok"])).toBe("Nok");
    expect(joinNames(["Nok", "Mai"])).toBe("Nok and Mai");
    expect(joinNames(["Nok", "Mai", "Ploy"])).toBe("Nok, Mai and Ploy");
    expect(joinNames(["Nok", "Mai", "Ploy"], 2)).toBe("Nok, Mai, Ploy and 2 more");
  });
});

describe("computeAwards", () => {
  it("is empty for a night with nothing sung", () => {
    expect(computeAwards({ history: [] })).toEqual([]);
    // Skipped and failed songs weren't sung.
    expect(
      computeAwards(night(sang("Nok", { status: "skipped" }), sang("Mai", { status: "failed" }))),
    ).toEqual([]);
  });

  it("one singer, one song, no votes: only first on the mic", () => {
    const a = sang("Nok");
    const awards = computeAwards(night(a));
    expect(awards.map((x) => x.id)).toEqual(["first-on-mic"]);
    expect(awards[0].winners).toEqual(["Nok"]);
    expect(awards[0].detail).toBe(`opened with ${a.song.song}`);
  });

  it("one singer, several songs: most songs and first on the mic, no top-rated without 2 votes", () => {
    const items = [sang("Nok"), sang("nok ", { crowdScore: 5, ratingCount: 1 }), sang("NOK")];
    const awards = computeAwards(night(...items));
    expect(awards.map((x) => x.id)).toEqual(["first-on-mic", "most-songs"]);
    const most = awards.find((x) => x.id === "most-songs")!;
    // The first-seen spelling names the group.
    expect(most.winners).toEqual(["Nok"]);
    expect(most.detail).toBe("3 songs");
    expect(most.items).toHaveLength(3);
  });

  it("most songs needs someone with at least two", () => {
    expect(award([sang("Nok"), sang("Mai"), sang("Ploy")], "most-songs")).toBeUndefined();
  });

  it("most songs: a tie shares it, earliest singer first, three names then a count", () => {
    const items = ["Nok", "Mai", "Ploy", "Joe", "Ann"].flatMap((n) => [sang(n), sang(n)]);
    const most = award([...items, sang("Solo")], "most-songs")!;
    expect(most.winners).toEqual(["Nok", "Mai", "Ploy"]);
    expect(most.moreWinners).toBe(2);
    expect(most.detail).toBe("2 songs each");
  });

  it("groups by singer name, not by the device that queued it", () => {
    // The host queues two songs for Grandma and one for herself.
    const host = "p-host";
    const items = [
      sang("Grandma", { participantId: host }),
      sang("Ploy", { participantId: host }),
      sang("grandma", { participantId: host }),
    ];
    const most = award(items, "most-songs")!;
    expect(most.winners).toEqual(["Grandma"]);
    expect(recapSummary(night(...items)).singers).toBe(2);
  });

  it("top-rated: the mean over songs with 2+ votes, one-vote songs ignored", () => {
    const items = [
      sang("Nok", { crowdScore: 4, ratingCount: 2 }),
      sang("Nok", { crowdScore: 5, ratingCount: 3 }),
      sang("Nok", { crowdScore: 1, ratingCount: 1 }), // ignored
      sang("Mai", { crowdScore: 4.4, ratingCount: 4 }),
      sang("Ploy", { crowdScore: 5, ratingCount: 1 }), // not enough votes
    ];
    const top = award(items, "top-rated")!;
    expect(top.winners).toEqual(["Nok"]);
    expect(top.detail).toBe("4.5 ★ from 2 rated songs");
    expect(top.items.map((i) => i.crowdScore)).toEqual([4, 5]);
  });

  it("top-rated: absent when no song has two votes", () => {
    const items = [sang("Nok", { crowdScore: 5, ratingCount: 1 }), sang("Mai")];
    expect(award(items, "top-rated")).toBeUndefined();
  });

  it("top-rated: singers equal at one decimal share it", () => {
    const items = [
      sang("Nok", { crowdScore: 4.5, ratingCount: 2 }),
      sang("Mai", { crowdScore: 4.4, ratingCount: 2 }),
      sang("Mai", { crowdScore: 4.6, ratingCount: 2 }),
      sang("Ploy", { crowdScore: 3, ratingCount: 5 }),
    ];
    const top = award(items, "top-rated")!;
    expect(top.winners).toEqual(["Nok", "Mai"]);
    // Different numbers of rated songs: just the score.
    expect(top.detail).toBe("4.5 ★ each");
  });

  it("most-sung artist: case-insensitive, two or more, ties shared, carols count", () => {
    const items = [
      sang("Nok", { artist: "ABBA" }),
      sang("Everyone", { artist: "Abba", special: "everyone" }),
      sang("Mai", { artist: "Queen" }),
      sang("Mai", { artist: "Wham!" }),
    ];
    const artist = award(items, "most-sung-artist")!;
    expect(artist.title).toBe("Most-sung artist");
    expect(artist.winners).toEqual(["ABBA"]);
    expect(artist.detail).toBe("2 songs");
    expect(artist.items).toEqual([]);

    const tie = award([...items, sang("Ploy", { artist: "Queen" })], "most-sung-artist")!;
    expect(tie.title).toBe("Most-sung artists");
    expect(tie.winners).toEqual(["ABBA", "Queen"]);
    expect(tie.detail).toBe("2 songs each");

    expect(
      award([sang("Nok", { artist: "ABBA" }), sang("Mai")], "most-sung-artist"),
    ).toBeUndefined();
  });

  it("a carol for everyone never wins a person award", () => {
    const items = [
      sang("Everyone", { crowdScore: 5, ratingCount: 6, special: "everyone" }),
      sang("Everyone", { crowdScore: 5, ratingCount: 6, special: "everyone" }),
      sang("Everyone, last song", { crowdScore: 5, ratingCount: 6, special: "closing_carol" }),
      sang("Nok", { crowdScore: 3, ratingCount: 2 }),
    ];
    const awards = computeAwards(night(...items));
    // The carol round opened the night; Nok is still the first person on the mic.
    expect(awards.find((a) => a.id === "first-on-mic")!.winners).toEqual(["Nok"]);
    expect(awards.find((a) => a.id === "most-songs")).toBeUndefined();
    expect(awards.find((a) => a.id === "top-rated")!.winners).toEqual(["Nok"]);
    expect(recapSummary(night(...items)).singers).toBe(1);
  });

  it("a night of only carols has no person awards", () => {
    const items = [
      sang("Everyone", { special: "everyone" }),
      sang("Everyone", { special: "everyone" }),
    ];
    expect(computeAwards(night(...items))).toEqual([]);
    expect(recapSummary(night(...items)).singers).toBe(0);
  });

  it("a look-alike name without the server's stamp is a person's song", () => {
    // Names never decide it: only QueueItem.special does.
    const items = [
      sang("Everyone", { crowdScore: 5, ratingCount: 2, special: null }),
      sang("Everyone", { special: null }),
    ];
    const awards = computeAwards(night(...items));
    expect(awards.find((a) => a.id === "first-on-mic")!.winners).toEqual(["Everyone"]);
    expect(awards.find((a) => a.id === "most-songs")!.winners).toEqual(["Everyone"]);
    expect(recapSummary(night(...items)).singers).toBe(1);
  });
});

describe("yours", () => {
  const me = { id: "p-host", displayName: "Ploy" };

  it("is yours when this phone queued it under its own name", () => {
    expect(isMine(sang(" ploy ", { participantId: "p-host" }), me)).toBe(true);
    // Queued by this phone for someone else: not yours.
    expect(isMine(sang("Grandma", { participantId: "p-host" }), me)).toBe(false);
    // Someone else's device using the same name: not yours.
    expect(isMine(sang("Ploy", { participantId: "p-other" }), me)).toBe(false);
  });

  it("marks the awards a phone shares in, never the artist card", () => {
    const items = [
      sang("Ploy", { participantId: "p-host", artist: "ABBA", crowdScore: 4, ratingCount: 2 }),
      sang("Ploy", { participantId: "p-host", artist: "ABBA" }),
      sang("Nok", { crowdScore: 5, ratingCount: 2 }),
      sang("Nok"),
    ];
    const mine = computeAwards(night(...items))
      .filter((a) => awardIsMine(a, me))
      .map((a) => a.id);
    // First on the mic, and a share of most songs (2 each). Nok out-rated her.
    expect(mine).toEqual(["first-on-mic", "most-songs"]);
  });
});

describe("most reactions (the server's per-song counts)", () => {
  const counts = (n: number, emoji: "👏" | "🔥" = "🔥") => ({
    "👏": 0,
    "🔥": 0,
    "😍": 0,
    "😂": 0,
    "🎉": 0,
    "🙌": 0,
    [emoji]: n,
  });

  it("goes to the song with the most reactions", () => {
    const loud = sang("Nok", { reactionCounts: counts(12) });
    const items = [sang("Mai", { reactionCounts: counts(3, "👏") }), loud];
    const a = award(items, "most-reactions")!;
    expect(a.winners).toEqual(["Nok"]);
    expect(a.detail).toBe(`12 reactions for ${loud.song.song}`);
    expect(a.items).toEqual([loud]);
  });

  it("ties share it, and one singer's two tied songs name them once", () => {
    const items = [
      sang("Nok", { reactionCounts: counts(5) }),
      sang("Mai", { reactionCounts: counts(5, "👏") }),
      sang("Nok", { reactionCounts: counts(5) }),
    ];
    const a = award(items, "most-reactions")!;
    expect(a.winners).toEqual(["Nok", "Mai"]);
    expect(a.detail).toBe("5 reactions each");
    expect(a.items).toHaveLength(3);
  });

  it("is left out with no counts (an older server) or no reactions at all", () => {
    expect(award([sang("Nok"), sang("Mai")], "most-reactions")).toBeUndefined();
    expect(award([sang("Nok", { reactionCounts: counts(0) })], "most-reactions")).toBeUndefined();
  });

  it("only counts songs that were sung", () => {
    const skipped = sang("Mai", { status: "skipped", reactionCounts: counts(40) });
    expect(
      award([skipped, sang("Nok", { reactionCounts: counts(1) })], "most-reactions")!.winners,
    ).toEqual(["Nok"]);
  });
});

describe("yours, with a singer participant", () => {
  const nok = { id: "p-nok", displayName: "Nok" };
  const host = { id: "p-host", displayName: "Ploy" };

  it("is the singer's when the host queued it for them, not the host's", () => {
    const forNok = sang("Nok", { participantId: "p-host", singerParticipantId: "p-nok" });
    expect(isMine(forNok, nok)).toBe(true);
    expect(isMine(forNok, host)).toBe(false);
  });

  it("follows the participant, not the name, when they differ", () => {
    // Nok renamed herself after it was queued, or a midnight mark: still hers.
    const renamed = sang("Nokky", { participantId: "p-host", singerParticipantId: "p-nok" });
    expect(isMine(renamed, nok)).toBe(true);
    // Somebody else called Nok, queued for another participant: not hers.
    expect(isMine(sang("Nok", { participantId: "p-host", singerParticipantId: "p-x" }), nok)).toBe(
      false,
    );
  });
});
