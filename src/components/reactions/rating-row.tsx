"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import type { QueueItem, RoomActions, RoomSnapshot } from "@/lib/room/types";
import type { ShowFlash } from "../phone/use-flash";
import { cx } from "../ui";
import { possessive, ratingPrompt, scoreText, votesText } from "./model";
import { singerShown } from "@/themes/specials";

const DISMISSED_KEY = "encore:rating-dismissed";
/** After a tap, the row stays on that song this long before moving on to the next one. */
const HOLD_MS = 2500;

type Score = 1 | 2 | 3 | 4 | 5;

/* "Not now", remembered for this tab and shared by every rating row on the page. */
const dismissListeners = new Set<() => void>();
let dismissedCache: string[] | null = null;
const NONE: string[] = [];

function loadDismissed(): string[] {
  if (dismissedCache) return dismissedCache;
  try {
    dismissedCache = JSON.parse(sessionStorage.getItem(DISMISSED_KEY) ?? "[]") as string[];
  } catch {
    dismissedCache = [];
  }
  return dismissedCache;
}

function dismissRating(id: string) {
  dismissedCache = [...loadDismissed(), id].slice(-100);
  try {
    sessionStorage.setItem(DISMISSED_KEY, JSON.stringify(dismissedCache));
  } catch {
    /* memory is enough */
  }
  for (const l of dismissListeners) l();
}

/** Item ids this tab has said "Not now" to. */
export function useRatingDismissed(): string[] {
  return useSyncExternalStore(
    (onChange) => {
      dismissListeners.add(onChange);
      return () => dismissListeners.delete(onChange);
    },
    loadDismissed,
    () => NONE,
  );
}

/**
 * The crowd score, from a phone: one compact row with five stars for the
 * song on now (or the one that just ended, while its vote is still open).
 * Only where the server says the song is open to this phone (never its own
 * song, as adder or singer); the adder and the singer see the room's verdict
 * instead. One tap rates, another tap changes it, "Not now" hides it for that
 * song.
 */
export function RatingRow({
  snapshot,
  actions,
  show,
  variant = "card",
}: {
  snapshot: RoomSnapshot;
  actions: Pick<RoomActions, "rateSong">;
  show: ShowFlash;
  /** card: phone, in the page. band: a wide screen's live strip. */
  variant?: "card" | "band";
}) {
  const dismissed = useRatingDismissed();
  // Taps not yet reflected in a snapshot, so the stars answer at once.
  const [pending, setPending] = useState<Record<string, Score>>({});
  // Per song, the last score not refused: what the stars fall back to after a too_fast.
  const standing = useRef<Record<string, Score | undefined>>({});
  const [held, setHeld] = useState<string | null>(null);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => clearTimeout(holdTimer.current ?? undefined), []);

  const prompt = ratingPrompt(snapshot, dismissed);
  // Keep the row on a song just rated for a moment, so the stars visibly stick.
  const heldItem =
    held && !dismissed.includes(held)
      ? [...snapshot.queue, ...snapshot.history.slice(0, 2)].find(
          (i) => i.id === held && (i.status === "playing" || i.status === "done"),
        )
      : undefined;
  const rate = heldItem
    ? {
        item: heldItem,
        when: heldItem.status === "playing" ? ("now" as const) : ("just-ended" as const),
      }
    : prompt?.rate;
  const result = prompt?.result ?? null;
  if (!rate && !result) return null;

  function dismiss(id: string) {
    if (held === id) setHeld(null);
    dismissRating(id);
  }

  async function rateItem(item: QueueItem, score: Score) {
    const before = standing.current[item.id] ?? (item.myRating as Score | null) ?? undefined;
    standing.current[item.id] = score;
    setPending((p) => ({ ...p, [item.id]: score }));
    setHeld(item.id);
    clearTimeout(holdTimer.current ?? undefined);
    holdTimer.current = setTimeout(() => setHeld(null), HOLD_MS);
    try {
      await actions.rateSong(item.id, score);
    } catch (error) {
      // Back to the last score that stood (unless a later tap has replaced it).
      if (standing.current[item.id] === score) standing.current[item.id] = before;
      const back = standing.current[item.id];
      setPending((p) => {
        const rest = { ...p };
        if (back) rest[item.id] = back;
        else delete rest[item.id];
        return rest;
      });
      const code = toRoomError(error).code;
      // Changing your mind faster than the limit isn't worth a word.
      if (code === "too_fast") return;
      show(errorMessage(error), "error");
      if (code === "rating_closed") dismiss(item.id);
    }
  }

  const band = variant === "band";
  return (
    <section
      aria-label="Crowd score"
      data-testid="rating-row"
      className={cx(
        "flex flex-col gap-2",
        band ? "min-w-0" : "mx-4 mt-3 rounded-2xl border border-line/70 bg-surface/90 px-4 py-3",
      )}
    >
      {result && (
        <div className="flex items-start gap-3" data-testid="my-score">
          <p role="status" className="min-w-0 flex-1">
            <span className="font-bold">
              The room gave {singerIsMe(snapshot, result) ? "you" : singerShown(result)}{" "}
              <span className="text-spotlight tabular-nums">{scoreText(result.crowdScore)} ★</span>
            </span>{" "}
            <span className="text-muted">
              from {votesText(result.ratingCount)} for {result.song.song}
            </span>
          </p>
          {!rate && (
            <HideButton
              onClick={() => dismiss(result.id)}
              label={`Hide the score for ${result.song.song}`}
            />
          )}
        </div>
      )}
      {rate && result && !band && <hr className="border-line/60" />}
      {rate && (
        <Stars
          item={rate.item}
          when={rate.when}
          value={pending[rate.item.id] ?? (rate.item.myRating as Score | null)}
          onRate={(s) => rateItem(rate.item, s)}
          onHide={() => dismiss(rate.item.id)}
          band={band}
        />
      )}
    </section>
  );
}

function singerIsMe(snapshot: RoomSnapshot, item: QueueItem) {
  if (item.singerParticipantId) return item.singerParticipantId === snapshot.me.id;
  return item.singerName.trim().toLowerCase() === snapshot.me.displayName.trim().toLowerCase();
}

function Stars({
  item,
  when,
  value,
  onRate,
  onHide,
  band,
}: {
  item: QueueItem;
  when: "now" | "just-ended";
  value: Score | null;
  onRate: (score: Score) => void;
  onHide: () => void;
  band: boolean;
}) {
  const name = `rate-${item.id}`;
  return (
    <div className="relative min-w-0">
      <fieldset
        className={cx("flex min-w-0 gap-x-3 gap-y-1", band ? "flex-row items-center" : "flex-col")}
        data-testid="rate-song"
        data-item-id={item.id}
      >
        <legend
          className={cx(
            "float-left min-w-0 leading-snug",
            band ? "max-w-[22rem] truncate" : "pr-20",
          )}
        >
          {when === "just-ended" && <span className="text-muted">Just sung: </span>}
          <span className="font-bold">
            Rate {possessive(singerShown(item))} {item.song.song}
          </span>
        </legend>
        <div className={cx("flex items-center gap-1", !band && "clear-left")}>
          {([1, 2, 3, 4, 5] as const).map((n) => {
            const on = value !== null && n <= value;
            return (
              <label
                key={n}
                className={cx(
                  "star relative grid size-11 cursor-pointer place-items-center rounded-lg text-[1.9rem] leading-none select-none has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-focus",
                  on ? "text-spotlight" : "text-muted",
                )}
                data-on={on || undefined}
              >
                <input
                  type="radio"
                  name={name}
                  value={n}
                  checked={value === n}
                  onChange={() => onRate(n)}
                  className="sr-only"
                />
                <span aria-hidden="true">{on ? "★" : "☆"}</span>
                <span className="sr-only">
                  {n} {n === 1 ? "star" : "stars"}
                </span>
              </label>
            );
          })}
          <span className="ml-2 min-w-0 text-sm text-muted" aria-live="polite">
            {value ? `You gave it ${value}` : ""}
          </span>
          {band && (
            <span className="ml-auto">
              <HideButton onClick={onHide} label={`Not now: don't rate ${item.song.song}`} />
            </span>
          )}
        </div>
      </fieldset>
      {!band && (
        <span className="absolute top-0 right-0">
          <HideButton onClick={onHide} label={`Not now: don't rate ${item.song.song}`} />
        </span>
      )}
    </div>
  );
}

function HideButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      className="-my-1 min-h-11 shrink-0 rounded-lg px-2 text-sm font-bold text-muted underline decoration-line underline-offset-4 hover:text-ink"
      data-testid="rating-hide"
    >
      Not now
    </button>
  );
}
