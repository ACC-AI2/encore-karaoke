/**
 * /admin/files with the scan action faked: counts, the scans table, the latest
 * scan's problems in plain words and its parsed names, Rescan (disabled while a
 * scan waits or runs, polling meanwhile), the safety valves, an empty library,
 * and the not-migrated card. Also the page's pure model and the Status page's
 * library lines.
 */
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh, replace: vi.fn() }),
}));
const actions = vi.hoisted(() => ({
  requestLibraryScan: vi.fn(),
  getLibraryScans: vi.fn(),
  getLibraryFileCounts: vi.fn(),
}));
vi.mock("@/lib/admin/actions/scans", () => actions);
vi.mock("@/lib/admin/actions/status", () => ({ endLiveRoom: vi.fn() }));

const { FilesView, FilesNotMigrated } = await import("./files-view");
const { StatusView } = await import("./status-view");
const model = await import("./files-model");
const F = await import("./files-fixtures");

function show(scans = F.SCANS, counts = F.FILE_COUNTS, folder: string | null = "/srv/karaoke") {
  return render(<FilesView scans={scans} counts={counts} folder={folder} now={F.FILES_NOW} />);
}
const rescan = () => screen.getByTestId("files-rescan");

beforeEach(() => {
  refresh.mockReset();
  actions.requestLibraryScan.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("FilesView", () => {
  it("shows the folder, counts by status, the scans and the latest problems in plain words", () => {
    show();
    expect(screen.getByTestId("files-folder")).toHaveTextContent("/srv/karaoke");
    const counts = screen.getByTestId("files-counts");
    expect(counts).toHaveTextContent("1,204playable");
    expect(counts).toHaveTextContent("3missing");
    expect(counts).toHaveTextContent("2with errors");
    expect(counts).toHaveTextContent("1,209in all");

    const rows = within(screen.getByTestId("files-scans")).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(2);
    // When, status, took, new, changed, unchanged, missing, restored, problems, cache.
    const cells = within(rows[0])
      .getAllByRole("cell")
      .map((c) => c.textContent);
    expect(cells.slice(1)).toEqual([
      "Done",
      "1 min 23 s",
      "12",
      "2",
      "1,190",
      "3",
      "1",
      "7",
      "734 MB",
    ]);
    expect(cells[0]).toContain("by admin");

    const problems = screen.getByTestId("files-problems");
    const titles = [...problems.querySelectorAll("summary b")].map((b) => b.textContent);
    // Mis-pairs first, then orphans, then downloads and damage.
    expect(titles).toEqual([
      "Possible mis-pairs: lyrics and song of different lengths",
      "Possible mix-ups: names that differ only in case",
      "Songs without lyrics",
      "Lyrics without a song",
      "Not downloaded yet",
      "Zips that can't be opened",
    ]);
    const notDownloaded = problems.querySelector('[data-kind="not_downloaded"]')!;
    expect(notDownloaded).toHaveTextContent("2");
    expect(notDownloaded).toHaveTextContent("SC8245-03 - Wham - Last Christmas.zip");
    expect(screen.queryByTestId("files-safety")).toBeNull();
  });

  it("songs search won't list, counted apart: the total, a line saying only the first few are listed", () => {
    const few = Array.from({ length: 5 }, (_, i) => ({
      kind: "not_listed_duration" as const,
      path: `Jingles/Station ID ${i}.cdg`,
      detail: "20 s: shorter than 1 minute",
    }));
    show([F.scan("done", {}, { problemCount: 0, notListedDuration: 37, problems: few })]);
    const group = screen
      .getByTestId("files-problems")
      .querySelector('[data-kind="not_listed_duration"]')!;
    expect(group.querySelector("summary")).toHaveTextContent(
      "Songs guests won't find in search 37",
    );
    expect(group).toHaveTextContent(
      "37 songs are too short or too long to show in search. The first 5 are listed.",
    );
    // Not counted as problems the report left out.
    expect(screen.getByTestId("files-problems")).not.toHaveTextContent("more problems weren");
  });

  it("songs search won't list: plain words, the length, and that the song stays", () => {
    show([
      F.scan(
        "done",
        {},
        {
          problemCount: 2,
          problems: [
            {
              kind: "not_listed_duration",
              path: "Jingles/Station ID.cdg",
              detail: "20 s: shorter than 1 minute",
            },
            {
              kind: "not_listed_duration",
              path: "Medleys/Christmas Megamix.zip",
              detail: "21 min 4 s: longer than 15 minutes",
            },
          ],
        },
      ),
    ]);
    const group = screen
      .getByTestId("files-problems")
      .querySelector('[data-kind="not_listed_duration"]')!;
    expect(group.querySelector("summary")).toHaveTextContent("Songs guests won't find in search 2");
    expect(group).toHaveTextContent(
      "Shorter than 1 minute or longer than 15 minutes, so it won't show in search.",
    );
    expect(group).toHaveTextContent("The song plays and stays as it is");
    expect(group).toHaveTextContent("Jingles/Station ID.cdg 20 s: shorter than 1 minute");
    expect(group).toHaveTextContent("21 min 4 s: longer than 15 minutes");
  });

  it("shows how file names were read", () => {
    show();
    const rows = within(screen.getByTestId("files-samples")).getAllByRole("row").slice(1);
    expect(rows.map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent))).toEqual([
      ["Christmas/SC8245-01 - Wham - Last Christmas.zip", "Wham", "Last Christmas", "", "4:22"],
      ["Adele/03 - Hello (Duet).cdg", "Adele", "Hello", "Duet", "4:55"],
    ]);
  });

  it("Rescan now asks the worker, says so, and refreshes", async () => {
    actions.requestLibraryScan.mockResolvedValue({
      ok: true,
      data: { requested: true, scan: F.scan("requested") },
    });
    show();
    expect(rescan()).toBeEnabled();
    await act(async () => fireEvent.click(rescan()));
    expect(actions.requestLibraryScan).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Scan requested");
    expect(refresh).toHaveBeenCalled();
  });

  it("a scan already waiting is reused, and said plainly", async () => {
    actions.requestLibraryScan.mockResolvedValue({
      ok: true,
      data: { requested: false, scan: F.scan("requested") },
    });
    show();
    await act(async () => fireEvent.click(rescan()));
    expect(screen.getByRole("status")).toHaveTextContent("already waiting");
  });

  it("while a scan waits: Rescan is disabled with a note, and the page polls every 10 s", () => {
    vi.useFakeTimers();
    show([F.scan("requested", { requestedAt: F.minutesAgo(0.5) }, null), ...F.SCANS]);
    expect(rescan()).toBeDisabled();
    expect(screen.getByText(/A scan is waiting for the worker/)).toBeInTheDocument();
    expect(refresh).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(10_000));
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(20_000));
    expect(refresh).toHaveBeenCalledTimes(3);
  });

  it("while a scan runs: disabled, where it has got to, dashes for its numbers", () => {
    show([F.scan("running", { cursor: "Christmas" }, null), ...F.SCANS]);
    expect(rescan()).toBeDisabled();
    expect(screen.getByText(/Scanning now, in Christmas/)).toBeInTheDocument();
    const first = within(screen.getByTestId("files-scans")).getAllByRole("row")[1];
    expect(within(first).getByText("Scanning")).toBeInTheDocument();
    expect(within(first).getAllByText("–").length).toBeGreaterThanOrEqual(7);
    // The problems shown are the last finished scan's.
    expect(screen.getByTestId("files-problems")).toBeInTheDocument();
  });

  it("a running scan silent for over 5 minutes says the worker may have stopped", () => {
    show([F.scan("running", { heartbeatAt: F.minutesAgo(9) }, null)]);
    expect(screen.getByTestId("files-stale")).toHaveTextContent(/may have stopped/);
  });

  it("does not poll when nothing is waiting or running", () => {
    vi.useFakeTimers();
    show();
    act(() => vi.advanceTimersByTime(60_000));
    expect(refresh).not.toHaveBeenCalled();
  });

  it("the safety valve: a folder that looks empty or unmounted is unmissable", () => {
    const valve = F.scan(
      "done",
      {},
      {
        missing: { marked: 0, restored: 0, heldBack: 1180 },
        problemCount: 1,
        problems: [
          {
            kind: "looks_unmounted",
            path: "",
            detail:
              "library folder looks empty or unmounted: 1180+ of 1209 known files are gone; nothing was marked missing",
          },
        ],
      },
    );
    show([valve]);
    const alert = screen.getByTestId("files-safety");
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert).toHaveTextContent("The library folder looks empty or unmounted");
    expect(alert).toHaveTextContent("1,180 or more of the known files weren't there");
    expect(alert).toHaveTextContent("marked nothing missing");
    // It is not also listed as an ordinary problem.
    expect(screen.queryByTestId("files-problems")).toBeNull();
    expect(screen.getByTestId("files-no-problems")).toHaveTextContent("Nothing else to report");
  });

  it("the safety valve: a folder that couldn't be opened", () => {
    const gone = F.scan(
      "done",
      {},
      {
        available: false,
        problemCount: 1,
        problems: [
          {
            kind: "library_unavailable",
            path: "",
            detail: "library folder not available: ENOENT",
          },
        ],
      },
    );
    show([gone]);
    expect(screen.getByTestId("files-safety")).toHaveTextContent(
      "The library folder couldn't be opened",
    );
    expect(screen.getByTestId("files-safety")).toHaveTextContent("ENOENT");
  });

  it("a failed scan shows its error", () => {
    show([F.scan("failed", {}, { error: "worker crashed: out of memory", problems: [] })]);
    expect(screen.getByRole("alert")).toHaveTextContent("The scan failed: worker crashed");
  });

  it("an empty library: no files, no scans yet, and what to do", () => {
    show([], F.NO_FILES, null);
    expect(screen.getByTestId("files-empty")).toHaveTextContent("No files yet");
    expect(screen.getByText("No scan has run yet.")).toBeInTheDocument();
    expect(screen.queryByTestId("files-folder")).toBeNull();
    expect(screen.getByText(/ENCORE_LIBRARY_DIR/)).toBeInTheDocument();
    expect(rescan()).toBeEnabled();
  });

  it("not migrated: a plain card", () => {
    render(<FilesNotMigrated />);
    expect(screen.getByTestId("files-not-migrated")).toHaveTextContent(
      "The database change for files isn't applied yet",
    );
  });
});

describe("files model", () => {
  it("formats bytes and spans", () => {
    expect(model.formatBytes(0)).toBe("0 B");
    expect(model.formatBytes(912_000)).toBe("912 KB");
    expect(model.formatBytes(4_200_000_000)).toBe("4.2 GB");
    expect(model.formatBytes(undefined)).toBe("–");
    expect(model.formatSpan(45_000)).toBe("45 s");
    expect(model.formatSpan(185_000)).toBe("3 min 05 s");
    expect(model.formatSpan(3_720_000)).toBe("1 h 02 min");
    expect(model.formatSpan(null)).toBe("–");
  });

  it("picks the active scan and the latest report", () => {
    const running = F.scan("running", {}, null);
    const done = F.scan("done");
    expect(model.activeScan([running, done])).toBe(running);
    expect(model.latestReport([running, done])).toBe(done);
    expect(model.activeScan([done])).toBeNull();
    expect(model.scanCounts(running)).toBeNull();
  });

  it("counts problems the report didn't list", () => {
    const s = F.scan("done", {}, { problemCount: 250 });
    expect(model.unlistedProblems(s)).toBe(250 - 7);
  });
});

describe("Status page library lines", () => {
  const report = {
    usage: {
      day: "2026-11-28",
      units: 120,
      unitsBudget: 9000,
      unitsGoogleLimit: 10000,
      searches: 3,
      searchStop: 90,
      searchGoogleLimit: 100,
      resetsAt: "2026-11-29T15:00:00Z",
    },
    worker: {
      name: "encore-worker",
      pm2: "running" as const,
      pid: 4242,
      logUpdatedAt: null,
      lastLines: [],
      lastCatalogueWrite: null,
    },
    totals: {
      videos: 9000,
      playable: 8800,
      hidden: 12,
      locked: 4,
      manual: 2,
      channels: 6,
      syncedChannels: 5,
    },
    rooms: [],
  };

  it("shows the file count and the last scan, linking to Files", () => {
    render(
      <StatusView
        report={report}
        library={{ files: F.FILE_COUNTS, scans: F.SCANS }}
        now={new Date(F.FILES_NOW).toISOString()}
      />,
    );
    const files = screen.getByTestId("status-files");
    expect(files).toHaveTextContent("1,209library files (3 missing, 2 with errors)");
    expect(within(files).getByRole("link", { name: "library files" })).toHaveAttribute(
      "href",
      "/admin/files",
    );
    expect(screen.getByTestId("status-last-scan")).toHaveTextContent(/ago .*, done$/);
  });

  it("leaves them out before the files migration", () => {
    render(<StatusView report={report} now={new Date(F.FILES_NOW).toISOString()} />);
    expect(screen.queryByTestId("status-files")).toBeNull();
    expect(screen.queryByTestId("status-last-scan")).toBeNull();
  });
});
