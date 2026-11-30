"use client";

import { useSyncExternalStore } from "react";
import { setThemeSoundsMuted, subscribeThemeSoundsMuted, themeSoundsMuted } from "@/themes/sounds";

/**
 * The TV's sound switch for theme sounds (applause, stings, countdown), not the
 * songs. Remembered on this device; `?sounds=off` on the URL sets it too.
 */
export function SoundToggle({ className }: { className?: string }) {
  const muted = useSyncExternalStore(subscribeThemeSoundsMuted, themeSoundsMuted, () => false);
  return (
    <button
      type="button"
      role="switch"
      aria-checked={!muted}
      onClick={() => setThemeSoundsMuted(!muted)}
      data-testid="sound-toggle"
      className={
        "inline-flex min-h-[2em] items-center gap-[0.5em] self-start rounded-full border-[0.08em] border-line bg-raised/80 px-[0.9em] text-[1em] font-bold text-ink hover:brightness-125 focus-visible:outline-[0.12em] focus-visible:outline-offset-[0.15em] focus-visible:outline-focus " +
        (className ?? "")
      }
    >
      <span aria-hidden="true">{muted ? "🔇" : "🔊"}</span>
      Party sounds: {muted ? "off" : "on"}
    </button>
  );
}
