/**
 * The reports page with the server action faked: ban only after the in-page
 * confirmation (and the plain "what happened" message with a link to the channel),
 * dismiss, reopen, bulk decisions, the tabs, and guest notes rendered as text only.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SongReportPage, SongReportRow } from "@/lib/admin/actions/reports";

const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn(), replace: vi.fn() }),
}));

const actions = vi.hoisted(() => ({
  resolveSongReports: vi.fn(),
  getSongReports: vi.fn(),
  getSongReportCounts: vi.fn(),
}));
vi.mock("@/lib/admin/actions/reports", () => actions);

const { ReportsView } = await import("./reports-view");
const { parseReportsQuery, reportsHref } = await import("./reports-shared");

const NOW = Date.parse("2026-11-28T21:00:00Z");
const NONE = { wrong_song: 0, advert: 0, wont_play: 0, bad_quality: 0, not_karaoke: 0, other: 0 };

const row = (videoId: string, song: string, patch: Partial<SongReportRow> = {}): SongReportRow => ({
  videoId,
  song,
  artist: "Wham!",
  rawTitle: `Wham! - ${song} (Karaoke)`,
  channelId: `UC${videoId}xxxxxxxxxxx`,
  channelTitle: "Sing King",
  thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  durationSeconds: 262,
  hidden: false,
  embeddable: true,
  reportCount: 3,
  reasons: { ...NONE, advert: 2, wrong_song: 1 },
  notes: [],
  firstReportedAt: "2026-11-27T21:00:00Z",
  lastReportedAt: "2026-11-28T20:00:00Z",
  ...patch,
});

const A = row("aaaaaaaaaaa", "Last Christmas");
const B = row("bbbbbbbbbbb", "Wake Me Up", { channelId: "UCother", channelTitle: "KaraFun" });
const C = row("ccccccccccc", "Club Tropicana", { hidden: true, embeddable: false });

const page = (rows: SongReportRow[], state: SongReportPage["state"] = "open"): SongReportPage => ({
  rows,
  total: rows.length,
  state,
  page: 1,
});
const COUNTS = { open: 3, dismissed: 1, actioned: 2 };

function show(rows = [A, B, C], tab: "open" | "dismissed" | "banned" | "all" = "open") {
  return render(
    <ReportsView
      page={page(rows, tab === "banned" ? "actioned" : tab)}
      counts={COUNTS}
      query={{ tab, page: 1 }}
      now={NOW}
    />,
  );
}
const item = (id: string) => screen.getByTestId(`report-${id}`);
const visibleIds = () =>
  screen.queryAllByTestId(/^report-/).map((li) => li.getAttribute("data-testid")!.slice(7));

beforeEach(() => {
  for (const f of Object.values(actions)) f.mockReset();
  push.mockReset();
  actions.resolveSongReports.mockImplementation(
    async ({ videoIds, action }: { videoIds: string[]; action: string }) => ({
      ok: true,
      data: { changed: videoIds.length, videoIds, action },
    }),
  );
});

describe("a reported video", () => {
  it("shows the song, channel, length, total, a chip per reason with its count, and the times", () => {
    show();
    const a = item(A.videoId);
    expect(a).toHaveTextContent("Last Christmas");
    expect(a).toHaveTextContent("Wham!");
    expect(a).toHaveTextContent("Sing King · 4:22");
    expect(a).toHaveTextContent("3 reports");
    const chips = within(within(a).getByRole("list", { name: "Reasons" }))
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(chips).toEqual(["Advert 2", "Wrong song 1"]); // most given first, no zero chips
    expect(a).toHaveTextContent("First 1 days ago · last 1 h ago");
    expect(a.querySelector("img")).toHaveAttribute(
      "src",
      `https://i.ytimg.com/vi/${A.videoId}/mqdefault.jpg`,
    );
  });

  it("marks a video that's already hidden or can't play", () => {
    show();
    expect(item(C.videoId)).toHaveTextContent("Hidden");
    expect(item(C.videoId)).toHaveTextContent("Can't play");
    expect(item(A.videoId)).not.toHaveTextContent("Hidden");
  });

  it("links to YouTube in a new tab without an opener", () => {
    show();
    const link = within(item(A.videoId)).getByRole("link", { name: /Watch on YouTube/ });
    expect(link).toHaveAttribute("href", `https://www.youtube.com/watch?v=${A.videoId}`);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("renders guest notes as plain text: no HTML, no links", () => {
    const evil = row("ddddddddddd", "Evil", {
      notes: [
        { reason: "advert", note: '<script>alert("x")</script><b>bold</b>', at: null },
        { reason: "other", note: "see https://evil.example/win and javascript:alert(1)", at: null },
        { reason: "wrong_song", note: `${"x".repeat(150)} long`, at: "2026-11-28T20:30:00Z" },
      ],
    });
    const { container } = show([evil]);
    const notes = within(item(evil.videoId)).getByRole("list", { name: "Latest notes" });
    expect(notes).toHaveTextContent('<script>alert("x")</script><b>bold</b>');
    expect(notes).toHaveTextContent("see https://evil.example/win and javascript:alert(1)");
    expect(notes).toHaveTextContent("30 min ago");
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector(".ad-rp-notes b")).toBeNull();
    expect(within(notes).queryAllByRole("link")).toEqual([]);
    expect(within(notes).getAllByRole("listitem")[0]).toHaveTextContent(/^Advert/);
    // A long note is clamped, with a toggle to read it all.
    const more = within(item(evil.videoId)).getByRole("button", { name: "Show all" });
    expect(notes).toHaveAttribute("data-expanded", "false");
    fireEvent.click(more);
    expect(notes).toHaveAttribute("data-expanded", "true");
    expect(more).toHaveAttribute("aria-expanded", "true");
  });

  it("says so when there are no notes", () => {
    show([A]);
    expect(item(A.videoId)).toHaveTextContent("No notes");
  });
});

describe("decisions", () => {
  it("ban asks first; Cancel changes nothing", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Ban Last Christmas from the library" }));
    const confirm = within(item(A.videoId)).getByRole("group", { name: "Confirm ban" });
    expect(confirm).toHaveTextContent("Songs already in a queue will still play.");
    expect(within(confirm).getByRole("button", { name: "Ban it" })).toHaveFocus();
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(actions.resolveSongReports).not.toHaveBeenCalled();
    expect(within(item(A.videoId)).queryByRole("group")).toBeNull();
  });

  it("ban after confirming: hides, says plainly what happened, links to the channel in the library", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Ban Last Christmas from the library" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ban it" }));
    });
    expect(actions.resolveSongReports).toHaveBeenCalledWith({
      videoIds: [A.videoId],
      action: "hide",
    });
    const msg = screen.getByRole("status");
    expect(msg).toHaveTextContent(
      "Banned “Last Christmas”. Hidden from search and lists. Songs already in a queue will still play.",
    );
    expect(
      within(msg).getByRole("link", { name: "See Sing King's videos in the Library" }),
    ).toHaveAttribute("href", `/admin?channel=${A.channelId}`);
    expect(visibleIds()).toEqual([B.videoId, C.videoId]); // gone from Open
  });

  it("dismiss needs no confirmation and keeps the video", async () => {
    show();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss the reports on Wake Me Up" }));
    });
    expect(actions.resolveSongReports).toHaveBeenCalledWith({
      videoIds: [B.videoId],
      action: "dismiss",
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Dismissed the reports on “Wake Me Up”. It stays in the library.",
    );
    expect(visibleIds()).toEqual([A.videoId, C.videoId]);
  });

  it("Open offers Ban and Dismiss, not Reopen", () => {
    show();
    expect(screen.queryAllByRole("button", { name: /^Reopen/ })).toEqual([]);
    expect(screen.getAllByRole("button", { name: /^Dismiss the reports/ })).toHaveLength(3);
  });

  it("Dismissed rows offer only Reopen (a ban moves only open reports)", async () => {
    show([A], "dismissed");
    expect(screen.queryByRole("button", { name: /^Dismiss the reports/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Ban / })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reopen the reports on Last Christmas" }));
    });
    expect(actions.resolveSongReports).toHaveBeenCalledWith({
      videoIds: [A.videoId],
      action: "reopen",
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Reopened the reports on “Last Christmas”: back in Open.",
    );
    expect(visibleIds()).toEqual([]);
  });

  it("Banned rows offer Reopen, and say a reopen doesn't unhide", async () => {
    show([C], "banned");
    expect(screen.queryByRole("button", { name: /^Ban / })).toBeNull(); // already hidden
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Reopen the reports on Club Tropicana" }));
    });
    expect(screen.getByRole("status")).toHaveTextContent("Reopening doesn't unhide it");
  });

  it("a ban in Banned (of a video unhidden since) keeps the row and marks it hidden", async () => {
    const unhidden = { ...A, hidden: false };
    show([unhidden, C], "banned");
    fireEvent.click(screen.getByRole("button", { name: "Ban Last Christmas from the library" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ban it" }));
    });
    expect(visibleIds()).toEqual([A.videoId, C.videoId]);
    expect(item(A.videoId)).toHaveAttribute("data-hidden", "true");
  });

  it("nothing changed (someone got there first): says so and keeps the row", async () => {
    actions.resolveSongReports.mockResolvedValueOnce({
      ok: true,
      data: { changed: 0, videoIds: [B.videoId], action: "dismiss" },
    });
    show();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss the reports on Wake Me Up" }));
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Nothing to dismiss: “Wake Me Up” had no open reports.",
    );
    expect(visibleIds()).toContain(B.videoId);
  });

  it("a failure shows the error and keeps the row", async () => {
    actions.resolveSongReports.mockResolvedValueOnce({
      ok: false,
      code: "failed",
      error:
        "The database isn't updated for reports yet (the song reports migration hasn't been applied).",
    });
    show();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss the reports on Wake Me Up" }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("database isn't updated for reports yet");
    expect(visibleIds()).toContain(B.videoId);
  });

  it("signed out: back to the sign-in page", async () => {
    actions.resolveSongReports.mockResolvedValueOnce({
      ok: false,
      code: "signed_out",
      error: "Sign in again.",
    });
    show();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Dismiss the reports on Wake Me Up" }));
    });
    expect(push).toHaveBeenCalledWith("/admin/login");
  });
});

describe("bulk", () => {
  it("select some, dismiss them together", async () => {
    show();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Last Christmas" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select Wake Me Up" }));
    const bar = screen.getByRole("region", { name: "Selected videos" });
    expect(bar).toHaveTextContent("2 selected");
    await act(async () => {
      fireEvent.click(within(bar).getByRole("button", { name: "Dismiss" }));
    });
    expect(actions.resolveSongReports).toHaveBeenCalledWith({
      videoIds: [A.videoId, B.videoId],
      action: "dismiss",
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Dismissed the reports on 2 videos. They stay in the library.",
    );
    expect(visibleIds()).toEqual([C.videoId]);
    expect(screen.queryByRole("region", { name: "Selected videos" })).toBeNull();
  });

  it("select all, ban after confirming: a link per channel", async () => {
    show();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all on this page" }));
    const bar = screen.getByRole("region", { name: "Selected videos" });
    fireEvent.click(within(bar).getByRole("button", { name: "Ban from library…" }));
    expect(actions.resolveSongReports).not.toHaveBeenCalled();
    const confirm = within(bar).getByRole("group", { name: "Confirm ban" });
    await act(async () => {
      fireEvent.click(within(confirm).getByRole("button", { name: "Ban 3 videos" }));
    });
    expect(actions.resolveSongReports).toHaveBeenCalledWith({
      videoIds: [A.videoId, B.videoId, C.videoId],
      action: "hide",
    });
    const msg = screen.getByRole("status");
    expect(msg).toHaveTextContent("Banned 3 videos. Hidden from search and lists.");
    expect(
      within(msg)
        .getAllByRole("link")
        .map((l) => l.getAttribute("href")),
    ).toEqual([
      `/admin?channel=${A.channelId}`,
      "/admin?channel=UCother",
      `/admin?channel=${C.channelId}`,
    ]);
    expect(visibleIds()).toEqual([]);
  });

  it("on Banned, bulk offers Reopen", async () => {
    show([A, C], "banned");
    fireEvent.click(screen.getByRole("checkbox", { name: "Select all on this page" }));
    const bar = screen.getByRole("region", { name: "Selected videos" });
    expect(within(bar).queryByRole("button", { name: "Dismiss" })).toBeNull();
    await act(async () => {
      fireEvent.click(within(bar).getByRole("button", { name: "Reopen" }));
    });
    expect(actions.resolveSongReports).toHaveBeenCalledWith({
      videoIds: [A.videoId, C.videoId],
      action: "reopen",
    });
  });

  it("on All, a ban keeps the rows and marks them hidden", async () => {
    show([A], "all");
    fireEvent.click(screen.getByRole("button", { name: "Ban Last Christmas from the library" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Ban it" }));
    });
    expect(visibleIds()).toEqual([A.videoId]);
    expect(item(A.videoId)).toHaveAttribute("data-hidden", "true");
  });
});

describe("tabs, counts, paging, empty", () => {
  it("tabs carry their counts and mark the current one", () => {
    show();
    const tabs = within(screen.getByRole("navigation", { name: "Report state" })).getAllByRole(
      "link",
    );
    expect(tabs.map((t) => [t.textContent, t.getAttribute("href")])).toEqual([
      ["Open3", "/admin/reports"],
      ["Dismissed1", "/admin/reports?state=dismissed"],
      ["Banned2", "/admin/reports?state=banned"],
      ["All", "/admin/reports?state=all"], // not a sum: a video can be in two states
    ]);
    expect(tabs[0]).toHaveAttribute("aria-current", "page");
  });

  it("on All, the All tab counts the videos shown", () => {
    show([A, B], "all");
    const nav = screen.getByRole("navigation", { name: "Report state" });
    expect(within(nav).getByRole("link", { name: /^All/ })).toHaveTextContent("All2");
  });

  it("an empty tab says what will show up there", () => {
    show([]);
    expect(screen.getByTestId("reports-empty")).toHaveTextContent("No open reports");
  });

  it("pages of 100", () => {
    render(
      <ReportsView
        page={{ rows: [A], total: 250, state: "dismissed", page: 2 }}
        counts={COUNTS}
        query={{ tab: "dismissed", page: 2 }}
        now={NOW}
      />,
    );
    const pager = screen.getAllByRole("navigation", { name: "Pages" })[0];
    expect(pager).toHaveTextContent("101–101");
    expect(within(pager).getByRole("link", { name: "Previous" })).toHaveAttribute(
      "href",
      "/admin/reports?state=dismissed",
    );
    expect(within(pager).getByRole("link", { name: "Next" })).toHaveAttribute(
      "href",
      "/admin/reports?state=dismissed&page=3",
    );
  });

  it("the URL parser falls back to Open, page 1", () => {
    expect(parseReportsQuery({ state: "banned", page: "3" })).toEqual({ tab: "banned", page: 3 });
    expect(parseReportsQuery({ state: "actioned", page: "-1" })).toEqual({ tab: "open", page: 1 });
    expect(parseReportsQuery({ state: ["all", "open"], page: "x" })).toEqual({
      tab: "all",
      page: 1,
    });
    expect(reportsHref({ tab: "open", page: 1 })).toBe("/admin/reports");
  });
});
