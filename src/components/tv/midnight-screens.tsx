"use client";

import { useEffect, useRef } from "react";
import type { Theme } from "@/themes";
import { Fireworks } from "@/themes/animations/fireworks";
import { clockNow } from "@/themes/clock";
import type { MidnightDecision } from "@/themes/midnight";
import { playThemeSound } from "@/themes/sounds";
import { singerShown } from "@/themes/specials";
import { Button } from "../ui";

/**
 * New Year's midnight on the TV, drawn over the whole stage (the paused song
 * stays mounted underneath, so it carries on from where it was):
 *   hold       "Next song after midnight", the song, and the time left
 *   countdown  the last 60 seconds, big, with a tick for each of the last ten
 *   moment     "Happy New Year", fireworks and the flourish
 * It is visual, so it shows straight after a reload too; the browser plays its
 * sounds only after a click on this page, which `onUnlock` (set until then)
 * offers in a corner.
 */
export function MidnightOverlay({
  decision,
  theme,
  onUnlock = null,
}: {
  decision: MidnightDecision;
  theme: Theme;
  onUnlock?: (() => void) | null;
}) {
  const { screen, phase, nextAfterMidnight: next } = decision;
  const seconds = phase.kind === "countdown" ? phase.seconds : null;

  // A tick for each of the last ten seconds; the flourish at midnight.
  const lastTick = useRef<number | null>(null);
  useEffect(() => {
    if (seconds === null || seconds > 10 || lastTick.current === seconds) return;
    lastTick.current = seconds;
    playThemeSound(theme, "countdown");
  }, [seconds, theme]);
  const flourished = useRef(false);
  useEffect(() => {
    if (screen !== "moment" || flourished.current) return;
    flourished.current = true;
    playThemeSound(theme, "flourish");
  }, [screen, theme]);

  if (screen === "none") return null;
  const year = new Date(phase.kind === "none" ? clockNow() : phase.midnight).getFullYear();
  return (
    <section
      className="absolute inset-0 z-30 grid place-items-center overflow-hidden bg-bg text-center"
      data-testid="tv-midnight"
      data-screen={screen}
      aria-live="polite"
    >
      {screen === "moment" && <Fireworks intensity={1} />}
      <div className="relative flex flex-col items-center gap-[0.6em] px-[3em]">
        {screen === "countdown" && (
          <>
            <p className="text-[2.4em] font-bold text-muted">Happy New Year in</p>
            <p
              className="display text-[18em] leading-none text-spotlight tabular-nums"
              data-testid="tv-midnight-seconds"
              aria-label={`${seconds} seconds`}
            >
              {seconds}
            </p>
          </>
        )}
        {screen === "moment" && (
          <>
            <p className="display display-case rise-in text-[9em] leading-none text-spotlight">
              Happy New Year
            </p>
            <p className="display text-[5em] text-ink tabular-nums">{year}</p>
          </>
        )}
        {screen === "hold" && (
          <>
            <p className="text-[2em] font-bold text-muted">Midnight is close</p>
            <h1 className="display display-case text-[5em] leading-none text-spotlight">
              Next song after midnight
            </h1>
            {next && (
              <p className="text-[2em]">
                <span className="font-bold">{next.song.song}</span>
                <span className="text-muted"> for {singerShown(next)}</span>
              </p>
            )}
            {phase.kind === "hold" && <TimeLeft midnight={phase.midnight} />}
          </>
        )}
      </div>
      {onUnlock && (
        <div className="absolute right-[2em] bottom-[2em] flex flex-col items-end gap-[0.4em]">
          <p className="text-[1.1em] text-muted">One click here and this screen plays sound.</p>
          <Button onClick={onUnlock} className="text-[1.3em]" data-testid="midnight-unlock">
            Carry on the party
          </Button>
        </div>
      )}
    </section>
  );
}

function TimeLeft({ midnight }: { midnight: number }) {
  const s = Math.max(0, Math.ceil((midnight - clockNow()) / 1000));
  const mm = Math.floor(s / 60);
  const ss = String(s % 60).padStart(2, "0");
  return (
    <p className="text-[1.6em] text-muted tabular-nums">
      Midnight in {mm}:{ss}
    </p>
  );
}
