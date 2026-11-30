"use client";

import { QRCodeSVG } from "qrcode.react";
import { publicEnv } from "@/lib/env";

/**
 * Base URL phones should open. NEXT_PUBLIC_APP_URL wins (the TV may be on
 * localhost, which a phone can't reach); otherwise this page's own origin.
 */
export function appBaseUrl(): string {
  const configured = publicEnv.NEXT_PUBLIC_APP_URL;
  if (configured) return configured.replace(/\/$/, "");
  if (typeof window !== "undefined") return window.location.origin;
  return "";
}

/** The URL without the scheme, for printing on screen. */
export function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//, "");
}

/** Black on white always: phone cameras read that best, whatever the theme. */
export function Qr({
  value,
  label,
  className,
}: {
  value: string;
  label: string;
  className?: string;
}) {
  return (
    <div className={`rounded-[0.6em] bg-white p-[0.5em] ${className ?? ""}`} data-href={value}>
      <QRCodeSVG
        value={value}
        role="img"
        aria-label={label}
        title={label}
        bgColor="#FFFFFF"
        fgColor="#000000"
        level="M"
        marginSize={0}
        style={{ width: "100%", height: "100%", display: "block" }}
      />
    </div>
  );
}
