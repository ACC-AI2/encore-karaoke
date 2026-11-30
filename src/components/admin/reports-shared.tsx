/** Pieces shared by the reports page and its components (server- and client-safe). */
import type { ReportState } from "@/lib/admin/actions/reports";
import type { ReportReason } from "@/lib/room/types";

export const REPORTS_PAGE_SIZE = 100;

export const REASON_LABEL: Record<ReportReason, string> = {
  wrong_song: "Wrong song",
  advert: "Advert",
  wont_play: "Didn't play",
  bad_quality: "Bad sound or lyrics",
  not_karaoke: "Not karaoke",
  other: "Other",
};

/** The tabs, as the URL names them. "banned" is the RPC's "actioned". */
export type ReportTab = "open" | "dismissed" | "banned" | "all";
export const REPORT_TABS: { tab: ReportTab; label: string; state: ReportState }[] = [
  { tab: "open", label: "Open", state: "open" },
  { tab: "dismissed", label: "Dismissed", state: "dismissed" },
  { tab: "banned", label: "Banned", state: "actioned" },
  { tab: "all", label: "All", state: "all" },
];

export interface ReportsQuery {
  tab: ReportTab;
  page: number;
}

type Params = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export function parseReportsQuery(sp: Params): ReportsQuery {
  const tab = one(sp.state) as ReportTab;
  const page = Math.floor(Number(one(sp.page)));
  return {
    tab: REPORT_TABS.some((t) => t.tab === tab) ? tab : "open",
    page: Number.isFinite(page) && page >= 1 && page <= 1000 ? page : 1,
  };
}

export function reportsHref(q: ReportsQuery): string {
  const p = new URLSearchParams();
  if (q.tab !== "open") p.set("state", q.tab);
  if (q.page > 1) p.set("page", String(q.page));
  const s = p.toString();
  return s ? `/admin/reports?${s}` : "/admin/reports";
}

export const stateOf = (tab: ReportTab): ReportState =>
  REPORT_TABS.find((t) => t.tab === tab)!.state;
