"use client";

import type { Flash } from "../phone/use-flash";
import { cx } from "../ui";

/** The one short message at a time: "Added ...", or what went wrong. Inside a live region. */
export function FlashToast({ flash }: { flash: Flash | null }) {
  if (!flash) return null;
  return (
    <p
      key={flash.id}
      data-testid="flash"
      data-tone={flash.tone}
      className={cx(
        "rise-in pointer-events-auto w-full rounded-xl border-2 bg-raised px-4 py-3 font-bold text-ink shadow-lg",
        flash.tone === "error" ? "border-danger" : "border-spotlight",
      )}
    >
      {flash.tone === "error" && <span className="sr-only">Problem: </span>}
      {flash.text}
    </p>
  );
}
