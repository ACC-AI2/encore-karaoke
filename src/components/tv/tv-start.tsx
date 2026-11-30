"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { use, useState, type CSSProperties } from "react";
import { browser } from "react-dom";
import { getRoomClient } from "@/lib/room";
import { saveHostKey } from "@/lib/room/device";
import { errorMessage } from "@/lib/room/errors";
import { suggestThemeId, THEMES, getTheme, themeStyle } from "@/themes";
import { NumericHostBlock, useContinueAnyway, useNumericHost } from "../numeric-host";
import { PlaybackCheckLauncher } from "../playback-check/check-dialog";
import { ThemeRoot } from "../theme-root";
import { ScreenLine } from "./screen-line";
import { SoundToggle } from "./sound-toggle";
import { IpOriginWarning } from "./tv-parts";
import { wakeLockAvailable } from "./use-wake-lock";
import { Button, Notice, cx } from "../ui";

/** /tv: pick a theme (today's suggestion preselected) and create the room. */
export function TvStart() {
  use(browser("The suggested theme depends on the TV's local date."));
  const router = useRouter();
  const search = useSearchParams();
  const [suggested] = useState(() => suggestThemeId(new Date()));
  const [themeId, setThemeId] = useState(suggested);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const theme = getTheme(themeId);
  const numeric = useNumericHost();
  const [continued, onContinue] = useContinueAnyway();
  // Browser only (above), so navigator is there to ask.
  const [canStayAwake] = useState(() => wakeLockAvailable());

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const { code, hostKey } = await getRoomClient().createRoom(themeId);
      saveHostKey(code, hostKey);
      const qs = search.toString();
      router.push(`/tv/${code}${qs ? `?${qs}` : ""}`);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }

  if (numeric && !continued) {
    const qs = search.toString();
    return (
      <ThemeRoot theme={theme} decor="full" className="tv-scale">
        <main className="tv-stage grid place-items-center px-[4em]">
          <NumericHostBlock
            numeric={numeric}
            path={`/tv${qs ? `?${qs}` : ""}`}
            onContinue={onContinue}
          />
        </main>
      </ThemeRoot>
    );
  }

  return (
    <ThemeRoot theme={theme} decor="full" className="tv-scale">
      <main className="tv-stage flex flex-col justify-center gap-[2.5em] px-[4em] py-[3em]">
        <header>
          <p className="display display-case text-[3em] text-spotlight">Encore</p>
          <h1 className="mt-[0.3em] text-[2.2em] font-bold">Pick tonight&rsquo;s theme</h1>
          <p className="mt-[0.3em] text-[1.1em] text-muted">
            This screen becomes the TV display. Songs are added from phones, or from a second tab on
            this computer. The theme sets the colours, the song picks and what plays between
            singers; the host can change it later.
          </p>
        </header>

        <IpOriginWarning />

        <fieldset>
          <legend className="sr-only">Theme</legend>
          <div className="grid grid-cols-3 gap-[1.5em]">
            {THEMES.map((t) => {
              const checked = t.id === themeId;
              return (
                <label
                  key={t.id}
                  className={cx(
                    "relative flex cursor-pointer flex-col gap-[0.8em] rounded-[1em] border-[0.15em] p-[1.4em] transition-transform has-[:focus-visible]:outline has-[:focus-visible]:outline-[0.15em] has-[:focus-visible]:outline-offset-4 has-[:focus-visible]:outline-focus",
                    checked
                      ? "scale-[1.02] border-spotlight"
                      : "border-transparent opacity-80 hover:opacity-100",
                  )}
                  style={{
                    ...(themeStyle(t) as CSSProperties),
                    background: t.palette.surface,
                    color: t.palette.ink,
                  }}
                >
                  <input
                    type="radio"
                    name="theme"
                    value={t.id}
                    checked={checked}
                    onChange={() => setThemeId(t.id)}
                    className="sr-only"
                  />
                  <span className="flex gap-[0.4em]" aria-hidden="true">
                    {[t.palette.bg, t.palette.accent, t.palette.spotlight, t.palette.ink].map(
                      (c) => (
                        <span
                          key={c}
                          className="size-[1.4em] rounded-full border border-white/20"
                          style={{ background: c }}
                        />
                      ),
                    )}
                  </span>
                  <span className="display display-case text-[2.6em] leading-none">{t.name}</span>
                  <span className="text-[1em]" style={{ color: t.palette.muted }}>
                    {t.tagline}
                  </span>
                  <span className="mt-auto flex min-h-[1.6em] items-center gap-[0.6em] text-[0.9em] font-bold">
                    {checked && <span>Picked</span>}
                    {t.id === suggested && (
                      <span
                        className="rounded-full px-[0.7em] py-[0.15em]"
                        style={{ background: t.palette.spotlight, color: t.palette.onSpotlight }}
                      >
                        Suggested for today
                      </span>
                    )}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>

        <div className="flex flex-wrap items-center gap-[1.5em]">
          <Button
            size="lg"
            onClick={create}
            disabled={busy}
            busy={busy}
            className="min-h-[2.8em] px-[1.6em] text-[1.3em]"
          >
            {busy ? "Opening the room..." : `Open the room with ${theme.name}`}
          </Button>
          {error && <Notice tone="error">{error}</Notice>}
          <SoundToggle />
          <ScreenLine />
          {/* Off to the side: it never stands between the host and starting the party. */}
          <PlaybackCheckLauncher className="ml-auto" />
        </div>
        {!canStayAwake && (
          <p className="-mt-[1.5em] text-[1em] text-muted" data-testid="tv-sleep-note">
            This screen may go to sleep during the party; turn off sleep in the computer&rsquo;s
            settings.
          </p>
        )}
        {/* For the owner, on the start screen only (not once the room is open).
            Absolute, in the stage's bottom padding: it never moves the layout above it. */}
        <Link
          href="/admin"
          prefetch={false}
          className="absolute bottom-[0.6em] left-[4em] rounded-[0.3em] px-[0.3em] py-[0.2em] text-[0.85em] text-muted underline-offset-[0.2em] hover:text-ink hover:underline"
        >
          Admin
        </Link>
      </main>
    </ThemeRoot>
  );
}
