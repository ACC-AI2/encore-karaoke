"use client";

import { useState } from "react";
import { upcoming } from "@/lib/room/queue";
import type { QueueItem, RoomActions, RoomSnapshot } from "@/lib/room/types";
import { getTheme } from "@/themes";
import { errorMessage } from "@/lib/room/errors";
import { isMidnightSong } from "@/themes/midnight";
import { isEveryone, singerShown } from "@/themes/specials";
import { Button } from "../ui";
import type { ShowFlash } from "../phone/use-flash";
import { sameSingerOptions } from "./singer-picker";

/**
 * New Year: the host picks the song that plays straight after midnight. It is
 * queued again as special "midnight" for the same singer (their participant
 * when they're in the room, so their phone still gets "you're up" and may
 * remove it; else the name), and the original removed. The TV (no phone
 * needed) keeps it from playing early and starts it after the countdown. One
 * at a time; "Not at midnight" queues it again as an ordinary song.
 */
export function MidnightSong({
  snapshot,
  actions,
  show,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const theme = getTheme(snapshot.room.themeId);
  if (theme.special !== "midnight-countdown") return null;
  const waiting = upcoming(snapshot);
  const marked = waiting.find(isMidnightSong) ?? null;
  // A carol for everyone keeps its own place: it isn't offered for midnight.
  const offered = waiting.filter((i) => !isEveryone(i));

  /**
   * Queue it again, for the same singer, as the midnight song or not. Then
   * remove the original; if that fails, take the new copy out again so the
   * song isn't in twice.
   */
  async function requeue(item: QueueItem, midnight: boolean, success: string) {
    setBusy(item.id);
    const options = {
      ...sameSingerOptions(snapshot, item),
      ...(midnight ? { special: "midnight" as const } : {}),
    };
    try {
      const { itemId } = await actions.addToQueue(item.song.videoId, options);
      try {
        await actions.removeFromQueue(item.id);
        show(success);
      } catch (e) {
        show(errorMessage(e), "error");
        await actions.removeFromQueue(itemId).catch(() => {});
      }
    } catch (e) {
      show(errorMessage(e), "error");
    }
    setBusy(null);
  }

  return (
    <section
      aria-labelledby="h-midnight"
      className="rounded-2xl border-2 border-line p-4"
      data-testid="midnight-song"
    >
      <h2 id="h-midnight" className="text-lg font-bold">
        Midnight song
      </h2>
      {marked ? (
        <>
          <p className="mt-1" data-testid="midnight-song-marked">
            <span className="font-bold">{marked.song.song}</span> for {singerShown(marked)} plays
            straight after the countdown. A song the countdown interrupted finishes first.
          </p>
          <Button
            variant="secondary"
            className="mt-3 w-full"
            disabled={busy !== null}
            busy={busy === marked.id}
            onClick={() => requeue(marked, false, `${marked.song.song} is an ordinary song again.`)}
          >
            Not at midnight
          </Button>
        </>
      ) : offered.length === 0 ? (
        <p className="mt-1 text-muted">Pick one once there are songs in the queue.</p>
      ) : (
        <>
          <p className="mt-1 text-muted">
            The queue pauses for the countdown; this song starts the new year.
          </p>
          <ul className="mt-2 flex flex-col gap-2">
            {offered.slice(0, 8).map((item) => (
              <li key={item.id} className="flex items-center gap-3">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-bold">{item.song.song}</span>
                  <span className="block truncate text-sm text-muted">for {singerShown(item)}</span>
                </span>
                <Button
                  disabled={busy !== null}
                  busy={busy === item.id}
                  aria-label={`Play ${item.song.song} for ${singerShown(item)} at midnight`}
                  onClick={() => requeue(item, true, `${item.song.song} plays at midnight.`)}
                >
                  At midnight
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
