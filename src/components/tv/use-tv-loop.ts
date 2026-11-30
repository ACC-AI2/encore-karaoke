"use client";

import type { AdvanceOutcome, ConnectionState, RoomActions, RoomSnapshot } from "@/lib/room/types";
import type { Theme } from "@/themes";
import { useMidnight } from "./use-midnight";
import { useTvPlayback } from "./use-tv-playback";

/**
 * The TV's loop: the playback hook (start, interstitial, finish, retries) and
 * the New Year midnight hook (hold, countdown, the midnight song), wired
 * together. One place, so the whole night can be tested with a fake clock.
 */
export function useTvLoop({
  snapshot,
  actions,
  theme,
  unlocked,
  interstitialMs,
  onAdvance,
  connection,
}: {
  snapshot: RoomSnapshot | null;
  actions: Pick<RoomActions, "advanceQueue" | "setPlayback" | "moveInQueue">;
  theme: Theme;
  unlocked: boolean;
  interstitialMs: number;
  onAdvance?: (outcome: AdvanceOutcome) => void;
  connection?: ConnectionState;
}) {
  const newYear = theme.special === "midnight-countdown";
  const midnight = useMidnight({ snapshot, actions, theme, interstitialMs, unlocked });
  const { phase, finish } = useTvPlayback({
    snapshot,
    actions,
    unlocked,
    interstitialMs,
    onAdvance,
    connection,
    // On New Year, wait for the midnight logic's first look before starting
    // from idle, so the midnight song can move up first.
    holdStart:
      midnight === null ? newYear && snapshot?.room.status === "open" : midnight.holdAutoStart,
    // The server passes over the midnight song unless the TV allows it (0016).
    allowMidnightSong: midnight?.allowMidnightSong ?? !newYear,
  });
  return { midnight, phase, finish };
}
