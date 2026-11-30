import { currentItem, isMySong } from "@/lib/room/queue";
import {
  REACTION_EMOJI,
  type QueueItem,
  type Reaction,
  type ReactionEmoji,
  type RoomSnapshot,
} from "@/lib/room/types";
import { isEveryone } from "@/themes/specials";

/** What a screen reader says for each reaction button. */
export const REACTION_LABELS: Record<ReactionEmoji, string> = {
  "👏": "Clap",
  "🔥": "Fire",
  "😍": "Love it",
  "😂": "Laughing",
  "🎉": "Party",
  "🙌": "Hands up",
};

/** "4.6" (always one decimal). */
export function scoreText(score: number): string {
  return score.toFixed(1);
}

export function votesText(count: number): string {
  return `${count} ${count === 1 ? "vote" : "votes"}`;
}

/** Can people tell this song's score yet? */
export function hasScore(item: QueueItem): item is QueueItem & { crowdScore: number } {
  return item.crowdScore !== null && item.ratingCount > 0;
}

/**
 * The night's crowd favourite: the highest score among sung songs with at
 * least two ratings. Ties go to more votes, then to the earlier song.
 * `history` is most recent first, as in the snapshot.
 */
export function crowdFavourite(history: QueueItem[]): QueueItem | null {
  const sung = history
    .map((item, i) => ({ item, order: history.length - i }))
    .filter(
      ({ item }) => item.status === "done" && item.crowdScore !== null && item.ratingCount >= 2,
    );
  sung.sort(
    (a, b) =>
      b.item.crowdScore! - a.item.crowdScore! ||
      b.item.ratingCount - a.item.ratingCount ||
      a.order - b.order,
  );
  return sung[0]?.item ?? null;
}

/* -------------------------------- tally -------------------------------- */

export type ReactionCount = { emoji: ReactionEmoji; count: number };

/** Biggest first; ties keep the reaction bar's order. Zeros are left out. */
function ranked(entries: Iterable<[ReactionEmoji, number]>, n: number): ReactionCount[] {
  return [...entries]
    .filter(([, count]) => count > 0)
    .map(([emoji, count]) => ({ emoji, count }))
    .sort(
      (a, b) =>
        b.count - a.count || REACTION_EMOJI.indexOf(a.emoji) - REACTION_EMOJI.indexOf(b.emoji),
    )
    .slice(0, n);
}

/** A finished song's most-sent reactions, from the server's counts; null when it has none. */
export function topReactions(
  item: Pick<QueueItem, "reactionCounts">,
  n = 3,
): ReactionCount[] | null {
  if (!item.reactionCounts) return null;
  return ranked(
    REACTION_EMOJI.map((e) => [e, item.reactionCounts?.[e] ?? 0] as [ReactionEmoji, number]),
    n,
  );
}

/** All reactions a finished song got, from the server's counts; null when it has none. */
export function reactionTotal(item: Pick<QueueItem, "reactionCounts">): number | null {
  if (!item.reactionCounts) return null;
  return REACTION_EMOJI.reduce((sum, e) => sum + (item.reactionCounts?.[e] ?? 0), 0);
}

/**
 * Reactions counted per song, client-side on the TV, from the live stream.
 * Mutable on purpose: it changes many times a second and nothing re-renders
 * for it; the interstitial reads it once.
 */
export class ReactionTally {
  private counts = new Map<string, Map<ReactionEmoji, number>>();

  add(reaction: Pick<Reaction, "itemId" | "emoji">) {
    if (!reaction.itemId) return;
    let item = this.counts.get(reaction.itemId);
    if (!item) {
      item = new Map();
      this.counts.set(reaction.itemId, item);
      // A night is a few dozen songs; keep the memory bounded anyway.
      if (this.counts.size > 200) this.counts.delete(this.counts.keys().next().value!);
    }
    item.set(reaction.emoji, (item.get(reaction.emoji) ?? 0) + 1);
  }

  /** The most-sent reactions for a song, biggest first; ties keep the bar's order. */
  top(itemId: string, n = 3): ReactionCount[] {
    const item = this.counts.get(itemId);
    if (!item) return [];
    return ranked(item.entries(), n);
  }

  total(itemId: string): number {
    let sum = 0;
    for (const c of this.counts.get(itemId)?.values() ?? []) sum += c;
    return sum;
  }
}

/* --------------------------------- lane -------------------------------- */

export interface Bubble {
  id: string;
  emoji: ReactionEmoji;
  participantId: string;
  /** Taps folded into this bubble. */
  count: number;
  born: number;
  /** 0..1, the bubble's lane position; derived from its id so it never jumps. */
  x: number;
}

export interface LaneOptions {
  /** Most bubbles on screen at once. */
  cap: number;
  /** How long a bubble lives, ms. */
  lifetime: number;
  /** A tap from the same phone with the same emoji within this many ms joins the last bubble. */
  joinWithin: number;
}

/** `lifetime` outlasts the slowest rise in CSS (4.2s x 1.1 in the Christmas theme). */
export const LANE_DEFAULTS: LaneOptions = { cap: 20, lifetime: 4800, joinWithin: 700 };

function hash01(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return ((h >>> 0) % 1000) / 1000;
}

/**
 * Admit a batch of reactions to the lane. Pure. Expired bubbles go; each
 * reaction either joins a recent bubble (same phone, same emoji), takes a new
 * bubble while under the cap, or at the cap joins the youngest bubble with
 * the same emoji, else is dropped (it still counts in the tally). So 30 phones
 * spamming never puts more than `cap` elements on the TV.
 */
export function admit(
  live: readonly Bubble[],
  incoming: readonly Reaction[],
  now: number,
  options: LaneOptions = LANE_DEFAULTS,
): Bubble[] {
  const out = live.filter((b) => now - b.born < options.lifetime).map((b) => ({ ...b }));
  for (const r of incoming) {
    const recent = findLast(
      out,
      (b) =>
        b.participantId === r.participantId &&
        b.emoji === r.emoji &&
        now - b.born < options.joinWithin,
    );
    if (recent) {
      recent.count++;
      continue;
    }
    if (out.length < options.cap) {
      out.push({
        id: r.id,
        emoji: r.emoji,
        participantId: r.participantId,
        count: 1,
        born: now,
        x: hash01(r.id),
      });
      continue;
    }
    const same = findLast(out, (b) => b.emoji === r.emoji);
    if (same) same.count++;
  }
  return out;
}

function findLast<T>(list: T[], fn: (t: T) => boolean): T | undefined {
  for (let i = list.length - 1; i >= 0; i--) if (fn(list[i])) return list[i];
  return undefined;
}

/* ------------------------------ phone rating ----------------------------- */

export interface RatingPrompt {
  /** This phone's own song that just ended, once someone has rated it. */
  result: (QueueItem & { crowdScore: number }) | null;
  /** The one song to offer stars for. */
  rate: { item: QueueItem; when: "now" | "just-ended" } | null;
}

/**
 * What the phone's rating row shows, if anything:
 * - stars for the song that just ended, if this phone hasn't rated it (its
 *   last chance); otherwise stars for the playing song. Whether a song may be
 *   rated is the server's call (`ratingOpen`: closed for the tv, the phone
 *   that added it and its singer, and once the song after it has finished).
 * - for the phone that added the song that just ended, or its singer: its
 *   score, once someone has rated it.
 * `dismissed` holds item ids this phone has waved away.
 */
export function ratingPrompt(
  snapshot: RoomSnapshot,
  dismissed: readonly string[],
): RatingPrompt | null {
  if (snapshot.room.status !== "open" || snapshot.me.role === "tv") return null;
  const playing = currentItem(snapshot);
  const last = snapshot.history[0]?.status === "done" ? snapshot.history[0] : undefined;
  let rate: RatingPrompt["rate"] = null;
  // A carol for everyone isn't one person's song to rate (reactions still are).
  const rateable = (i: QueueItem) => i.ratingOpen && !isEveryone(i) && !dismissed.includes(i.id);
  if (last && rateable(last) && last.myRating === null) {
    rate = { item: last, when: "just-ended" };
  } else if (playing && rateable(playing)) {
    rate = { item: playing, when: "now" };
  }
  const result =
    last && isMySong(last, snapshot.me.id) && hasScore(last) && !dismissed.includes(last.id)
      ? last
      : null;
  return rate || result ? { rate, result } : null;
}

/** "Nok's Last Christmas"; "your Last Christmas" when the singer is this phone's owner. */
export function possessive(name: string): string {
  return /s$/i.test(name) ? `${name}’` : `${name}’s`;
}
