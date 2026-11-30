"use client";

import { cx } from "../ui";
import { chipText, chipTone, playbackStatus } from "./storage";
import { usePlaybackRecord } from "./use-playback-result";

/**
 * "No ads when checked on 28 Nov" / "Ads played when checked on 28 Nov" /
 * "Not checked on this device". A record of a check someone ran on this
 * browser, never a live status: nothing can read the player's sign-in.
 * Browser-only (reads localStorage): render under `use(browser(...))`.
 */
export function PlaybackStatusChip({ className }: { className?: string }) {
  const record = usePlaybackRecord();
  const now = new Date();
  const status = playbackStatus(record, now);
  const tone = chipTone(status);
  return (
    <span
      className={cx("pc-chip", `pc-chip-${tone}`, className)}
      data-testid="playback-chip"
      data-status={status.kind}
      data-stale={status.kind !== "unchecked" && status.stale ? "true" : undefined}
      title="The result of a playback check run in this browser. Encore can't see YouTube's sign-in."
    >
      <span className="pc-chip-mark" aria-hidden="true" />
      {chipText(status, now)}
    </span>
  );
}
