"use client";

import type { RoomActions, RoomSnapshot } from "@/lib/room/types";
import type { ShowFlash } from "../phone/use-flash";
import { cx } from "../ui";
import { ratingPrompt } from "./model";
import { RatingRow, useRatingDismissed } from "./rating-row";
import { ReactionBar, reactionsOpen } from "./reaction-bar";

/**
 * Laptops and iPads (the host console, a wide guest screen): reactions and
 * the crowd score share one quiet row under the now-playing strip. It only
 * takes room while there's something to do.
 */
export function LiveBand({
  snapshot,
  actions,
  show,
  className,
  withReactions = true,
}: {
  snapshot: RoomSnapshot;
  actions: RoomActions;
  show: ShowFlash;
  className?: string;
  /** False where the reactions live elsewhere (the console puts them under the transport). */
  withReactions?: boolean;
}) {
  const reacting = withReactions && reactionsOpen(snapshot);
  const dismissed = useRatingDismissed();
  const rating = ratingPrompt(snapshot, dismissed) !== null;
  if (!reacting && !rating) return null;
  return (
    <div
      className={cx("flex flex-wrap items-center gap-x-8 gap-y-3 px-5 py-2.5", className)}
      data-testid="live-band"
    >
      {reacting && (
        <div className="flex items-center gap-3">
          <p className="text-sm font-bold text-muted" aria-hidden="true">
            Cheer on the TV
          </p>
          <ReactionBar actions={actions} show={show} variant="band" />
        </div>
      )}
      {rating && (
        <div className="min-w-0 flex-1 basis-[24rem]">
          <RatingRow snapshot={snapshot} actions={actions} show={show} variant="band" />
        </div>
      )}
    </div>
  );
}
