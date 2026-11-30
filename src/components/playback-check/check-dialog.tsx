"use client";

import { useId, useRef, useState } from "react";
import { cx } from "../ui";
import { PlaybackCheck } from "./playback-check";
import { PlaybackStatusChip } from "./status-chip";
import "./playback-check.css";

/**
 * The status chip plus a "Check playback" button that opens the full check in
 * a modal <dialog>. The dialog is the browser's own: Escape closes it, focus
 * stays inside while it's open and goes back to the button afterwards. The
 * check (and its test player) only exists while the dialog is open.
 * Browser-only: render under `use(browser(...))`.
 */
export function PlaybackCheckLauncher({ className }: { className?: string }) {
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);

  function show() {
    setOpen(true);
    dialogRef.current?.showModal();
  }
  function close() {
    dialogRef.current?.close();
  }

  return (
    <div className={cx("pc-launcher", className)} data-testid="playback-launcher">
      <PlaybackStatusChip />
      <button
        ref={openerRef}
        type="button"
        className="pc-btn pc-btn-launch"
        onClick={show}
        aria-haspopup="dialog"
        data-testid="playback-check-open"
      >
        Check playback
      </button>
      <dialog
        ref={dialogRef}
        className="pc-dialog"
        aria-labelledby={`${id}-title`}
        data-testid="playback-dialog"
        onClose={() => {
          setOpen(false);
          openerRef.current?.focus();
        }}
        onClick={(e) => {
          // A click on the backdrop lands on the <dialog> itself.
          if (e.target === e.currentTarget) close();
        }}
      >
        <div className="pc-dialog-inner">
          <header className="pc-dialog-head">
            <h2 id={`${id}-title`} className="pc-dialog-title">
              Playback check for this browser
            </h2>
            <button
              type="button"
              className="pc-btn"
              onClick={close}
              data-testid="playback-dialog-close"
            >
              Close
            </button>
          </header>
          {open && <PlaybackCheck headingLevel={3} />}
        </div>
      </dialog>
    </div>
  );
}
