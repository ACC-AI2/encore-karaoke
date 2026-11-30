"use server";
/**
 * Song reports: guests and hosts say a video is wrong (an advert, the wrong song, no
 * lyrics); the admin bans it from the library or dismisses the reports. Every export
 * runs through adminAction (session first), validates its input with zod, and reaches
 * the database only through the admin_*_song_report* RPCs.
 *
 * Migration 13 is applied everywhere, so a missing RPC is an error like any other.
 */
import { refresh } from "next/cache";
import { z } from "zod";
import { CATALOGUE_ID } from "@/lib/room/ids";
import { REPORT_REASONS, type ReportReason } from "../../room/types";
import { adminAction, AdminActionError, parseInput } from "../action";

/** The RPC's p_state. The page calls "actioned" Banned. */
export type ReportState = "open" | "dismissed" | "actioned" | "all";
export type ReportAction = "hide" | "dismiss" | "reopen";

export interface SongReportNote {
  reason: ReportReason;
  /** Untrusted guest text: render as plain text only. */
  note: string;
  at: string | null;
}

export interface SongReportRow {
  videoId: string;
  song: string;
  artist: string | null;
  rawTitle: string;
  channelId: string | null;
  channelTitle: string | null;
  thumbnailUrl: string | null;
  durationSeconds: number | null;
  hidden: boolean;
  embeddable: boolean;
  reportCount: number;
  /** Every reason, 0 when nobody gave it. */
  reasons: Record<ReportReason, number>;
  /** Newest first, at most 5. */
  notes: SongReportNote[];
  firstReportedAt: string | null;
  lastReportedAt: string | null;
}

export interface SongReportPage {
  rows: SongReportRow[];
  total: number;
  state: ReportState;
  page: number;
}

export interface SongReportCounts {
  open: number;
  dismissed: number;
  actioned: number;
}

/** What a read answers (migration 13 is applied everywhere, so always the data). */
export type ReportsRead<T> = { state: "ok"; data: T };

type Row = Record<string, unknown>;
type DbError = { message: string; code?: string; details?: string | null; hint?: string | null };

/** As the RPCs take them. */
const PAGE_SIZE = 100;
const MAX_RESOLVE = 200;
const MAX_NOTES = 5;

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null =>
  typeof v === "number" ? v : typeof v === "string" && v !== "" && !isNaN(+v) ? +v : null;
const count = (v: unknown): number => Math.max(0, Math.floor(num(v) ?? 0));
const isReason = (v: unknown): v is ReportReason =>
  typeof v === "string" && (REPORT_REASONS as readonly string[]).includes(v);

/**
 * The report functions raise 'invalid_edit' or 'unknown' with a detail (too many ids,
 * a bad action or state) as the message; anything else goes to the server log behind
 * a reference.
 */
function fail(op: string, error: DbError | null): void {
  if (!error) return;
  if (error.message === "invalid_edit" || error.message === "unknown")
    throw new AdminActionError(`That was refused: ${error.details ?? "invalid"}.`);
  throw new Error(`${op}: ${error.message}${error.details ? ` (${error.details})` : ""}`);
}

function reasonsFromDb(v: unknown): Record<ReportReason, number> {
  const out = Object.fromEntries(REPORT_REASONS.map((r) => [r, 0])) as Record<ReportReason, number>;
  if (v && typeof v === "object" && !Array.isArray(v))
    for (const [k, c] of Object.entries(v as Row)) out[isReason(k) ? k : "other"] += count(c);
  return out;
}

function notesFromDb(v: unknown): SongReportNote[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((n): n is Row => !!n && typeof n === "object")
    .map((n) => ({
      reason: isReason(n.reason) ? n.reason : ("other" as const),
      note: str(n.note)?.trim() ?? "",
      at: str(n.at),
    }))
    .filter((n) => n.note !== "")
    .slice(0, MAX_NOTES);
}

function rowFromDb(r: Row): SongReportRow {
  return {
    videoId: String(r.video_id),
    song: String(r.song ?? ""),
    artist: str(r.artist),
    rawTitle: String(r.raw_title ?? ""),
    channelId: str(r.channel_id),
    channelTitle: str(r.channel_title),
    thumbnailUrl: str(r.thumbnail_url),
    durationSeconds: num(r.duration_seconds),
    hidden: r.hidden === true,
    embeddable: r.embeddable !== false,
    reportCount: count(r.report_count),
    reasons: reasonsFromDb(r.reasons),
    notes: notesFromDb(r.notes),
    firstReportedAt: str(r.first_reported_at),
    lastReportedAt: str(r.last_reported_at),
  };
}

// -- input ------------------------------------------------------------------------

/** A reported catalogue song: a YouTube video or one of the household's files. */
const videoId = z.string().regex(CATALOGUE_ID, "not a video id");
const distinct = <T>(a: T[]) => new Set(a).size === a.length;

const ListInput = z.object({
  state: z.enum(["open", "dismissed", "actioned", "all"]).default("open"),
  page: z.number().int().min(1).max(1000).default(1),
});

const ResolveInput = z.object({
  videoIds: z
    .array(videoId)
    .min(1)
    .max(MAX_RESOLVE, `at most ${MAX_RESOLVE} videos at once`)
    .refine(distinct, "a video appears twice"),
  action: z.enum(["hide", "dismiss", "reopen"]),
});

// -- reads --------------------------------------------------------------------------

/** One page (100) of reported videos in a state, most-reported first (the RPC's order). */
export async function getSongReports(input: unknown) {
  return adminAction("Load reports", (db) => {
    const q = parseInput(ListInput, input ?? {});
    return (async (): Promise<ReportsRead<SongReportPage>> => {
      const { data, error } = await db.rpc("admin_list_song_reports", {
        p_state: q.state,
        p_limit: PAGE_SIZE,
        p_offset: (q.page - 1) * PAGE_SIZE,
      });
      fail("admin_list_song_reports", error);
      const raw = (Array.isArray(data) ? data : []) as Row[];
      const total = raw.length ? count(raw[0].total_count) : 0;
      return {
        state: "ok",
        data: { rows: raw.map(rowFromDb), total, state: q.state, page: q.page },
      };
    })();
  });
}

/** How many videos have reports in each state (for the tabs and the nav badge). */
export async function getSongReportCounts() {
  return adminAction("Count reports", (db) =>
    (async (): Promise<ReportsRead<SongReportCounts>> => {
      const { data, error } = await db.rpc("admin_song_report_counts");
      fail("admin_song_report_counts", error);
      // A set-returning function answers an array of one row; a scalar one the object.
      const d = ((Array.isArray(data) ? data[0] : data) ?? {}) as Row;
      return {
        state: "ok",
        data: { open: count(d.open), dismissed: count(d.dismissed), actioned: count(d.actioned) },
      };
    })(),
  );
}

// -- writes -------------------------------------------------------------------------

/**
 * Ban (hide the videos from the library and close their reports), dismiss the
 * reports, or reopen them. Answers how many reports changed.
 */
export async function resolveSongReports(input: unknown) {
  return adminAction("Update reports", (db) => {
    const r = parseInput(ResolveInput, input);
    return (async () => {
      const { data, error } = await db.rpc("admin_resolve_song_reports", {
        p_video_ids: r.videoIds,
        p_action: r.action,
      });
      fail("admin_resolve_song_reports", error);
      // The tabs' counts and the nav badge come from the server.
      refresh();
      const action: ReportAction = r.action;
      return { changed: count(data), videoIds: r.videoIds, action };
    })();
  });
}
