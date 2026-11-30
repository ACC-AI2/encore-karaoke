import type { QueueItem, RoomSnapshot } from "@/lib/room/types";
import { formatFinishedAt, singerFor } from "@/lib/room/queue";
import { Avatar } from "../avatar";
import {
  hasScore,
  possessive,
  REACTION_LABELS,
  scoreText,
  topReactions,
  votesText,
} from "../reactions/model";
import { cx } from "../ui";
import { awardIsMine, isMine, joinNames, recapSummary, type Award, type AwardId } from "./awards";
import { singerShown } from "@/themes/specials";

const ICONS: Record<AwardId, string> = {
  "first-on-mic": "🎤",
  "most-songs": "🔁",
  "top-rated": "⭐",
  "most-reactions": "🙌",
  "most-sung-artist": "🎶",
};

/**
 * The TV's set list has a fixed height (the stage is 45em tall), so it shows
 * what fits, one line per song, then "and N more". Rows per column, measured
 * with the awards row (its text clamped) and without it.
 */
export function tvSetList(count: number, withAwards: boolean) {
  const bigRows = withAwards ? 6 : 11; // at 1.3em, two columns
  const smallRows = withAwards ? 6 : 13; // at 1.1em, three columns
  if (count <= bigRows * 2) return { columns: 2, big: true, max: count };
  return { columns: 3, big: false, max: Math.min(count, smallRows * 3) };
}

const thai = (item: QueueItem) => (item.song.language === "th" ? "th" : undefined);

/**
 * The end-of-night recap: the set list, the crowd favourite and the awards.
 * On the TV it fills the 16:9 stage (sizes in em, from `.tv-scale`); on a
 * phone (`compact`) it stacks, and marks the awards that are this phone's own.
 */
export function Recap({ snapshot, compact }: { snapshot: RoomSnapshot; compact?: boolean }) {
  const { sung, singers, favourite, awards } = recapSummary(snapshot);
  // Only a phone has a "you": on the TV, `me` is the TV itself.
  const me = compact ? snapshot.me : null;
  const favouriteSinger = favourite ? singerFor(snapshot, favourite) : undefined;
  const favouriteMine = Boolean(me && favourite && isMine(favourite, me));
  const ids = compact ? "recap-phone" : "recap-tv";
  const tv = tvSetList(sung.length, Boolean(favourite) || awards.length > 0);
  const shown = compact ? sung : sung.slice(0, tv.max);
  const favouriteScore = favourite && (
    <p className="mt-[0.3em] whitespace-nowrap">
      <span
        className={cx(
          "display text-spotlight tabular-nums",
          compact ? "text-3xl" : "text-[2.2em] leading-none",
        )}
      >
        {scoreText(favourite.crowdScore!)} ★
      </span>{" "}
      <span className={cx("text-muted", compact ? "text-sm" : "text-[1.1em]")}>
        {votesText(favourite.ratingCount)}
      </span>
    </p>
  );

  return (
    <div
      className={cx(
        "flex h-full flex-col",
        compact ? "gap-5" : "gap-[1.4em] px-[4em] pt-[3em] pb-[2em]",
      )}
      data-testid="recap"
    >
      <header>
        <h1
          className={cx("display display-case", compact ? "text-5xl" : "text-[5.5em] leading-none")}
        >
          That&rsquo;s a wrap
        </h1>
        <p className={cx("mt-[0.3em] text-muted", compact ? "text-lg" : "text-[1.6em]")}>
          {sung.length === 0
            ? "No songs were sung this time."
            : singers === 0
              ? `${sung.length} ${sung.length === 1 ? "song" : "songs"}, all sung together.`
              : `${sung.length} ${sung.length === 1 ? "song" : "songs"} from ${singers} ${singers === 1 ? "singer" : "singers"}.`}
        </p>
      </header>

      {(favourite || awards.length > 0) && (
        <section aria-labelledby={`${ids}-awards`} data-testid="awards">
          <h2 id={`${ids}-awards`} className={compact ? "mb-2 text-lg font-bold" : "sr-only"}>
            Awards
          </h2>
          <ul
            className={cx(
              compact ? "flex flex-col gap-3" : "flex items-stretch gap-[1em] text-[1em]",
            )}
          >
            {favourite && (
              <li
                data-testid="crowd-favourite"
                data-mine={favouriteMine || undefined}
                aria-labelledby={`${ids}-favourite`}
                className={cx(
                  "flex min-w-0 items-center rounded-[0.8em] border-spotlight bg-surface/90",
                  compact
                    ? "gap-3 border-2 px-4 py-3"
                    : "flex-[2] gap-[1.2em] border-[0.12em] px-[1.2em] py-[0.9em]",
                )}
              >
                <Avatar
                  avatar={favouriteSinger?.avatar ?? "mic"}
                  colour={favouriteSinger?.colour ?? "#ffffff"}
                  size={compact ? "md" : "lg"}
                  className={compact ? undefined : "size-[2.2em]! shrink-0 text-[1.6em]!"}
                />
                <div className="min-w-0 flex-1">
                  <h3
                    id={`${ids}-favourite`}
                    className={cx(
                      "flex flex-wrap items-center gap-2 font-bold text-muted",
                      compact ? "text-sm" : "text-[1.15em]",
                    )}
                  >
                    Crowd favourite
                    {favouriteMine && <MineBadge />}
                  </h3>
                  <p
                    className={cx(
                      "min-w-0 break-words",
                      compact ? "text-lg" : "line-clamp-3 text-[1.5em] leading-tight",
                    )}
                  >
                    <span className="font-bold">{possessive(singerShown(favourite))}</span>{" "}
                    <span lang={thai(favourite)}>{favourite.song.song}</span>
                    {favourite.song.artist && (
                      <span className="text-muted">, {favourite.song.artist}</span>
                    )}
                  </p>
                  {/* The score sits under the song, so a long name or title keeps its width. */}
                  {favouriteScore}
                </div>
              </li>
            )}
            {awards.map((award) => (
              <AwardCard
                key={award.id}
                award={award}
                compact={compact}
                mine={Boolean(me && awardIsMine(award, me))}
                labelId={`${ids}-${award.id}`}
              />
            ))}
          </ul>
        </section>
      )}

      {sung.length > 0 && (
        <section aria-labelledby={`${ids}-songs`} className="min-h-0">
          <h2 id={`${ids}-songs`} className={compact ? "mb-2 text-lg font-bold" : "sr-only"}>
            Set list
          </h2>
          <ol
            className={cx(
              "gap-x-[3em]",
              compact
                ? "flex flex-col gap-2"
                : tv.big
                  ? "columns-2 text-[1.3em]"
                  : "columns-3 text-[1.1em]",
            )}
          >
            {shown.map((item, i) => (
              <li
                key={item.id}
                className="flex break-inside-avoid items-baseline gap-[0.6em] py-[0.25em]"
              >
                <span className="w-[1.6em] shrink-0 text-right font-bold text-muted tabular-nums">
                  {i + 1}
                </span>
                {compact ? (
                  <span className="min-w-0 break-words">
                    <span className="font-bold">{singerShown(item)}</span>{" "}
                    <span className="text-muted">sang</span>{" "}
                    <span lang={thai(item)}>{item.song.song}</span>
                    {item.song.artist && <span className="text-muted">, {item.song.artist}</span>}
                    <SongReactions item={item} n={3} compact />
                    {formatFinishedAt(item) && (
                      <span className="block text-sm text-muted" data-testid="recap-time">
                        at <time dateTime={item.finishedAt!}>{formatFinishedAt(item)}</time>
                      </span>
                    )}
                  </span>
                ) : (
                  // One line per song on the TV: each part truncates in its own box.
                  <span className="flex min-w-0 flex-1 items-baseline">
                    {/* Each {" "} draws nothing in a flex row but keeps the words apart for screen readers. */}
                    <span className="max-w-[40%] shrink-0 truncate font-bold">
                      {singerShown(item)}
                    </span>{" "}
                    <span className="ml-[0.3em] shrink-0 text-muted">sang</span>{" "}
                    <span className="ml-[0.3em] min-w-[2em] truncate" lang={thai(item)}>
                      {item.song.song}
                    </span>
                    {item.song.artist && (
                      // The artist gives way first, then the title.
                      <span className="min-w-0 shrink-[50] truncate text-muted">
                        , {item.song.artist}
                      </span>
                    )}
                  </span>
                )}
                {!compact && <SongReactions item={item} n={1} />}
                {hasScore(item) && (
                  <span
                    className={cx(
                      "shrink-0 pl-[0.4em] font-bold whitespace-nowrap text-spotlight tabular-nums",
                      (compact || !topReactions(item, 1)?.length) && "ml-auto",
                    )}
                    aria-label={`${scoreText(item.crowdScore)} stars from ${votesText(item.ratingCount)}`}
                  >
                    {scoreText(item.crowdScore)} ★
                  </span>
                )}
              </li>
            ))}
          </ol>
          {shown.length < sung.length && (
            <p className="mt-[0.4em] text-[1.1em] text-muted">
              and {sung.length - shown.length} more
            </p>
          )}
        </section>
      )}
    </div>
  );
}

function AwardCard({
  award,
  compact,
  mine,
  labelId,
}: {
  award: Award;
  compact?: boolean;
  mine: boolean;
  labelId: string;
}) {
  return (
    <li
      data-testid="award"
      data-award={award.id}
      data-mine={mine || undefined}
      aria-labelledby={labelId}
      className={cx(
        "flex min-w-0 rounded-[0.8em] bg-surface/90",
        mine ? "border-spotlight" : "border-line",
        compact
          ? "items-start gap-3 border-2 px-4 py-3"
          : "max-w-[18em] flex-1 flex-col gap-[0.3em] border-[0.1em] px-[1em] py-[0.8em]",
      )}
    >
      <span
        aria-hidden="true"
        className={compact ? "text-3xl leading-none" : "text-[2em] leading-none"}
      >
        {ICONS[award.id]}
      </span>
      <div className="min-w-0">
        <h3
          id={labelId}
          className={cx(
            "flex flex-wrap items-center gap-2 font-bold text-muted",
            compact ? "text-sm" : "text-[1.1em]",
          )}
        >
          {award.title}
          {mine && <MineBadge />}
        </h3>
        <p
          className={cx(
            "font-bold break-words",
            compact ? "text-xl" : "line-clamp-2 text-[1.5em] leading-tight",
          )}
          data-testid="award-winners"
        >
          {joinNames(award.winners, award.moreWinners)}
        </p>
        <p
          className={cx(
            "text-muted break-words",
            compact ? "text-base" : "line-clamp-2 text-[1.1em]",
          )}
        >
          {award.detail}
        </p>
      </div>
    </li>
  );
}

/**
 * A sung song's most-sent reactions with their counts, from the server's
 * tally (kept once a song finishes). Nothing for a song without one.
 */
function SongReactions({ item, n, compact }: { item: QueueItem; n: number; compact?: boolean }) {
  const top = topReactions(item, n);
  if (!top || top.length === 0) return null;
  const label = top.map((r) => `${r.count} ${REACTION_LABELS[r.emoji]}`).join(", ");
  return (
    <span
      className={cx(
        "inline-flex shrink-0 items-baseline gap-[0.6em] whitespace-nowrap tabular-nums",
        compact ? "ml-2 text-sm" : "ml-auto pl-[0.6em]",
      )}
      data-testid="recap-reactions"
    >
      <span className="sr-only">Reactions: {label}</span>
      {top.map((r) => (
        <span key={r.emoji} aria-hidden="true">
          <span className="emoji">{r.emoji}</span> <span className="font-bold">{r.count}</span>
        </span>
      ))}
    </span>
  );
}

function MineBadge() {
  return (
    <span
      className="rounded-full bg-spotlight px-2 py-0.5 text-sm font-bold text-on-spotlight"
      data-testid="award-mine"
    >
      That&rsquo;s you!
    </span>
  );
}
