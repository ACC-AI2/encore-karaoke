"use client";

import { useEffect, useRef, useState } from "react";
import { getRoomClient } from "@/lib/room";
import { errorMessage, toRoomError } from "@/lib/room/errors";
import { isLibrarySong } from "@/lib/room/ids";
import { isMySong, upcoming } from "@/lib/room/queue";
import type { QueueItem, RoomActions, RoomSnapshot, Song } from "@/lib/room/types";
import { sameSingerOptions } from "../host/singer-picker";
import { langOf, Thumb, VersionMeta } from "../song";
import { Button, cx } from "../ui";
import { reportedVideos } from "./reported";
import { pickReplacements, replacementQuery } from "./replacements";
import type { ShowFlash } from "./use-flash";
import { singerShown } from "@/themes/specials";

/** Who may swap in another version: the host for any song, a guest for their own. */
export function canReplace(snapshot: RoomSnapshot, item: QueueItem, isHost: boolean): boolean {
  return isHost || isMySong(item, snapshot.me.id);
}

type State =
  | { kind: "looking" }
  | { kind: "found"; songs: Song[] }
  | { kind: "none" }
  | { kind: "error"; message: string }
  | { kind: "adding"; song: Song }
  | { kind: "done"; text: string }
  | { kind: "closed" };

/**
 * "Try another version?" after a song was skipped or couldn't play: up to
 * three other versions of the same song from the catalogue, one tap each.
 * Nothing is queued without a tap. The host's pick goes to the front of the
 * queue for the same singer; a guest's goes back in the queue.
 */
export function ReplacementOffer({
  item,
  snapshot,
  actions,
  show,
  isHost,
  onClose,
  closeable = true,
  onlyYouTube = false,
  className,
}: {
  item: QueueItem;
  snapshot: RoomSnapshot;
  actions: Pick<RoomActions, "addToQueue" | "moveInQueue">;
  show: ShowFlash;
  isHost: boolean;
  /** "No thanks", or done. */
  onClose?: () => void;
  /** False when the surrounding card has its own dismiss. */
  closeable?: boolean;
  /** Offer YouTube versions only (a household file that couldn't play on this TV). */
  onlyYouTube?: boolean;
  className?: string;
}) {
  const [state, setState] = useState<State>({ kind: "looking" });
  // Snapshots replace every object on each change; search once, for the song as it was.
  const [original] = useState(item.song);
  // The host's pick waits for its queue row to show up, then moves to the front.
  const [toFront, setToFront] = useState<{
    /** The new row, when the add made one (not when it was already waiting). */
    itemId: string | null;
    videoId: string;
    singer: string;
    text: string;
  } | null>(null);
  const moved = useRef(false);
  const failedHere = snapshot.history
    .filter((i) => i.status === "failed")
    .map((i) => i.song.videoId)
    .join(",");

  useEffect(() => {
    let cancelled = false;
    const exclude = new Set([...Object.keys(reportedVideos()), ...failedHere.split(",")]);
    getRoomClient()
      .searchCatalogue(replacementQuery(original), { limit: 30 })
      .then((results) => {
        if (cancelled) return;
        const candidates = onlyYouTube ? results.filter((s) => !isLibrarySong(s)) : results;
        const songs = pickReplacements(original, candidates, exclude);
        setState(songs.length ? { kind: "found", songs } : { kind: "none" });
      })
      .catch((e) => !cancelled && setState({ kind: "error", message: errorMessage(e) }));
    return () => {
      cancelled = true;
    };
  }, [original, failedHere, onlyYouTube]);

  useEffect(() => {
    if (!toFront || moved.current) return;
    const wanted = toFront.singer.trim().toLowerCase();
    const mine = snapshot.queue.filter(
      (q) =>
        q.status === "queued" &&
        (toFront.itemId
          ? q.id === toFront.itemId
          : q.song.videoId === toFront.videoId && q.singerName.trim().toLowerCase() === wanted),
    );
    const row = mine[mine.length - 1];
    if (!row) return; // not in this snapshot yet
    moved.current = true;
    const first = upcoming(snapshot).find((q) => q.id !== row.id);
    const isFirst = upcoming(snapshot)[0]?.id === row.id;
    const move = isFirst || !first ? Promise.resolve() : actions.moveInQueue(row.id, first.id);
    move.then(
      () => {
        setState({ kind: "done", text: toFront.text });
        show(toFront.text);
      },
      (e) => {
        const text = `${row.song.song} is in the queue for ${singerShown(row)}, but not at the front.`;
        setState({ kind: "done", text });
        show(errorMessage(e), "error");
      },
    );
  }, [toFront, snapshot, actions, show]);

  // If the new row never shows up (a dropped connection), don't spin for ever.
  useEffect(() => {
    if (!toFront) return;
    const t = setTimeout(() => {
      if (moved.current) return;
      moved.current = true;
      setState({ kind: "done", text: `${toFront.singer}’s new version is in the queue.` });
    }, 8000);
    return () => clearTimeout(t);
  }, [toFront]);

  async function pick(song: Song) {
    setState({ kind: "adding", song });
    // The host's pick goes to the same singer (the same participant, when they're here).
    const options = isHost ? sameSingerOptions(snapshot, item) : undefined;
    const forSomeoneElse = options !== undefined;
    let itemId: string | null = null;
    try {
      try {
        ({ itemId } = await actions.addToQueue(song.videoId, options));
      } catch (e) {
        // Already waiting for this singer: that's the outcome we wanted.
        if (toRoomError(e).code !== "already_queued") throw e;
      }
      if (isHost) {
        // Done once it's at the front (see the effect above).
        setToFront({
          itemId,
          videoId: song.videoId,
          singer: item.singerName,
          text: `${song.song} is next for ${forSomeoneElse ? singerShown(item) : "you"}.`,
        });
        return;
      }
      const text = `${song.song} is back in the queue for you.`;
      setState({ kind: "done", text });
      show(text);
    } catch (e) {
      setState({ kind: "found", songs: state.kind === "found" ? state.songs : [song] });
      show(errorMessage(e), "error");
    }
  }

  if (state.kind === "closed") return null;
  const close = () => {
    setState({ kind: "closed" });
    onClose?.();
  };

  return (
    <section
      className={cx("flex flex-col gap-2", className)}
      aria-label={`Other versions of ${item.song.song}`}
      data-testid="replacement-offer"
      data-state={state.kind}
    >
      {state.kind === "looking" && (
        <p className="text-muted" role="status">
          Looking for another version of {item.song.song}...
        </p>
      )}
      {state.kind === "none" && (
        <p role="status" data-testid="replacement-none">
          {onlyYouTube
            ? "There's no YouTube version of it in the library."
            : "No other version in the library."}
        </p>
      )}
      {state.kind === "error" && <p role="alert">{state.message}</p>}
      {state.kind === "done" && (
        <p role="status" className="font-bold" data-testid="replacement-done">
          {state.text}
        </p>
      )}
      {(state.kind === "found" || state.kind === "adding") && (
        <>
          <h3 className="font-bold">
            {onlyYouTube ? "Try the YouTube version instead?" : "Try another version?"}
          </h3>
          <ul className="divide-y divide-line/60">
            {(state.kind === "found" ? state.songs : [state.song]).map((song) => (
              <li
                key={song.videoId}
                className="flex items-center gap-3 py-2"
                data-testid="replacement"
              >
                <Thumb song={song} size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate font-bold" lang={langOf(song)}>
                    {song.song}
                  </p>
                  <VersionMeta song={song} />
                </div>
                <Button
                  className="shrink-0"
                  busy={state.kind === "adding"}
                  disabled={state.kind === "adding"}
                  onClick={() => pick(song)}
                  aria-label={`${isHost ? "Play" : "Queue"} the ${song.channelTitle ?? "other"} version of ${song.song} for ${singerShown(item)}`}
                >
                  {isHost ? "Play next" : "Queue it"}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
      {closeable && state.kind !== "looking" && state.kind !== "adding" && (
        <div>
          <Button variant="secondary" onClick={close} data-testid="replacement-close">
            {state.kind === "found" ? "No thanks" : "OK"}
          </Button>
        </div>
      )}
    </section>
  );
}
