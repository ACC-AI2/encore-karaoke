"use client";

import type { QueueItem, QueueStatus, RoomActions, RoomSnapshot } from "@/lib/room/types";
import { useState } from "react";
import { formatFinishedAt } from "@/lib/room/queue";
import { ReplacementOffer } from "../phone/replacement-offer";
import { ReportSong } from "../phone/report-song";
import { hasScore, scoreText, votesText } from "../reactions/model";
import { langOf, Thumb } from "../song";
import { Button, cx } from "../ui";
import type { ShowFlash } from "../phone/use-flash";
import { useAct } from "./controls";
import { sameSingerOptions } from "./singer-picker";
import { singerShown } from "@/themes/specials";

const STATUS: Partial<Record<QueueStatus, string>> = {
  done: "Sung",
  skipped: "Skipped",
  failed: "Couldn’t play",
};

/**
 * Tonight so far, most recent first: sung, skipped and failed songs, each with
 * "Queue again" for the same singer.
 */
export function HistoryPanel({
  snapshot,
  actions,
  show,
  limit,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
  limit?: number;
}) {
  const { busy, act } = useAct(show);
  const [replacing, setReplacing] = useState<string | null>(null);
  const items = limit ? snapshot.history.slice(0, limit) : snapshot.history;

  function again(item: QueueItem) {
    const options = sameSingerOptions(snapshot, item);
    return act(
      item.id,
      () => actions.addToQueue(item.song.videoId, options),
      `Queued ${item.song.song} again for ${options ? singerShown(item) : "you"}.`,
    );
  }

  return (
    <section aria-labelledby="h-history" data-testid="history">
      <h2 id="h-history" className="text-lg font-bold">
        Sung tonight{" "}
        {snapshot.history.length > 0 && (
          <span className="font-normal text-muted">({snapshot.history.length})</span>
        )}
      </h2>
      {items.length === 0 ? (
        <p className="text-muted">Songs show here once they&rsquo;ve played.</p>
      ) : (
        <ol className="mt-1 divide-y divide-line/60">
          {items.map((item) => {
            const at = formatFinishedAt(item);
            return (
              <li
                key={item.id}
                className="py-2.5"
                data-testid="history-item"
                data-status={item.status}
              >
                <div className="flex items-center gap-3">
                  <Thumb song={item.song} size="sm" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-bold" lang={langOf(item.song)}>
                      {item.song.song}
                    </p>
                    <p className="flex min-w-0 gap-2 text-sm">
                      <span className="truncate">{singerShown(item)}</span>
                      <span
                        className={cx(
                          "shrink-0 font-bold",
                          item.status === "failed" ? "text-danger" : "text-muted",
                        )}
                      >
                        {STATUS[item.status]}
                        {at && (
                          <span className="font-normal" data-testid="history-time">
                            {" "}
                            at <time dateTime={item.finishedAt!}>{at}</time>
                          </span>
                        )}
                      </span>
                      {hasScore(item) && (
                        <span
                          className="shrink-0 font-bold whitespace-nowrap text-spotlight tabular-nums"
                          data-testid="history-score"
                          aria-label={`Crowd score ${scoreText(item.crowdScore)} from ${votesText(item.ratingCount)}`}
                        >
                          {scoreText(item.crowdScore)} ★{" "}
                          <span className="font-normal text-muted">({item.ratingCount})</span>
                        </span>
                      )}
                    </p>
                  </div>
                  <Button
                    variant="secondary"
                    className="shrink-0"
                    busy={busy === item.id}
                    disabled={busy !== null}
                    onClick={() => again(item)}
                    aria-label={`Queue ${item.song.song} again for ${singerShown(item)}`}
                  >
                    Queue again
                  </Button>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-x-4">
                  {(item.status === "skipped" || item.status === "failed") &&
                    replacing !== item.id && (
                      <button
                        type="button"
                        onClick={() => setReplacing(item.id)}
                        className="min-h-11 rounded-lg px-1 text-sm font-bold text-ink underline decoration-spotlight underline-offset-4"
                        aria-label={`Find another version of ${item.song.song} for ${singerShown(item)}`}
                        data-testid="find-replacement"
                      >
                        Find another version
                      </button>
                    )}
                  <ReportSong
                    song={item.song}
                    item={item}
                    snapshot={snapshot}
                    actions={actions}
                    show={show}
                    isHost
                  />
                </div>
                {replacing === item.id && (
                  <ReplacementOffer
                    item={item}
                    snapshot={snapshot}
                    actions={actions}
                    show={show}
                    isHost
                    onClose={() => setReplacing(null)}
                    className="mt-1 rounded-xl bg-surface p-3"
                  />
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
