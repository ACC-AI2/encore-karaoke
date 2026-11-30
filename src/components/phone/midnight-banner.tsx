"use client";

import type { Theme } from "@/themes";
import { useNow } from "@/themes/clock";
import { midnightPhase } from "@/themes/midnight";

/**
 * New Year on the phones: the same clock as the TV says what's happening
 * around midnight (the TV holds the queue from three minutes before).
 */
export function MidnightBanner({ theme }: { theme: Theme }) {
  const on = theme.special === "midnight-countdown";
  const now = useNow(1000, on);
  if (!on || now === null) return null;
  const phase = midnightPhase(now);
  if (phase.kind === "none") return null;
  const left = Math.max(
    0,
    Math.ceil(((phase.kind === "moment" ? now : phase.midnight) - now) / 1000),
  );
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return (
    <p
      role="status"
      data-testid="midnight-banner"
      data-phase={phase.kind}
      className="rounded-2xl border-2 border-spotlight bg-surface px-4 py-3 text-center text-lg font-bold"
    >
      {phase.kind === "hold" && (
        <>
          Next song after midnight
          <span className="block text-base font-normal text-muted tabular-nums">
            Midnight in {clock}
          </span>
        </>
      )}
      {phase.kind === "countdown" && (
        <span className="text-spotlight tabular-nums">Midnight in {left}…</span>
      )}
      {phase.kind === "moment" && <span className="text-spotlight">Happy New Year!</span>}
    </p>
  );
}
