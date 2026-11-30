"use client";

import { useState } from "react";
import { currentItem } from "@/lib/room/queue";
import type { RoomActions, RoomSnapshot } from "@/lib/room/types";
import { THEMES } from "@/themes";
import { MISSED_CLOSING_CAROL, missedClosingCarol, singerShown } from "@/themes/specials";
import { Button, cx } from "../ui";
import { closingCarolQueued, CloseWithCarol } from "./carol-round";
import { useRun, type ShowFlash } from "../phone/use-flash";

/**
 * Host controls shared by the phone's Host tab and the wide console: one
 * implementation, two arrangements. Each control keeps its own busy state, and
 * the destructive ones (skip, end) ask first, in the page.
 */

export function useAct(show: ShowFlash) {
  const run = useRun(show);
  const [busy, setBusy] = useState<string | null>(null);
  async function act(key: string, fn: () => Promise<unknown>, success?: string) {
    setBusy(key);
    const ok = await run(fn, success);
    setBusy(null);
    return ok;
  }
  return { busy, act };
}

type Props = { snapshot: RoomSnapshot; actions: RoomActions; show: ShowFlash };

/** Pause/resume, restart and skip (skip confirms). `compact` lays them out in one row. */
export function Transport({ snapshot, actions, show, compact }: Props & { compact?: boolean }) {
  const { busy, act } = useAct(show);
  const [confirmSkip, setConfirmSkip] = useState(false);
  const playing = currentItem(snapshot);
  const paused = snapshot.room.playback === "paused";

  const pause = (
    <Button
      size="lg"
      disabled={!playing || busy !== null}
      busy={busy === "pause"}
      onClick={() =>
        act(
          "pause",
          () => actions.setPlayback(paused ? "playing" : "paused"),
          paused ? "Playing again." : "Paused.",
        )
      }
      data-testid="host-pause"
      className={compact ? "min-w-[7.5rem]" : undefined}
    >
      {paused ? "Resume" : "Pause"}
    </Button>
  );
  const restart = (
    <Button
      size="lg"
      variant="secondary"
      disabled={!playing || busy !== null}
      busy={busy === "restart"}
      onClick={() => act("restart", () => actions.restartSong(), "Back to the start of the song.")}
    >
      Restart
    </Button>
  );
  const skipConfirm = (
    <div
      className={cx(
        "flex gap-2 rounded-xl border-2 border-danger p-2",
        compact ? "items-center" : "mt-2 flex-col p-3",
      )}
      role="group"
      aria-label="Confirm skip"
    >
      <p className={cx("font-bold", compact && "px-1")}>
        Skip {playing ? singerShown(playing) : ""}&rsquo;s song?
        {!compact && " It can’t be undone."}
      </p>
      <div className={cx("gap-2", compact ? "flex" : "grid grid-cols-2")}>
        <Button
          variant="danger"
          busy={busy === "skip"}
          disabled={busy !== null}
          onClick={async () => {
            await act("skip", () => actions.skipSong(playing?.id), "Skipped.");
            setConfirmSkip(false);
          }}
        >
          Yes, skip it
        </Button>
        <Button variant="secondary" onClick={() => setConfirmSkip(false)}>
          Keep playing
        </Button>
      </div>
    </div>
  );
  const skip = (
    <Button
      variant="secondary"
      size="lg"
      disabled={!playing || busy !== null}
      onClick={() => setConfirmSkip(true)}
      className={compact ? undefined : "mt-2 w-full"}
    >
      Skip this song
    </Button>
  );

  if (compact) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="transport">
        {confirmSkip && playing ? (
          skipConfirm
        ) : (
          <>
            {pause}
            {restart}
            {skip}
          </>
        )}
      </div>
    );
  }
  return (
    <div data-testid="transport">
      <div className="mt-4 grid grid-cols-2 gap-2">
        {pause}
        {restart}
      </div>
      {confirmSkip && playing ? skipConfirm : skip}
    </div>
  );
}

/** Lock or unlock new songs from guests. */
export function LockControl({ snapshot, actions, show, compact }: Props & { compact?: boolean }) {
  const { busy, act } = useAct(show);
  const { locked } = snapshot.room;
  return (
    <Button
      size="lg"
      variant={locked ? "primary" : "secondary"}
      className={compact ? undefined : "mt-3 w-full"}
      aria-pressed={locked}
      busy={busy === "lock"}
      disabled={busy !== null}
      onClick={() =>
        act("lock", () => actions.setLocked(!locked), locked ? "Queue unlocked." : "Queue locked.")
      }
      data-testid="host-lock"
    >
      {locked ? "Unlock the queue" : "Lock the queue"}
    </Button>
  );
}

export function LockState({ snapshot }: { snapshot: RoomSnapshot }) {
  return (
    <p className="mt-1" data-testid="lock-state">
      {snapshot.room.locked ? "Locked: only you can add songs." : "Open: everyone can add songs."}
    </p>
  );
}

/** The room's theme: the TV and every phone change with it. */
export function ThemePicker({ snapshot, actions, show }: Props) {
  const { busy, act } = useAct(show);
  return (
    <fieldset>
      <legend className="text-lg font-bold">Theme</legend>
      <div className="mt-3 flex flex-col gap-2">
        {THEMES.map((t) => {
          const checked = t.id === snapshot.room.themeId;
          return (
            <label
              key={t.id}
              className={cx(
                "flex min-h-14 cursor-pointer items-center gap-3 rounded-xl border-2 px-3 has-[:focus-visible]:outline has-[:focus-visible]:outline-3 has-[:focus-visible]:outline-focus",
                checked ? "border-spotlight bg-raised" : "border-line",
              )}
            >
              <input
                type="radio"
                name="theme"
                checked={checked}
                disabled={busy !== null}
                onChange={() =>
                  act("theme", () => actions.setTheme(t.id), `Theme changed to ${t.name}.`)
                }
                className="size-5 accent-[var(--color-spotlight)]"
              />
              <span className="flex gap-1" aria-hidden="true">
                {[t.palette.bg, t.palette.accent, t.palette.spotlight].map((c) => (
                  <span
                    key={c}
                    className="size-5 rounded-full border border-white/25"
                    style={{ background: c }}
                  />
                ))}
              </span>
              <span className="font-bold">{t.name}</span>
              {checked && <span className="ml-auto text-sm text-muted">On now</span>}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

/** The lobby's "start": opens the room. The TV still needs one click for sound. */
export function OpenRoom({ actions, show }: Omit<Props, "snapshot">) {
  const { busy, act } = useAct(show);
  return (
    <Button
      size="lg"
      busy={busy === "open"}
      disabled={busy !== null}
      onClick={() =>
        act(
          "open",
          () => actions.openRoom(),
          "The party has started. Click once on the TV to turn the sound on.",
        )
      }
      data-testid="host-open-room"
    >
      Start the party
    </Button>
  );
}

/**
 * "End the night", confirmed in place. On Christmas it also offers to close
 * with a carol: it plays next and the TV ends the night when it has finished.
 */
export function EndNight({
  snapshot,
  actions,
  show,
}: Omit<Props, "snapshot"> & { snapshot?: RoomSnapshot }) {
  const { busy, act } = useAct(show);
  const [confirm, setConfirm] = useState(false);
  const closing = snapshot ? closingCarolQueued(snapshot) : null;
  // The closing carol failed or was skipped: the night is still on.
  const missed = snapshot && snapshot.room.status === "open" ? missedClosingCarol(snapshot) : null;
  return (
    <section aria-labelledby="h-end" className="rounded-2xl border-2 border-line p-4">
      <h2 id="h-end" className="text-lg font-bold">
        End of the night
      </h2>
      {confirm ? (
        <div className="mt-2 flex flex-col gap-2" role="group" aria-label="Confirm end">
          <p>
            Everyone&rsquo;s phone and the TV switch to the recap. Songs still waiting won&rsquo;t
            play.
          </p>
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="danger"
              busy={busy === "end"}
              disabled={busy !== null}
              onClick={async () => {
                await act("end", () => actions.endRoom());
                setConfirm(false);
              }}
            >
              Yes, end it
            </Button>
            <Button variant="secondary" onClick={() => setConfirm(false)}>
              Keep going
            </Button>
          </div>
          {snapshot && !closing && (
            <CloseWithCarol
              snapshot={snapshot}
              actions={actions}
              show={show}
              onQueued={() => setConfirm(false)}
            />
          )}
        </div>
      ) : (
        <>
          {closing ? (
            <p className="mt-1 font-bold" data-testid="closing-carol-queued">
              Closing with {closing.song.song}: the night ends when it has finished.
            </p>
          ) : missed ? (
            <p role="status" className="mt-1 font-bold" data-testid="closing-carol-missed">
              {MISSED_CLOSING_CAROL}
            </p>
          ) : (
            <p className="mt-1 text-muted">Shows everyone the set list of the night.</p>
          )}
          <Button
            variant="secondary"
            size="lg"
            className="mt-3 w-full"
            onClick={() => setConfirm(true)}
          >
            End the night
          </Button>
        </>
      )}
    </section>
  );
}
