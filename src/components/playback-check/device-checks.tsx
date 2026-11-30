"use client";

import type { ReactNode } from "react";
import { displayUrl } from "../qr";
import {
  autoplayCheck,
  displayOrigin,
  originCheck,
  wakeLockCheck,
  type AutoplayCheck,
  type WakeLockCheck,
} from "./environment";
import { PlaybackStatusChip } from "./status-chip";
import "./playback-check.css";

type Verdict = "ok" | "bad" | "unknown";

const VERDICT_WORD: Record<Verdict, string> = {
  ok: "Fine",
  bad: "Needs a fix",
  unknown: "Can't tell",
};

function Row({
  name,
  verdict,
  testId,
  label,
  children,
}: {
  name: string;
  verdict: Verdict;
  testId: string;
  /** Overrides the verdict's word. */
  label?: string;
  children: ReactNode;
}) {
  return (
    <div className="pc-row" data-testid={testId} data-verdict={verdict}>
      <dt>{name}</dt>
      <dd>
        <span className={`pc-verdict pc-verdict-${verdict}`}>{label ?? VERDICT_WORD[verdict]}</span>
        <div className="pc-row-body">{children}</div>
      </dd>
    </div>
  );
}

const WAKE_TEXT: Record<WakeLockCheck, string> = {
  available:
    "This page is secure and the browser can keep the screen awake, so the TV page will stop this device going to sleep mid-party.",
  "needs-https":
    "This page isn't on HTTPS, and browsers only keep the screen awake on HTTPS pages. Set this device's own screen sleep to Never for the party, or open Encore at its HTTPS address once it has one.",
  unsupported:
    "This browser can't keep the screen awake. Set this device's own screen sleep to Never for the party.",
};

const AUTOPLAY_TEXT: Record<AutoplayCheck, string> = {
  allowed: "The browser says videos may start with sound by themselves.",
  "allowed-muted":
    "The browser says videos may only start by themselves with the sound off. Click the TV page once after opening it, and songs will play with sound.",
  disallowed:
    "The browser says videos may not start by themselves. Click the TV page once after opening it; if songs still wait, allow sound and autoplay for this site in the browser's site settings.",
  unknown:
    "This browser doesn't say. Clicking the TV page once after opening it lets songs start with sound in every browser; the test video below shows it too.",
};

/**
 * What decides whether songs play on this device, as far as the page can tell:
 * the address (YouTube refuses most karaoke embeds on a bare IP), HTTPS and the
 * screen wake lock, the browser's autoplay answer, and the last playback check.
 * Browser-only: render under `use(browser(...))`.
 */
export function DeviceChecks() {
  const where = originCheck(window.location);
  const wake = wakeLockCheck(window.isSecureContext, "wakeLock" in navigator);
  const autoplay = autoplayCheck(navigator as Navigator & { getAutoplayPolicy?: () => string });
  const here = displayOrigin(window.location.origin);

  return (
    <dl className="pc-rows" data-testid="device-checks">
      <Row name="Address" verdict={where.kind === "named" ? "ok" : "bad"} testId="check-origin">
        {where.kind === "named" ? (
          <p>Opened by name ({here}). YouTube plays karaoke videos on pages opened by name.</p>
        ) : (
          <>
            <p>
              This page is open at a number address ({where.host}). YouTube refuses most karaoke
              videos there (error 150), so songs would be skipped one after another.
            </p>
            {where.named ? (
              <p>
                <a className="pc-link" href={`${where.named}/admin/playback`}>
                  Reopen this page at {displayUrl(where.named)}
                </a>{" "}
                and open the TV page at that name too.
              </p>
            ) : (
              <p>Open Encore on this device by its name instead.</p>
            )}
          </>
        )}
      </Row>
      <Row
        name="Keeping the screen awake"
        verdict={wake === "available" ? "ok" : "bad"}
        label={wake === "available" ? undefined : "Workaround needed"}
        testId="check-wake-lock"
      >
        <p>{WAKE_TEXT[wake]}</p>
      </Row>
      <Row
        name="Starting songs with sound"
        verdict={autoplay === "allowed" ? "ok" : autoplay === "unknown" ? "unknown" : "bad"}
        testId="check-autoplay"
      >
        <p>{AUTOPLAY_TEXT[autoplay]}</p>
      </Row>
      <Row
        name="YouTube Premium (no ads)"
        verdict="unknown"
        label="Checked by hand"
        testId="check-premium"
      >
        <p>
          A page can&rsquo;t read YouTube&rsquo;s sign-in, so this is the last check someone ran in
          this browser: <PlaybackStatusChip />
        </p>
      </Row>
    </dl>
  );
}
