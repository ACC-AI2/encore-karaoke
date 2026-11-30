"use client";

import { useEffect, useRef, useState } from "react";
import { errorMessage } from "@/lib/room/errors";
import { upcoming } from "@/lib/room/queue";
import type { RoomActions, RoomSnapshot, Song } from "@/lib/room/types";
import { getTheme, type Theme } from "@/themes";
import { EVERYONE, isClosingCarol } from "@/themes/specials";
import { Button } from "../ui";
import { roomIsLive } from "./song-lists";
import { useThemeSongs, type ThemeSongs } from "./theme-songs";
import { useRun, type ShowFlash } from "../phone/use-flash";

/**
 * The theme's song list (the carols on Christmas). Fetched only while `enabled`
 * (a carol theme, the room not ended): an ended room refuses reads (not_joined).
 */
export function useCarols(theme: Theme, enabled: boolean): ThemeSongs {
  return useThemeSongs(theme, enabled);
}

/**
 * Queue a carol for everyone (special "everyone" or "closing_carol") and put it at the front of the queue,
 * with the existing actions: add, then (once the new item, by the id the add
 * returned, shows up in the queue) move it before the first waiting song.
 */
export function useQueueAtFront(snapshot: RoomSnapshot, actions: RoomActions, show: ShowFlash) {
  const run = useRun(show);
  const [pending, setPending] = useState<string | null>(null);
  const moving = useRef(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!pending || moving.current) return;
    const waiting = upcoming(snapshot);
    const item = waiting.find((i) => i.id === pending);
    if (!item) return; // not in this snapshot yet
    moving.current = true;
    const first = waiting.find((i) => i.id !== item.id);
    const isFirst = waiting[0]?.id === item.id;
    void (async () => {
      if (first && !isFirst) await run(() => actions.moveInQueue(item.id, first.id));
      moving.current = false;
      setPending(null);
      setBusy(false);
    })();
  }, [snapshot, pending, actions, run]);

  // If the new item never shows up (a dropped connection), don't stay busy for ever.
  useEffect(() => {
    if (!pending) return;
    const t = setTimeout(() => {
      if (moving.current) return;
      setPending(null);
      setBusy(false);
    }, 10_000);
    return () => clearTimeout(t);
  }, [pending]);

  /** The server stamps the carol and names its singer ("Everyone", "Everyone, last song"). */
  async function queue(song: Song, special: "everyone" | "closing_carol", success: string) {
    setBusy(true);
    try {
      const { itemId } = await actions.addToQueue(song.videoId, { special });
      show(success);
      setPending(itemId);
    } catch (error) {
      show(errorMessage(error), "error");
      setBusy(false);
    }
  }
  return { queue, busy };
}

function CarolList({
  carols,
  onPick,
  busy,
  label,
}: {
  carols: ThemeSongs;
  onPick: (song: Song) => void;
  busy: boolean;
  label: (song: Song) => string;
}) {
  if (carols.failed)
    return (
      <div
        className="mt-2 flex flex-wrap items-center gap-3"
        role="alert"
        data-testid="carols-failed"
      >
        <p className="text-muted">Couldn&rsquo;t load the carols.</p>
        <Button variant="secondary" onClick={carols.retry}>
          Try again
        </Button>
      </div>
    );
  if (!carols.songs) return <p className="mt-2 text-muted">Finding the carols…</p>;
  if (carols.songs.length === 0)
    return <p className="mt-2 text-muted">No carols in this theme&rsquo;s list.</p>;
  return (
    <ul className="mt-2 flex flex-col gap-2" data-testid="carol-list">
      {carols.songs.map((song) => (
        <li key={song.videoId} className="flex items-center gap-3">
          <span className="min-w-0 flex-1">
            <span className="block truncate font-bold">{song.song}</span>
            {song.artist && (
              <span className="block truncate text-sm text-muted">{song.artist}</span>
            )}
          </span>
          <Button disabled={busy} onClick={() => onPick(song)} aria-label={label(song)}>
            Queue
          </Button>
        </li>
      ))}
    </ul>
  );
}

/**
 * Christmas: "Carol round". A carol from the theme's list, sung by everyone,
 * goes to the front of the queue (it plays next).
 */
export function CarolRound({
  snapshot,
  actions,
  show,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
}) {
  const theme = getTheme(snapshot.room.themeId);
  const carols = useCarols(theme, theme.special === "carol-round" && roomIsLive(snapshot));
  const { queue, busy } = useQueueAtFront(snapshot, actions, show);
  const [open, setOpen] = useState(false);
  if (theme.special !== "carol-round") return null;
  return (
    <section
      aria-labelledby="h-carol"
      className="rounded-2xl border-2 border-line p-4"
      data-testid="carol-round"
    >
      <h2 id="h-carol" className="text-lg font-bold">
        Carol round
      </h2>
      <p className="mt-1 text-muted">
        Everyone sings one together. It plays next, sung by &ldquo;{EVERYONE}&rdquo;.
      </p>
      {open ? (
        <CarolList
          carols={carols}
          busy={busy}
          label={(s) => `Queue ${s.song} for everyone, next`}
          onPick={async (song) => {
            await queue(song, "everyone", `${song.song} plays next. Everyone sings!`);
            setOpen(false);
          }}
        />
      ) : (
        <Button variant="secondary" size="lg" className="mt-3 w-full" onClick={() => setOpen(true)}>
          Start a carol round
        </Button>
      )}
    </section>
  );
}

/**
 * In "End the night" on Christmas: close with a carol. It plays next, and the
 * TV ends the night when it has finished (the host's phone can sleep).
 */
export function CloseWithCarol({
  snapshot,
  actions,
  show,
  onQueued,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
  onQueued: () => void;
}) {
  const theme = getTheme(snapshot.room.themeId);
  const carols = useCarols(theme, theme.special === "carol-round" && roomIsLive(snapshot));
  const { queue, busy } = useQueueAtFront(snapshot, actions, show);
  if (theme.special !== "carol-round") return null;
  return (
    <div className="mt-3 rounded-xl border-2 border-line p-3" data-testid="close-with-carol">
      <p className="font-bold">Or close with a carol</p>
      <p className="text-sm text-muted">
        It plays next, everyone sings, and the night ends by itself once it has been sung. If it
        can&rsquo;t play or is skipped, the night carries on.
      </p>
      <CarolList
        carols={carols}
        busy={busy}
        label={(s) => `Close the night with ${s.song}`}
        onPick={async (song) => {
          await queue(song, "closing_carol", `${song.song} closes the night. It plays next.`);
          onQueued();
        }}
      />
    </div>
  );
}

/** The closing carol waiting or playing, if the host has queued one. */
export function closingCarolQueued(snapshot: RoomSnapshot) {
  return (
    snapshot.queue.find(
      (i) => isClosingCarol(i) && (i.status === "queued" || i.status === "playing"),
    ) ?? null
  );
}
