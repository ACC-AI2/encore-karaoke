"use client";

import Link from "next/link";
import { useState, useSyncExternalStore } from "react";
import { displayUrl } from "./qr";
import { isNumericHost, namedOrigin, noNameAdvice } from "./tv/tv-parts";

/**
 * Before a room exists, catch a TV page opened at a number address: YouTube
 * refuses most karaoke videos there (error 150), so songs would fail one after
 * another. It has to happen before the room is created, because the mock keeps
 * rooms per address. "Continue anyway" is remembered for this tab.
 */
const CONTINUE_KEY = "encore:numeric-host-continue";

const noop = () => () => {};

export interface NumericHost {
  host: string;
  /** The same origin by name (from ENCORE_KNOWN_HOSTS), or null if none can be offered. */
  named: string | null;
  /** What to do when there is no name to offer (the generic .nip.io fix). */
  advice: string;
}

/** Null on a named host (and during server render). */
export function useNumericHost(): NumericHost | null {
  const host = useSyncExternalStore(
    noop,
    () => window.location.hostname,
    () => "",
  );
  if (!host || !isNumericHost(host)) return null;
  return { host, named: namedOrigin(window.location), advice: noNameAdvice(window.location) };
}

function readContinued(): boolean {
  try {
    return sessionStorage.getItem(CONTINUE_KEY) === "1";
  } catch {
    return false;
  }
}

export function useContinueAnyway(): [boolean, () => void] {
  const [continued, setContinued] = useState(readContinued);
  return [
    continued,
    () => {
      try {
        sessionStorage.setItem(CONTINUE_KEY, "1");
      } catch {
        /* private mode: just this render */
      }
      setContinued(true);
    },
  ];
}

/** Full-stage card for /tv. Sized in TV ems (inside .tv-scale). */
export function NumericHostBlock({
  numeric,
  path,
  onContinue,
}: {
  numeric: NumericHost;
  path: string;
  onContinue: () => void;
}) {
  return (
    <section
      role="alertdialog"
      aria-labelledby="numeric-title"
      aria-describedby="numeric-body"
      className="flex max-w-[46em] flex-col gap-[1em] rounded-[1em] border-[0.15em] border-danger bg-surface p-[2em]"
      data-testid="numeric-host-block"
    >
      <h1 id="numeric-title" className="text-[2.2em] leading-tight font-bold">
        Open this screen by name before you start
      </h1>
      <div id="numeric-body" className="flex flex-col gap-[0.6em] text-[1.2em]">
        <p>
          This page is open at a number address ({numeric.host}). YouTube refuses to play most
          karaoke videos on a number address, so songs would be skipped one after another.
        </p>
        {numeric.named ? (
          <p>
            The same page opened by name plays them. The button reopens it at{" "}
            <span className="font-bold">{displayUrl(numeric.named)}</span>.
          </p>
        ) : (
          <p className="font-bold">There is no name to offer for this address. {numeric.advice}</p>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-[1em]">
        {numeric.named && (
          <a
            href={`${numeric.named}${path}`}
            className="inline-flex min-h-[2.4em] items-center rounded-[0.5em] bg-accent px-[1.2em] text-[1.3em] font-bold text-on-accent"
            data-testid="numeric-host-reopen"
          >
            Reopen at {displayUrl(numeric.named)}
          </a>
        )}
        <button
          type="button"
          onClick={onContinue}
          className="min-h-[2.4em] rounded-[0.5em] px-[1em] text-[1.1em] text-muted underline underline-offset-[0.2em] hover:text-ink"
        >
          Continue anyway
        </button>
      </div>
    </section>
  );
}

/** The landing page's start action: on a number address it reopens /tv by name. */
export function StartPartyLink() {
  const numeric = useNumericHost();
  const [continued, onContinue] = useContinueAnyway();
  const className =
    "inline-flex min-h-14 items-center justify-center rounded-xl bg-accent px-6 text-lg font-bold text-on-accent hover:brightness-110";
  if (!numeric || continued || !numeric.named) {
    return (
      <>
        <Link href="/tv" className={className}>
          Start a party on this screen
        </Link>
        {numeric && !numeric.named && !continued && (
          <p role="note" className="rounded-xl border-2 border-danger bg-surface p-3 font-bold">
            This page is open at a number address ({numeric.host}), where YouTube refuses most
            karaoke videos. {numeric.advice}
          </p>
        )}
      </>
    );
  }
  return (
    <div className="flex flex-col gap-3" data-testid="numeric-host-start">
      <p role="note" className="rounded-xl border-2 border-danger bg-surface p-3">
        <span className="font-bold">This page is open at a number address ({numeric.host}).</span>{" "}
        YouTube refuses most karaoke videos there, so the party starts at{" "}
        <span className="font-bold">{displayUrl(numeric.named)}</span> instead. Joining with a code
        works fine from here.
      </p>
      <a href={`${numeric.named}/tv`} className={className}>
        Start a party on this screen
      </a>
      <button
        type="button"
        onClick={onContinue}
        className="self-start text-muted underline underline-offset-4"
      >
        Start here anyway
      </button>
    </div>
  );
}
