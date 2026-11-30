import type { Language } from "@/lib/room/types";
import { homeTimeZone, timeZoneLabel } from "@/lib/time-zone";

export function formatDuration(s: number | null): string {
  if (s === null) return "–";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/**
 * Times are shown in the household's time zone (ENCORE_TZ, default the server's; see
 * src/lib/time-zone.ts), not the viewer's: server and browser then render the same
 * text, and "04:00" means the same thing as the worker's nightly refresh.
 */
export const HOME_TIME_ZONE = homeTimeZone();
/** "Europe/London time", for labels next to a time. */
export const HOME_TIME_ZONE_LABEL = timeZoneLabel(HOME_TIME_ZONE);

const dateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  timeZone: HOME_TIME_ZONE,
});
const timeFmt = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: HOME_TIME_ZONE,
});

export function formatDate(iso: string | null): string {
  return iso ? dateFmt.format(new Date(iso)) : "–";
}

export function formatDateTime(iso: string | null): string {
  return iso ? timeFmt.format(new Date(iso)) : "–";
}

/** "3 min ago", "2 h ago", "4 days ago". */
/** Pass the server's `now` from a server component so both renders agree. */
export function ago(iso: string | null, now: number): string {
  if (!iso) return "never";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} days ago`;
}

export const n = (x: number) => x.toLocaleString("en");

export function percent(part: number, whole: number): string {
  return whole ? `${Math.round((part / whole) * 100)}%` : "–";
}

export const LANGUAGE_LABEL: Record<Language, string> = {
  en: "EN",
  th: "TH",
  id: "ID",
  other: "Other",
};
