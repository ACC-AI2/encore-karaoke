"use client";

import { useEffect, useState } from "react";
import { getScreenStatus, type ScreenStatus } from "@/lib/library/screen-status";

export function screenLineText(status: ScreenStatus): string {
  if (status.network === "blocked") return "Your own karaoke files: not available on this network";
  if (status.trusted) {
    return status.label
      ? `Your own karaoke files: allowed on this screen (“${status.label}”)`
      : "Your own karaoke files: allowed on this screen";
  }
  return "Your own karaoke files: not allowed on this screen (set up in Admin → Files)";
}

/**
 * A quiet line on the TV start screen: can this screen play the household's own
 * karaoke files? Never in the way of starting a party; says nothing if it can't tell.
 */
export function ScreenLine() {
  const [status, setStatus] = useState<ScreenStatus | null>(null);
  useEffect(() => {
    let cancelled = false;
    getScreenStatus()
      .then((s) => !cancelled && setStatus(s))
      .catch(() => {}); // not configured, offline: say nothing
    return () => {
      cancelled = true;
    };
  }, []);
  if (!status) return null;
  return (
    <p
      className="text-[1em] text-muted"
      data-testid="screen-line"
      data-trusted={status.trusted}
      data-network={status.network}
    >
      {screenLineText(status)}
    </p>
  );
}
