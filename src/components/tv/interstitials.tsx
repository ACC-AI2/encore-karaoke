"use client";

import { useEffect, useState, type ComponentType } from "react";
import type { Participant, QueueItem } from "@/lib/room/types";
import type { InterstitialVariant, Theme } from "@/themes";
import { Avatar } from "../avatar";
import {
  hasScore,
  possessive,
  REACTION_LABELS,
  scoreText,
  votesText,
  type ReactionCount,
} from "../reactions/model";
import { isClosingCarol, isEveryone, singerShown } from "@/themes/specials";
import { nameScale } from "./tv-parts";

export interface InterstitialProps {
  item: QueueItem;
  singer: Participant | undefined;
  theme: Theme;
  durationMs: number;
}

/** The song that just ended, for the room's verdict under the next singer's card. */
export interface PreviousSong {
  item: QueueItem;
  singer: Participant | undefined;
  /** Its most-sent reactions, counted on this TV while it played. */
  reactions: ReactionCount[];
}

function SongLine({ item }: { item: QueueItem }) {
  return (
    <p className="text-[2em] text-muted">
      singing <span className="font-bold text-ink">{item.song.song}</span>
      {item.song.artist && (
        <>
          {" "}
          by <span className="text-ink">{item.song.artist}</span>
        </>
      )}
    </p>
  );
}

function Countdown({ durationMs }: { durationMs: number }) {
  const [left, setLeft] = useState(Math.ceil(durationMs / 1000));
  useEffect(() => {
    const start = Date.now();
    const t = setInterval(() => {
      setLeft(Math.max(0, Math.ceil((durationMs - (Date.now() - start)) / 1000)));
    }, 250);
    return () => clearInterval(t);
  }, [durationMs]);
  return <>{left}</>;
}

function ProgressBar({ durationMs }: { durationMs: number }) {
  return (
    <div className="absolute inset-x-0 bottom-0 h-[0.4em] bg-surface" aria-hidden="true">
      <div
        className="h-full origin-left bg-spotlight"
        style={{ animation: `interstitial-bar ${durationMs}ms linear both` }}
      />
    </div>
  );
}

/** A carol for the whole room (Christmas carol round): no one singer, everyone. */
function EveryoneCard({ item, durationMs }: InterstitialProps) {
  return (
    <div
      className="relative grid h-full place-items-center px-[4em] text-center"
      data-testid="tv-everyone"
    >
      <div className="rise-in flex flex-col items-center gap-[0.8em]">
        <p className="text-[1.8em] font-bold text-muted">
          {isClosingCarol(item) ? "The last song of the night" : "Carol round"}
        </p>
        <h1 className="display text-[8em] leading-none text-spotlight">Everyone sings</h1>
        <SongLine item={item} />
        <p className="text-[1.3em] font-bold text-spotlight">
          Starting in <Countdown durationMs={durationMs} />
        </p>
      </div>
    </div>
  );
}

/** Classic: the name lights up like a marquee. */
function Spotlight({ item, singer }: InterstitialProps) {
  return (
    <div className="relative grid h-full place-items-center px-[4em] text-center">
      <div className="flex flex-col items-center gap-[1em]">
        <p className="text-[1.6em] font-bold text-muted">Next up</p>
        <Avatar avatar={singer?.avatar ?? "mic"} colour={singer?.colour ?? "#fff"} size="xl" />
        <h1
          className="display display-case name-light-up max-w-[18ch] text-spotlight"
          style={{ fontSize: `${9 * nameScale(singerShown(item))}em` }}
        >
          {singerShown(item)}
        </h1>
        <SongLine item={item} />
      </div>
    </div>
  );
}

/** Christmas: a greeting card. */
function GreetingCard({ item, singer, durationMs }: InterstitialProps) {
  return (
    <div className="relative grid h-full place-items-center px-[4em] text-center">
      <div className="rise-in relative flex w-[min(64em,90%)] flex-col items-center gap-[0.8em] rounded-[1.2em] border-[0.2em] border-spotlight bg-surface px-[3em] py-[2.6em] outline-[0.12em] outline-offset-[0.5em] outline-spotlight/60 [outline-style:solid]">
        <Avatar
          avatar={singer?.avatar ?? "mic"}
          colour={singer?.colour ?? "#fff"}
          size="xl"
          className="-mt-[1.55em]"
        />
        <p className="text-[1.6em] text-muted">Next to the microphone</p>
        <h1
          className="display max-w-[16ch] text-ink"
          style={{ fontSize: `${7.5 * nameScale(singerShown(item))}em` }}
        >
          {singerShown(item)}
        </h1>
        <SongLine item={item} />
        <p className="text-[1.3em] font-bold text-spotlight">
          Starting in <Countdown durationMs={durationMs} />
        </p>
      </div>
    </div>
  );
}

/** New Year: a countdown to the next song. */
function CountdownCard({ item, singer, durationMs }: InterstitialProps) {
  return (
    <div className="relative grid h-full grid-cols-[1fr_auto] items-center gap-[4em] px-[6em]">
      <div className="flex flex-col gap-[0.8em]">
        <div className="flex items-center gap-[0.8em]">
          <Avatar
            avatar={singer?.avatar ?? "mic"}
            colour={singer?.colour ?? "#fff"}
            size="lg"
            className="size-[3.2em]! text-[2em]!"
          />
          <p className="text-[1.6em] font-bold text-muted">Next up</p>
        </div>
        <h1
          className="display name-light-up max-w-[14ch] text-ink"
          style={{ fontSize: `${9 * nameScale(singerShown(item))}em` }}
        >
          {singerShown(item)}
        </h1>
        <div className="mt-[1em] h-[0.12em] w-[16em] bg-accent" aria-hidden="true" />
        <SongLine item={item} />
      </div>
      <p
        className="display grid size-[1.9em] place-items-center rounded-full border-[0.035em] border-accent text-[11em] leading-none text-spotlight tabular-nums"
        aria-label="Seconds until the song starts"
      >
        <Countdown durationMs={durationMs} />
      </p>
    </div>
  );
}

export const INTERSTITIALS: Record<InterstitialVariant, ComponentType<InterstitialProps>> = {
  spotlight: Spotlight,
  "greeting-card": GreetingCard,
  countdown: CountdownCard,
};

export function Interstitial({
  previous,
  ...props
}: InterstitialProps & { previous?: PreviousSong | null }) {
  // A carol for the whole room gets its own card in every theme.
  const Variant = isEveryone(props.item) ? EveryoneCard : INTERSTITIALS[props.theme.interstitial];
  const verdict =
    previous && (hasScore(previous.item) || previous.reactions.length > 0) ? previous : null;
  return (
    <section
      aria-live="polite"
      data-testid="tv-interstitial"
      className="relative flex h-full flex-col"
    >
      <div className="min-h-0 flex-1">
        <Variant {...props} />
      </div>
      {verdict && <Verdict previous={verdict} />}
      <ProgressBar durationMs={props.durationMs} />
    </section>
  );
}

/**
 * How the room took the last song: its crowd score, big, and its top
 * reactions. The score keeps updating here while late votes come in.
 */
function Verdict({ previous }: { previous: PreviousSong }) {
  const { item, singer, reactions } = previous;
  const scored = hasScore(item);
  return (
    <aside
      className="rise-in mx-auto mb-[1.8em] flex max-w-[calc(100%-6em)] shrink-0 items-center gap-x-[1.6em] rounded-[1em] border-[0.08em] border-line/70 bg-surface/90 px-[1.6em] py-[0.7em]"
      aria-label="How the room liked the last song"
      data-testid="tv-verdict"
    >
      <p className="flex min-w-0 items-center gap-[0.6em] text-[1.35em]">
        <span
          aria-hidden="true"
          className="size-[0.7em] shrink-0 rounded-full"
          style={{ background: singer?.colour ?? "var(--color-muted)" }}
        />
        <span className="min-w-0 truncate">
          <span className="text-muted">Last up: </span>
          <span className="font-bold">
            {possessive(singerShown(item))} {item.song.song}
          </span>
        </span>
      </p>
      {scored && (
        <p
          className="flex shrink-0 items-baseline gap-[0.5em] whitespace-nowrap"
          data-testid="tv-verdict-score"
        >
          <span className="display text-[2.6em] leading-none text-spotlight tabular-nums">
            {scoreText(item.crowdScore!)} ★
          </span>
          <span className="text-[1.2em] text-muted">{votesText(item.ratingCount)}</span>
        </p>
      )}
      {reactions.length > 0 && (
        <ul className="flex shrink-0 items-center gap-[0.9em]" data-testid="tv-verdict-reactions">
          {reactions.map((r) => (
            <li key={r.emoji} className="flex items-center gap-[0.25em] whitespace-nowrap">
              <span
                className="emoji text-[1.9em] leading-none"
                role="img"
                aria-label={REACTION_LABELS[r.emoji]}
              >
                {r.emoji}
              </span>
              <span className="text-[1.3em] font-bold tabular-nums">{r.count}</span>
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}
