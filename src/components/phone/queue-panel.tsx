"use client";

import { useEffect, useState } from "react";
import {
  currentItem,
  estimateWaits,
  formatWait,
  isMySong,
  singerFor,
  singsHere,
  upcoming,
} from "@/lib/room/queue";
import type { QueueItem, RoomActions, RoomSnapshot } from "@/lib/room/types";
import { midnightQueueOptions, savedForMidnight, singerLabel } from "@/themes/midnight";
import { clockNow } from "@/themes/clock";
import { Avatar } from "../avatar";
import { useDragReorder } from "../host/use-drag-reorder";
import { langOf, Thumb } from "../song";
import { Button, cx } from "../ui";
import { ReportSong } from "./report-song";
import { useRun, type ShowFlash } from "./use-flash";
import { singerShown } from "@/themes/specials";

/**
 * The live queue. Guests remove their own songs; the host reorders (drag the
 * grip, tap the arrows, or "Play next") and removes any song. Removing asks
 * once. The arrows and "Play next" are the keyboard path for reordering.
 */
export function QueuePanel({
  snapshot,
  actions,
  show,
  isHost,
  onAdd,
  showNowPlaying = true,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
  isHost: boolean;
  onAdd: () => void;
  /** The console shows the playing song in its own strip. */
  showNowPlaying?: boolean;
}) {
  const run = useRun(show);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const playing = currentItem(snapshot);
  const waiting = upcoming(snapshot);
  const { order, dragging, listRef, grip, rowStyle } = useDragReorder({
    ids: waiting.map((q) => q.id),
    disabled: !isHost,
    onMove: (id, before) => run(() => actions.moveInQueue(id, before)),
  });
  const queued = order.map((id) => waiting.find((q) => q.id === id)!);
  // Waits come from the playing song's startedAt, so refresh them as time passes.
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 30_000);
    return () => clearInterval(t);
  }, []);
  const waits = estimateWaits(
    snapshot.queue,
    undefined,
    now,
    midnightQueueOptions(snapshot.room.themeId, clockNow()),
  );
  const saved = savedForMidnight(snapshot);

  async function act(id: string, fn: () => Promise<void>, success?: string) {
    setBusy(id);
    await run(fn, success);
    setBusy(null);
    setConfirming(null);
  }

  function move(item: QueueItem, to: "up" | "down" | "next") {
    const i = queued.findIndex((q) => q.id === item.id);
    const before =
      to === "next" ? queued[0].id : to === "up" ? queued[i - 1].id : (queued[i + 2]?.id ?? null);
    return act(item.id, () => actions.moveInQueue(item.id, before));
  }

  const couldntPlay = snapshot.history.filter((i) => i.status === "failed").slice(0, 5);
  const couldntPlaySection =
    couldntPlay.length > 0 ? (
      <section aria-labelledby="q-failed" data-testid="couldnt-play">
        <h2 id="q-failed" className="text-lg font-bold">
          Couldn&rsquo;t play
        </h2>
        <p className="text-muted">These couldn&rsquo;t play on the TV, so they were skipped.</p>
        <ul className="mt-1 divide-y divide-line/60">
          {couldntPlay.map((item) => (
            <li key={item.id} className="py-2">
              <span className="font-bold">{item.song.song}</span>
              <span className="text-muted"> for {singerShown(item)}</span>
            </li>
          ))}
        </ul>
      </section>
    ) : null;

  if (!playing && queued.length === 0) {
    return (
      <div className="flex flex-col items-start gap-4 py-6" data-testid="queue-panel">
        <h2 className="display display-case text-4xl">The queue is empty</h2>
        <p className="text-lg text-muted">Add a song and you&rsquo;re first up.</p>
        <Button size="lg" onClick={onAdd}>
          Add a song
        </Button>
        {couldntPlaySection}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-6" data-testid="queue-panel">
      {saved && (
        <section
          role="status"
          aria-labelledby="q-saved"
          className="rounded-2xl border-2 border-spotlight bg-surface p-4"
          data-testid="saved-for-midnight"
        >
          <h2 id="q-saved" className="text-xl font-bold">
            Saved for midnight
          </h2>
          <p className="mt-1">
            <span className="font-bold">{saved.song.song}</span> for {singerShown(saved)} plays
            straight after the countdown. Add a song to keep singing until then.
          </p>
        </section>
      )}
      {playing && showNowPlaying && (
        <section aria-labelledby="q-now" className="rounded-2xl bg-surface p-4">
          <h2 id="q-now" className="text-sm font-bold text-muted">
            {snapshot.room.playback === "paused" ? "Paused" : "Singing now"}
          </h2>
          <div className="mt-2 flex items-center gap-3">
            <SingerAvatar snapshot={snapshot} item={playing} />
            <div className="min-w-0">
              <p className="truncate text-xl font-bold">
                {singerLabel(playing)}
                {singsHere(snapshot, playing) && <span className="text-muted"> (you)</span>}
              </p>
              <p className="line-clamp-2">
                {playing.song.song}
                {playing.song.artist && <span className="text-muted">, {playing.song.artist}</span>}
              </p>
            </div>
          </div>
          <div className="-mb-2 flex justify-end">
            <ReportSong
              song={playing.song}
              item={playing}
              snapshot={snapshot}
              actions={actions}
              show={show}
              isHost={isHost}
            />
          </div>
        </section>
      )}

      <section aria-labelledby="q-next">
        <h2 id="q-next" className="text-lg font-bold">
          {queued.length === 0
            ? "Nothing queued after this"
            : `Up next: ${queued.length} ${queued.length === 1 ? "song" : "songs"}`}
        </h2>
        <ol
          ref={listRef}
          className="relative mt-1 divide-y divide-line/60"
          data-testid="queue-list"
        >
          {queued.map((item, i) => {
            // Added from here, or queued for this phone: both may remove it.
            const mine = isMySong(item, snapshot.me.id);
            const canRemove = mine || isHost;
            const wait = waits.find((w) => w.itemId === item.id)!;
            const label = `${item.song.song}, ${singerShown(item)}`;
            return (
              <li
                key={item.id}
                className={cx(
                  "flex flex-col gap-2 py-3",
                  mine && "-mx-2 rounded-xl bg-surface/70 px-2",
                  dragging === item.id &&
                    "-mx-2 rounded-xl border-y-0 bg-raised px-2 shadow-[0_0.75rem_2rem_rgb(0_0_0/0.45)] ring-2 ring-spotlight",
                )}
                style={rowStyle(item.id)}
                data-testid="queue-item"
                data-item-id={item.id}
                data-mine={mine || undefined}
              >
                <div className="flex items-center gap-3">
                  {isHost ? (
                    // Pointer-only grip: keyboard users have the arrows and "Play next".
                    <span
                      {...grip}
                      data-drag-id={item.id}
                      aria-hidden="true"
                      title="Drag to move"
                      data-testid="drag-handle"
                      className={cx(
                        "-my-2 -ml-1 grid min-h-14 w-8 shrink-0 touch-none place-items-center rounded-lg text-muted select-none hover:bg-raised",
                        dragging === item.id ? "cursor-grabbing" : "cursor-grab",
                      )}
                    >
                      <span className="flex flex-col items-center leading-none">
                        <span className="text-xl font-bold text-ink tabular-nums">{i + 1}</span>
                        <svg width="14" height="8" viewBox="0 0 14 8" className="mt-1 fill-current">
                          {[1, 5, 9, 13].map((x) =>
                            [2, 6].map((y) => <circle key={`${x}-${y}`} cx={x} cy={y} r="1.3" />),
                          )}
                        </svg>
                      </span>
                    </span>
                  ) : (
                    <span
                      className="w-6 shrink-0 text-right text-xl font-bold text-muted tabular-nums"
                      aria-hidden="true"
                    >
                      {i + 1}
                    </span>
                  )}
                  <Thumb song={item.song} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="line-clamp-2 leading-snug font-bold" lang={langOf(item.song)}>
                      <span className="sr-only">Number {i + 1}: </span>
                      {item.song.song}
                    </p>
                    {item.song.artist && (
                      <p className="truncate text-sm text-muted" lang={langOf(item.song)}>
                        {item.song.artist}
                      </p>
                    )}
                    <p className="mt-1 flex min-w-0 items-center gap-2 text-sm">
                      <SingerAvatar snapshot={snapshot} item={item} small />
                      <span className="min-w-0 truncate font-bold">
                        {singerLabel(item)}
                        {singsHere(snapshot, item) ? (
                          <span className="font-normal text-muted"> (you)</span>
                        ) : (
                          mine && <span className="font-normal text-muted"> (added by you)</span>
                        )}
                      </span>
                      <span className="ml-auto shrink-0 font-bold text-spotlight">
                        {formatWait(wait)}
                      </span>
                    </p>
                  </div>
                  {isHost && (
                    <div className="flex shrink-0 flex-col gap-1">
                      <IconButton
                        label={`Move ${label} up`}
                        disabled={i === 0 || busy !== null}
                        onClick={() => move(item, "up")}
                      >
                        ▲
                      </IconButton>
                      <IconButton
                        label={`Move ${label} down`}
                        disabled={i === queued.length - 1 || busy !== null}
                        onClick={() => move(item, "down")}
                      >
                        ▼
                      </IconButton>
                    </div>
                  )}
                </div>
                {(canRemove || (isHost && i > 0)) && (
                  <div className="flex flex-wrap justify-end gap-2 pl-9">
                    {isHost && i > 0 && confirming !== item.id && (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => move(item, "next")}
                        aria-label={`Play ${label} next`}
                      >
                        Play next
                      </Button>
                    )}
                    {canRemove &&
                      (confirming === item.id ? (
                        <>
                          <Button
                            variant="danger"
                            busy={busy === item.id}
                            disabled={busy !== null}
                            onClick={() =>
                              act(
                                item.id,
                                () => actions.removeFromQueue(item.id),
                                `Removed ${item.song.song}.`,
                              )
                            }
                          >
                            Yes, remove it
                          </Button>
                          <Button variant="secondary" onClick={() => setConfirming(null)}>
                            Keep it
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="secondary"
                          onClick={() => setConfirming(item.id)}
                          aria-label={`Remove ${label}`}
                        >
                          Remove
                        </Button>
                      ))}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </section>
      {couldntPlaySection}
    </div>
  );
}

function SingerAvatar({
  snapshot,
  item,
  small,
}: {
  snapshot: RoomSnapshot;
  item: QueueItem;
  small?: boolean;
}) {
  const p = singerFor(snapshot, item);
  return (
    <Avatar
      avatar={p?.avatar ?? "mic"}
      colour={p?.colour ?? "#ffffff"}
      size={small ? "sm" : "md"}
      className={small ? "size-6! border-2! text-sm!" : undefined}
    />
  );
}

function IconButton({
  label,
  children,
  ...rest
}: { label: string; children: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className="grid size-11 place-items-center rounded-lg border border-line bg-raised text-sm disabled:opacity-35"
      {...rest}
    >
      <span aria-hidden="true">{children}</span>
    </button>
  );
}
