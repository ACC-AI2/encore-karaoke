"use client";

import { useId, useRef, useState, type ReactNode } from "react";
import { hostKeyHash, saveHostKey } from "@/lib/room/device";
import { errorMessage } from "@/lib/room/errors";
import type { RoomActions, RoomSnapshot } from "@/lib/room/types";
import { useHostKey } from "@/lib/room/use-host-key";
import type { ShowFlash } from "../phone/use-flash";
import { Qr, appBaseUrl, displayUrl } from "../qr";
import { CodeLetters } from "../tv/tv-parts";
import { Button, cx } from "../ui";

/**
 * Copy a link. The Clipboard API only exists on https and localhost; a party
 * on the home Wi-Fi is plain http, so fall back to selecting the text and the
 * old copy command, and if that fails too, leave it selected and say so.
 */
async function copyText(text: string, input: HTMLInputElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  if (!input) return false;
  input.focus();
  input.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  }
}

/** A link shown in full, with a copy button that says what happened. */
export function CopyLink({ url, label, testId }: { url: string; label: string; testId?: string }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<"idle" | "copied" | "manual">("idle");
  return (
    <div className="flex flex-col gap-1" data-testid={testId}>
      <label htmlFor={id} className="text-sm font-bold text-muted">
        {label}
      </label>
      <div className="flex gap-2">
        <input
          id={id}
          ref={input}
          readOnly
          value={url}
          onFocus={(e) => e.currentTarget.select()}
          className="min-h-11 w-0 flex-1 rounded-xl border-2 border-line bg-bg px-3 text-sm"
        />
        <Button
          variant="secondary"
          onClick={async () => setState((await copyText(url, input.current)) ? "copied" : "manual")}
          aria-describedby={`${id}-status`}
        >
          {state === "copied" ? "Copied" : "Copy"}
        </Button>
      </div>
      <p id={`${id}-status`} aria-live="polite" className="min-h-[1.25em] text-sm text-muted">
        {state === "copied" && "Copied. Paste it into a message."}
        {state === "manual" && "Selected. Press Ctrl+C (or Cmd+C) to copy."}
      </p>
    </div>
  );
}

function Disclosure({
  title,
  testId,
  children,
}: {
  title: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <details className="group rounded-2xl bg-surface" data-testid={testId}>
      <summary className="flex min-h-14 items-center justify-between px-4 font-bold">
        {title}
        <span aria-hidden="true" className="text-xl transition-transform group-open:rotate-45">
          +
        </span>
      </summary>
      <div className="flex flex-col gap-3 px-4 pb-4">{children}</div>
    </details>
  );
}

/** The guest QR, code and link, so the host can let people in from where they sit. */
export function InviteCard({ code, qr = true }: { code: string; qr?: boolean }) {
  const url = `${appBaseUrl()}/join/${code}`;
  return (
    <section
      aria-labelledby="h-invite"
      className="flex flex-col gap-3 rounded-2xl bg-surface p-4"
      data-testid="invite"
    >
      <h2 id="h-invite" className="text-lg font-bold">
        Invite people
      </h2>
      <div className="flex items-center gap-4">
        {qr && (
          <Qr value={url} label={`QR code to join room ${code}`} className="size-28 shrink-0" />
        )}
        <CodeLetters code={code} className="text-5xl leading-none text-spotlight" />
      </div>
      <p className="text-sm text-muted">
        Scan the code, or go to{" "}
        <span className="font-bold [overflow-wrap:anywhere] text-ink">
          {displayUrl(appBaseUrl())}/join
        </span>{" "}
        and type the four letters.
      </p>
      <CopyLink url={url} label="Join link" testId="invite-link" />
    </section>
  );
}

/** A second host device (the iPad, a partner's phone): the host link, with a warning. */
export function HostLink({
  snapshot,
  actions,
  show,
}: {
  snapshot: RoomSnapshot;
  actions: Pick<RoomActions, "rotateHostKey">;
  show: ShowFlash;
}) {
  const code = snapshot.room.code;
  const key = useHostKey(code);
  const url = key ? `${appBaseUrl()}/host/${code}${hostKeyHash(key)}` : null;
  return (
    <Disclosure title="Add another host" testId="host-link">
      {url ? (
        <>
          <p className="text-muted">
            Open this link on another phone, iPad or laptop to give it the host controls too. Anyone
            with it can run the party, so send it only to people you trust.
          </p>
          <Qr value={url} label="QR code with the host link" className="size-40 self-center" />
          <CopyLink url={url} label="Host link" testId="host-link-url" />
        </>
      ) : (
        <p className="font-bold">
          This device doesn&rsquo;t have the host code. Use the device that scanned the TV&rsquo;s
          host code, or the TV itself, or make a new one here.
        </p>
      )}
      <NewHostCode snapshot={snapshot} actions={actions} show={show} />
    </Disclosure>
  );
}

/**
 * "New host code": for a host link that reached the wrong people. Asks first,
 * in place: the old host QR and link stop working (hosts already in the room
 * keep their controls). The new code is saved in this browser, so the link
 * above and the TV re-pair link switch to it; the TV's own host QR follows
 * by itself (the room's hostKeyRotatedAt tells it to read the key again).
 * Another host's phone keeps showing its old, dead link.
 */
export function NewHostCode({
  snapshot,
  actions,
  show,
}: {
  snapshot: RoomSnapshot;
  actions: Pick<RoomActions, "rotateHostKey">;
  show: ShowFlash;
}) {
  const ids = useId();
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(false);
  const code = snapshot.room.code;

  async function rotate() {
    setBusy(true);
    try {
      const { hostKey } = await actions.rotateHostKey();
      saveHostKey(code, hostKey);
      setConfirming(false);
      setMade(true);
      show("New host code made. The old host QR and link no longer work.");
    } catch (error) {
      show(errorMessage(error), "error");
    }
    setBusy(false);
  }

  if (confirming) {
    return (
      <div
        className="flex flex-col gap-2 rounded-xl border-2 border-danger p-3"
        role="group"
        aria-labelledby={`${ids}-q`}
        data-testid="new-host-code-confirm"
      >
        <p id={`${ids}-q`} className="font-bold">
          Make a new host code?
        </p>
        <p className="text-muted">
          The old host QR and link stop working. Hosts already in the party keep their controls.
        </p>
        <p className="text-sm text-muted">
          The TV&rsquo;s host QR changes to the new code by itself.
        </p>
        <div className="grid grid-cols-2 gap-2">
          <Button variant="danger" busy={busy} disabled={busy} onClick={rotate}>
            Yes, new code
          </Button>
          <Button variant="secondary" disabled={busy} onClick={() => setConfirming(false)}>
            Keep this one
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-1 border-t border-line/60 pt-3">
      {made && (
        <p role="status" className="text-sm font-bold" data-testid="new-host-code-made">
          This is the new host code. The old one no longer works.
        </p>
      )}
      <Button variant="secondary" onClick={() => setConfirming(true)} className="self-start">
        New host code
      </Button>
      <p className="text-sm text-muted">If the host link reached the wrong people.</p>
    </div>
  );
}

/** For a TV whose browser forgot it was the TV: a link (and QR) that re-pairs it. */
export function RepairTv({ code }: { code: string }) {
  const key = useHostKey(code);
  const url = key ? `${appBaseUrl()}/tv/${code}${hostKeyHash(key)}` : null;
  return (
    <Disclosure title="Re-pair the TV" testId="repair-tv">
      <p className="text-muted">
        If the TV says it isn&rsquo;t this party&rsquo;s TV (its browser was cleared), open this
        link on the TV. Songs and the queue are kept.
      </p>
      {url ? (
        <>
          <Qr
            value={url}
            label="QR code with the TV re-pair link"
            className="size-40 self-center"
          />
          <p className={cx("text-sm break-all")}>{displayUrl(url)}</p>
        </>
      ) : (
        <p className="font-bold">
          This phone doesn&rsquo;t have the host code. Use the phone that scanned the TV&rsquo;s
          host code.
        </p>
      )}
    </Disclosure>
  );
}
