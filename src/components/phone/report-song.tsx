"use client";

import { useEffect, useId, useRef, useState } from "react";
import { errorMessage } from "@/lib/room/errors";
import { isLibrarySong } from "@/lib/room/ids";
import { currentItem } from "@/lib/room/queue";
import {
  REPORT_REASONS,
  type QueueItem,
  type ReportReason,
  type RoomActions,
  type RoomSnapshot,
  type Song,
} from "@/lib/room/types";
import { langOf } from "../song";
import { Button, cx } from "../ui";
import { ReplacementOffer } from "./replacement-offer";
import { markReported, useReported } from "./reported";
import type { ShowFlash } from "./use-flash";

export const REASON_LABELS: Record<ReportReason, string> = {
  wrong_song: "It’s the wrong song",
  advert: "It’s an advert",
  wont_play: "It didn’t play",
  bad_quality: "Bad sound or lyrics",
  not_karaoke: "Not karaoke (has the singer’s voice)",
  other: "Something else",
};

/** The reasons that make sense for a song: the household's own files carry no adverts. */
export function reportReasonsFor(song: Pick<Song, "videoId" | "source">): ReportReason[] {
  return isLibrarySong(song) ? REPORT_REASONS.filter((r) => r !== "advert") : [...REPORT_REASONS];
}

const NOTE_MAX = 200;

/**
 * The server refuses a note over 200 characters or with control characters
 * (other than tab and line breaks), so the field never holds one.
 */
export function cleanNote(text: string): string {
  return [...text.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")].slice(0, NOTE_MAX).join("");
}
/** The counter shows from here on. */
const NOTE_COUNT_FROM = 150;

type Step = "form" | "sent" | "skipped";

/**
 * "Report a problem": a quiet text button that opens a small dialog with a
 * reason and an optional note for the library keeper. After sending, a host
 * reporting the song on the TV right now is offered a skip, and after the
 * skip, another version of the song. The button says "Reported" for the rest
 * of the session; reporting again replaces the earlier report.
 */
export function ReportSong({
  song: liveSong,
  item: liveItem,
  snapshot,
  actions,
  show,
  isHost,
  className,
}: {
  song: Song;
  /** The queue item, when the report is about one (for the host's skip offer). */
  item?: QueueItem;
  snapshot: RoomSnapshot;
  actions: Pick<RoomActions, "reportSong" | "skipSong" | "addToQueue" | "moveInQueue">;
  show: ShowFlash;
  isHost: boolean;
  className?: string;
}) {
  const ids = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const reported = useReported();
  // The dialog keeps the song it opened for, even when the card moves on to the next one.
  const [target, setTarget] = useState<{ song: Song; item?: QueueItem } | null>(null);
  const song = target?.song ?? liveSong;
  const item = target?.item ?? liveItem;
  const previous = reported[liveSong.videoId];
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<Step>("form");
  const [reason, setReason] = useState<ReportReason | "">("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The item skipped from this dialog, for the replacement offer.
  const [skipped, setSkipped] = useState<QueueItem | null>(null);

  const playing = currentItem(snapshot);
  const offerSkip = isHost && item && playing?.id === item.id;

  function openDialog() {
    setTarget({ song: liveSong, item: liveItem });
    setStep("form");
    setReason(previous ?? "");
    setNote("");
    setError(null);
    setOpen(true);
  }

  // Open once the content is mounted, so the dialog focuses its first field.
  useEffect(() => {
    const d = dialog.current;
    if (open && d && !d.open) d.showModal();
  }, [open]);

  function close() {
    dialog.current?.close();
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    if (!reason) {
      setError("Pick what’s wrong first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const text = note.trim();
      await actions.reportSong(song.videoId, reason, text ? text : undefined);
      markReported(song.videoId, reason);
      setStep("sent");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  async function skip() {
    if (!item) return;
    setBusy(true);
    try {
      await actions.skipSong(item.id);
      setSkipped(item);
      setStep("skipped");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const left = NOTE_MAX - note.length;
  return (
    <>
      <button
        type="button"
        onClick={openDialog}
        className={cx(
          "min-h-11 rounded-lg px-1 text-sm font-bold text-muted underline decoration-line underline-offset-4 hover:text-ink",
          className,
        )}
        aria-label={
          previous
            ? `Reported: ${liveSong.song}. Change the report`
            : `Report a problem with ${liveSong.song}`
        }
        data-testid="report-open"
        data-reported={previous ? "true" : undefined}
        aria-haspopup="dialog"
      >
        {previous ? "Reported" : "Report a problem"}
      </button>
      <dialog
        ref={dialog}
        onClose={() => {
          setOpen(false);
          setTarget(null);
        }}
        aria-labelledby={`${ids}-title`}
        className="report-sheet"
        data-testid="report-dialog"
      >
        {open && (
          <div className="flex flex-col gap-4">
            <header>
              <h2 id={`${ids}-title`} className="text-xl font-bold">
                {step === "form" ? "Report a problem" : "Thanks for telling us"}
              </h2>
              <p className="mt-1 text-muted">
                <span className="font-bold text-ink" lang={langOf(song)}>
                  {song.song}
                </span>
                {song.artist && <>, {song.artist}</>}
                {song.channelTitle && <> · {song.channelTitle}</>}
              </p>
            </header>

            {step === "form" && (
              <form onSubmit={send} className="flex flex-col gap-4" noValidate>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${ids}-reason`} className="font-bold">
                    What&rsquo;s wrong?
                  </label>
                  <select
                    id={`${ids}-reason`}
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value as ReportReason);
                      setError(null);
                    }}
                    className="min-h-12 rounded-xl border-2 border-line bg-bg px-3 text-base text-ink"
                    aria-invalid={error && !reason ? true : undefined}
                    aria-describedby={error ? `${ids}-error` : undefined}
                    data-testid="report-reason"
                  >
                    <option value="" disabled>
                      Pick one
                    </option>
                    {reportReasonsFor(song).map((r) => (
                      <option key={r} value={r}>
                        {REASON_LABELS[r]}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex flex-col gap-1.5">
                  <label htmlFor={`${ids}-note`} className="font-bold">
                    Anything to add? <span className="font-normal text-muted">(optional)</span>
                  </label>
                  <textarea
                    id={`${ids}-note`}
                    value={note}
                    maxLength={NOTE_MAX}
                    rows={2}
                    onChange={(e) => setNote(cleanNote(e.target.value))}
                    className="rounded-xl border-2 border-line bg-bg px-3 py-2 text-base text-ink"
                    aria-describedby={`${ids}-count`}
                    data-testid="report-note"
                  />
                  <p
                    id={`${ids}-count`}
                    className={cx("text-sm", left <= 10 ? "font-bold text-ink" : "text-muted")}
                    aria-live="polite"
                    data-testid="report-count"
                  >
                    {note.length >= NOTE_COUNT_FROM
                      ? `${left} ${left === 1 ? "character" : "characters"} left`
                      : ""}
                  </p>
                </div>
                {error && (
                  <p id={`${ids}-error`} role="alert" className="font-bold text-danger">
                    {error}
                  </p>
                )}
                <div className="flex flex-wrap gap-2">
                  <Button type="submit" busy={busy} disabled={busy} data-testid="report-send">
                    Send report
                  </Button>
                  <Button variant="secondary" onClick={close}>
                    Cancel
                  </Button>
                </div>
              </form>
            )}

            {step === "sent" && (
              <>
                <p role="status" data-testid="report-thanks">
                  Thanks. The host&rsquo;s library keeper will take a look.
                </p>
                {offerSkip && playing?.id === item?.id ? (
                  <div
                    className="flex flex-col gap-2 rounded-xl bg-raised p-3"
                    data-testid="report-skip-offer"
                  >
                    <p className="font-bold">Skip this song too?</p>
                    {error && (
                      <p role="alert" className="font-bold text-danger">
                        {error}
                      </p>
                    )}
                    <div className="flex flex-wrap gap-2">
                      <Button busy={busy} disabled={busy} onClick={skip} data-testid="report-skip">
                        Skip it
                      </Button>
                      <Button variant="secondary" onClick={close}>
                        Keep playing
                      </Button>
                    </div>
                  </div>
                ) : (
                  <div>
                    <Button variant="secondary" onClick={close}>
                      Done
                    </Button>
                  </div>
                )}
              </>
            )}

            {step === "skipped" && skipped && (
              <>
                <p role="status" className="font-bold">
                  Skipped.
                </p>
                <ReplacementOffer
                  item={skipped}
                  snapshot={snapshot}
                  actions={actions}
                  show={show}
                  isHost={isHost}
                  onClose={close}
                />
              </>
            )}
          </div>
        )}
      </dialog>
    </>
  );
}
