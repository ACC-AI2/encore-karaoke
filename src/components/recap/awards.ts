import type { Participant, QueueItem, RoomSnapshot } from "@/lib/room/types";
import { isEveryone, singerShown } from "@/themes/specials";
import { crowdFavourite, reactionTotal, scoreText } from "../reactions/model";

/**
 * End-of-night awards, computed from the snapshot alone (nothing is stored).
 *
 * People are grouped by `singerName`, trimmed and case-insensitive, not by
 * `participantId`: the host can queue a song for someone else ("Grandma"), so
 * the device that added a song isn't always the singer. A carol for everyone
 * (QueueItem.special, never the name) never wins a person award.
 *
 * Ties share the award. At most three names are shown; the rest are counted.
 * An award with no data is left out, never shown empty.
 */

export type AwardId =
  "first-on-mic" | "most-songs" | "top-rated" | "most-reactions" | "most-sung-artist";

export interface Award {
  id: AwardId;
  title: string;
  /** Up to three names (singers, or artists for "most-sung-artist"), earliest first. */
  winners: string[];
  /** Tied winners beyond the three shown. */
  moreWinners: number;
  /** "3 songs each", "4.5 ★ from 2 rated songs", "opened with Last Christmas". */
  detail: string;
  /** The songs that won it; used to tell a phone the award is its own. Empty for artists. */
  items: QueueItem[];
}

export const MAX_NAMES = 3;

/** Trimmed, lower case, inner spaces collapsed: how two spellings of one name compare. */
export function nameKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/** A carol for the whole room, as the server stamped it: not a person's song. */
const sungByEveryone = (item: QueueItem) => isEveryone(item);

/** Sung songs (status done), first sung first. `history` is most recent first. */
export function sungInOrder(snapshot: Pick<RoomSnapshot, "history">): QueueItem[] {
  return snapshot.history.filter((i) => i.status === "done").reverse();
}

interface Group {
  name: string;
  /** Position of this group's first song in the night, for stable order. */
  first: number;
  items: QueueItem[];
}

/** Group items by a key, keeping the first-seen spelling and first-seen order. */
function groupBy(
  items: QueueItem[],
  keyOf: (i: QueueItem) => string | null,
  nameOf: (i: QueueItem) => string,
) {
  const groups = new Map<string, Group>();
  items.forEach((item, index) => {
    const key = keyOf(item);
    if (key === null) return;
    const group = groups.get(key);
    if (group) group.items.push(item);
    else groups.set(key, { name: nameOf(item).trim(), first: index, items: [item] });
  });
  return [...groups.values()];
}

/** The groups that share the best value; null when nobody qualifies. */
function best(groups: Group[], value: (g: Group) => number | null) {
  let top: number | null = null;
  let winners: Group[] = [];
  for (const group of groups) {
    const v = value(group);
    if (v === null) continue;
    if (top === null || v > top) {
      top = v;
      winners = [group];
    } else if (v === top) winners.push(group);
  }
  if (top === null) return null;
  winners.sort((a, b) => a.first - b.first);
  return { top, winners };
}

function names(winners: Group[]) {
  return {
    winners: winners.slice(0, MAX_NAMES).map((g) => g.name),
    moreWinners: Math.max(0, winners.length - MAX_NAMES),
  };
}

const songs = (n: number) => `${n} ${n === 1 ? "song" : "songs"}`;

/** Songs with a score the room can trust: at least two ratings. */
const rated = (i: QueueItem) => i.crowdScore !== null && i.ratingCount >= 2;

export function computeAwards(snapshot: Pick<RoomSnapshot, "history">): Award[] {
  const sung = sungInOrder(snapshot);
  const people = sung.filter((i) => !sungByEveryone(i));
  const singers = groupBy(
    people,
    (i) => nameKey(i.singerName),
    (i) => i.singerName,
  );
  const awards: Award[] = [];

  // First on the mic: the first song sung by a person (a carol round that opens the night doesn't count).
  const opener = people[0];
  if (opener) {
    awards.push({
      id: "first-on-mic",
      title: "First on the mic",
      winners: [opener.singerName.trim()],
      moreWinners: 0,
      detail: `opened with ${opener.song.song}`,
      items: [opener],
    });
  }

  // Most songs: only worth a card when someone sang at least two.
  const most = best(singers, (g) => (g.items.length >= 2 ? g.items.length : null));
  if (most) {
    awards.push({
      id: "most-songs",
      title: "Most songs",
      ...names(most.winners),
      detail: most.winners.length > 1 ? `${songs(most.top)} each` : songs(most.top),
      items: most.winners.flatMap((g) => g.items),
    });
  }

  // Top-rated singer: mean crowd score over their songs with 2+ votes. Compared
  // at the one decimal people see, so two singers shown as 4.5 share it.
  const mean = (g: Group) => {
    const scored = g.items.filter(rated);
    if (scored.length === 0) return null;
    return Math.round((scored.reduce((sum, i) => sum + i.crowdScore!, 0) / scored.length) * 10);
  };
  const top = best(singers, mean);
  if (top) {
    const items = top.winners.flatMap((g) => g.items.filter(rated));
    const counts = new Set(top.winners.map((g) => g.items.filter(rated).length));
    const one = counts.size === 1 ? [...counts][0] : null;
    awards.push({
      id: "top-rated",
      title: "Top-rated singer",
      ...names(top.winners),
      detail:
        `${scoreText(top.top / 10)} ★` +
        (one === null ? "" : ` from ${one} rated ${one === 1 ? "song" : "songs"}`) +
        (top.winners.length > 1 ? " each" : ""),
      items,
    });
  }

  // Most reactions: the song the room cheered most (the server's count, kept
  // once a song finishes). A song award, so a carol can win it. Ties share.
  const cheered = groupBy(
    sung.filter((i) => (reactionTotal(i) ?? 0) > 0),
    (i) => i.id,
    singerShown,
  );
  const loudest = best(cheered, (g) => reactionTotal(g.items[0]));
  if (loudest) {
    const n = loudest.top;
    const word = `${n} ${n === 1 ? "reaction" : "reactions"}`;
    // Two of one singer's songs tied: name them once.
    const bySinger = loudest.winners.filter(
      (g, i, all) => all.findIndex((x) => nameKey(x.name) === nameKey(g.name)) === i,
    );
    awards.push({
      id: "most-reactions",
      title: "Most reactions",
      ...names(bySinger),
      detail:
        loudest.winners.length > 1
          ? `${word} each`
          : `${word} for ${loudest.winners[0].items[0].song.song}`,
      items: loudest.winners.flatMap((g) => g.items),
    });
  }

  // Most-sung artist: a song award, so carols count. Two or more songs.
  const artists = groupBy(
    sung,
    (i) => (i.song.artist?.trim() ? nameKey(i.song.artist) : null),
    (i) => i.song.artist ?? "",
  );
  const artist = best(artists, (g) => (g.items.length >= 2 ? g.items.length : null));
  if (artist) {
    awards.push({
      id: "most-sung-artist",
      title: artist.winners.length > 1 ? "Most-sung artists" : "Most-sung artist",
      ...names(artist.winners),
      detail: artist.winners.length > 1 ? `${songs(artist.top)} each` : songs(artist.top),
      items: [],
    });
  }

  return awards;
}

/**
 * Is this song "yours" on this phone? It was queued for this phone's
 * participant, or the phone queued it under its own display name. A song the
 * host queued for Grandma isn't the host's.
 */
export function isMine(
  item: Pick<QueueItem, "participantId" | "singerParticipantId" | "singerName">,
  me: Pick<Participant, "id" | "displayName">,
): boolean {
  if (item.singerParticipantId) return item.singerParticipantId === me.id;
  return item.participantId === me.id && nameKey(item.singerName) === nameKey(me.displayName);
}

export function awardIsMine(award: Award, me: Pick<Participant, "id" | "displayName">): boolean {
  return award.items.some((i) => isMine(i, me));
}

/** Everything the recap shows, from the snapshot alone. */
export function recapSummary(snapshot: Pick<RoomSnapshot, "history">) {
  const sung = sungInOrder(snapshot);
  const people = new Set(sung.filter((i) => !sungByEveryone(i)).map((i) => nameKey(i.singerName)))
    .size;
  return {
    sung,
    singers: people,
    favourite: crowdFavourite(snapshot.history),
    awards: computeAwards(snapshot),
  };
}

/** "Nok", "Nok and Mai", "Nok, Mai and Ploy", "Nok, Mai, Ploy and 2 more". */
export function joinNames(winners: string[], more = 0): string {
  const all = more > 0 ? [...winners, `${more} more`] : winners;
  if (all.length <= 1) return all.join("");
  return `${all.slice(0, -1).join(", ")} and ${all[all.length - 1]}`;
}
